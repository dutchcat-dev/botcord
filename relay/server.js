'use strict';
/**
 * Botcord relay. Holds the bot token and runs the real discord.js client; the apps
 * (exe / apk) connect here over WebSocket with a revocable access key and never see the token.
 *
 * Wire protocol (WebSocket):
 *   client -> server  JSON  {m:'auth', key}
 *                     JSON  {m:'call', id, method, args}        (Uint8Array args travel as {__b64})
 *                     BIN   [0x01][pcm s16le 48k stereo]        mic audio
 *   server -> client  JSON  {m:'hello', user, intents, canAddGuilds}
 *                     JSON  {m:'authfail', error}
 *                     JSON  {id, ok, data|error}                call results
 *                     JSON  {m:'event', name, payload}
 *                     BIN   [0x02][len][userId ascii][pcm]      voice audio
 *
 * Every call is authorized here: a client can only touch servers its key allows, and
 * the token is never part of any message.
 */
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');
const { KeyStore } = require('./keys');

const ID_RE = /^\d{5,25}$/;
const MAX_PAYLOAD = 40 * 1024 * 1024;
const MAX_UPLOAD = 25 * 1024 * 1024;
const MAX_MIC_CHUNK = 16384;

function createRelay({ core, dataDir, host = '0.0.0.0', port = 8787, tls = null, log = console.log }) {
  const keys = new KeyStore(dataDir);
  const sessions = new Set();
  let voiceOwner = null;
  let botInfo = null; // {user, intents} once the bot is logged in
  const bans = new Map(); // ip -> {fails, until}

  // ---------- per-key guild lists (only for keys that are not locked to fixed servers) ----------
  const guildFile = (keyId) => path.join(dataDir, `guilds-${keyId}.json`);
  const readGuilds = (keyId) => { try { return JSON.parse(fs.readFileSync(guildFile(keyId), 'utf8')); } catch { return []; } };
  const writeGuilds = (keyId, list) => { fs.mkdirSync(dataDir, { recursive: true }); fs.writeFileSync(guildFile(keyId), JSON.stringify(list)); };
  const guildsOf = (s) => (s.entry.guilds ? s.entry.guilds.slice() : readGuilds(s.entry.id));
  const allowedGuild = (s, id) => ID_RE.test(String(id)) && guildsOf(s).includes(String(id));
  function needGuild(s, id) { if (!allowedGuild(s, id)) throw new Error('Server not found.'); return String(id); }
  async function needChannel(s, channelId) {
    if (!ID_RE.test(String(channelId))) throw new Error('Channel not found.');
    const g = await core.call('channelGuild', [String(channelId)]);
    if (!g || !allowedGuild(s, g)) throw new Error('Channel not found.');
    return { channelId: String(channelId), guildId: g };
  }

  // ---------- transport helpers ----------
  const send = (s, obj) => { if (s.ws.readyState === 1) s.ws.send(JSON.stringify(obj)); };
  const sendBin = (s, buf, maxBuffered = 2 * 1024 * 1024) => { if (s.ws.readyState === 1 && s.ws.bufferedAmount < maxBuffered) s.ws.send(buf, { binary: true }); };

  function rateOk(s) {
    const now = Date.now();
    s.calls = s.calls.filter((t) => now - t < 10_000);
    if (s.calls.length >= 80) return false;
    s.calls.push(now); return true;
  }
  function sendRateOk(s) {
    const now = Date.now();
    s.sends = s.sends.filter((t) => now - t < 10_000);
    if (s.sends.length >= 6) return false;
    s.sends.push(now); return true;
  }

  // ---------- core events -> right clients ----------
  core.on('event', (name, p) => {
    if (name === 'voiceAudio') {
      if (!voiceOwner) return;
      const uid = Buffer.from(String(p.userId), 'ascii');
      sendBin(voiceOwner, Buffer.concat([Buffer.from([2, uid.length]), uid, p.pcm]));
      return;
    }
    if (name === 'voiceStatus') {
      if (!p.connected) voiceOwner = null;
      if (voiceOwner) send(voiceOwner, { m: 'event', name, payload: p });
      return;
    }
    if (name === 'voiceSpeaking') {
      const gid = core.voice && core.voice.guildId;
      for (const s of sessions) if (gid && allowedGuild(s, gid)) send(s, { m: 'event', name, payload: p });
      return;
    }
    if (name === 'error') { log('[bot error]', p); return; }
    const gid = p.guildId || (name === 'guildChanged' || name === 'guildGone' ? p.id : null);
    if (!gid) return;
    for (const s of sessions) if (allowedGuild(s, gid)) send(s, { m: 'event', name, payload: p });
  });

  // ---------- call dispatch with authorization ----------
  async function dispatch(s, method, args) {
    const e = s.entry;
    switch (method) {
      case 'listGuilds': {
        const out = [];
        for (const id of guildsOf(s)) { const g = await core.call('guildInfo', [id]); if (g) out.push(g); }
        return out;
      }
      case 'addGuild': {
        if (e.guilds) throw new Error('Your access key is locked to specific servers.');
        const id = String(args[0] || '').trim();
        if (!/^\d{15,22}$/.test(id)) throw new Error('That does not look like a server ID.');
        const list = readGuilds(e.id);
        if (list.includes(id)) throw new Error('That server is already added.');
        const g = await core.call('guildInfo', [id]);
        if (!g) throw new Error('The bot is not in that server. Invite the bot first, then try again.');
        list.push(id); writeGuilds(e.id, list);
        return g;
      }
      case 'removeGuild': {
        if (e.guilds) throw new Error('Your access key is locked to specific servers.');
        writeGuilds(e.id, readGuilds(e.id).filter((x) => x !== String(args[0])));
        return true;
      }
      case 'getChannels': {
        const r = await core.call('getChannels', [needGuild(s, args[0])]);
        for (const c of r.channels) {
          if (e.readOnly) c.canSend = false;
          if (!e.voice) { c.canJoin = false; c.canSpeak = false; }
        }
        return r;
      }
      case 'getVoiceStates': return core.call('getVoiceStates', [needGuild(s, args[0])]);
      case 'getMembers': return core.call('getMembers', [needGuild(s, args[0])]);
      case 'getMessages': {
        const { channelId } = await needChannel(s, args[0]);
        const before = args[1] ? String(args[1]) : undefined;
        if (before && !ID_RE.test(before)) throw new Error('Bad request.');
        return core.call('getMessages', [channelId, before]);
      }
      case 'sendMessage': {
        if (e.readOnly) throw new Error('This access key is read-only.');
        if (!sendRateOk(s)) throw new Error('You are sending too fast. Slow down.');
        const { channelId } = await needChannel(s, args[0]);
        const content = typeof args[1] === 'string' ? args[1].slice(0, 2000) : '';
        let files = Array.isArray(args[2]) ? args[2] : [];
        if (files.length > 10) throw new Error('Too many attachments (max 10).');
        let total = 0;
        files = files.map((f) => {
          const data = f && f.data; // the JSON reviver already turned {__b64} into a Buffer
          if (!Buffer.isBuffer(data)) throw new Error('Bad attachment.');
          total += data.length;
          return { name: String(f.name || 'file').replace(/[\\/\0]/g, '_').slice(0, 100), data };
        });
        if (total > MAX_UPLOAD) throw new Error('Attachments are larger than 25 MB.');
        const replyTo = args[3] && ID_RE.test(String(args[3])) ? String(args[3]) : null;
        return core.call('sendMessage', [channelId, content, files, replyTo]);
      }
      case 'deleteMessage': {
        const { channelId } = await needChannel(s, args[0]);
        if (!ID_RE.test(String(args[1]))) throw new Error('Bad request.');
        return core.call('deleteMessage', [channelId, String(args[1])]);
      }
      case 'voiceJoin': {
        if (!e.voice) throw new Error('Voice is disabled for your access key.');
        const gid = needGuild(s, args[0]);
        const cg = await core.call('channelGuild', [String(args[1])]);
        if (cg !== gid) throw new Error('Channel not found.');
        if (voiceOwner && voiceOwner !== s) throw new Error('The bot is already in a voice channel for someone else.');
        voiceOwner = s;
        try { return await core.call('voiceJoin', [gid, String(args[1])]); }
        catch (err) { if (voiceOwner === s) voiceOwner = null; throw err; }
      }
      case 'voiceLeave': {
        if (voiceOwner !== s) return true;
        voiceOwner = null; return core.call('voiceLeave');
      }
      case 'voiceSetDeaf': {
        if (voiceOwner !== s) return false;
        return core.call('voiceSetDeaf', [!!args[0]]);
      }
      default: throw new Error('Unknown method.');
    }
  }

  async function handleCall(s, msg) {
    const id = msg.id;
    try {
      if (!rateOk(s)) throw new Error('Too many requests.');
      const data = await dispatch(s, String(msg.method), Array.isArray(msg.args) ? msg.args : []);
      send(s, { id, ok: true, data });
    } catch (err) {
      send(s, { id, ok: false, error: String((err && err.message) || err) });
    }
  }

  // ---------- connections ----------
  const reviver = (_k, v) => (v && typeof v === 'object' && typeof v.__b64 === 'string' ? Buffer.from(v.__b64, 'base64') : v);

  function ipOf(req) { return (req.socket.remoteAddress || '').replace(/^::ffff:/, ''); }
  function banned(ip) { const b = bans.get(ip); return !!(b && b.until > Date.now()); }
  function failed(ip) {
    const b = bans.get(ip) || { fails: 0, until: 0 };
    b.fails += 1; if (b.fails >= 10) { b.until = Date.now() + 10 * 60_000; b.fails = 0; }
    bans.set(ip, b);
  }

  const handler = (req, res) => { res.writeHead(404); res.end(); };
  const server = tls
    ? https.createServer({ cert: fs.readFileSync(tls.cert), key: fs.readFileSync(tls.key) }, handler)
    : http.createServer(handler);
  const wss = new WebSocketServer({ server, maxPayload: MAX_PAYLOAD, perMessageDeflate: false });

  wss.on('connection', (ws, req) => {
    const ip = ipOf(req);
    if (banned(ip)) { ws.close(4029, 'banned'); return; }
    const s = { ws, entry: null, calls: [], sends: [], alive: true, ip };
    const authTimer = setTimeout(() => { if (!s.entry) ws.close(4000, 'auth timeout'); }, 10_000);
    ws.on('pong', () => { s.alive = true; });

    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        const b = Buffer.from(data);
        const payload = b.length - 1; // 16-bit samples: payload (without the 1-byte type header) must be even
        if (s.entry && voiceOwner === s && b[0] === 1 && payload > 0 && payload <= MAX_MIC_CHUNK && !(payload & 1)) {
          core.call('voiceMic', [b.subarray(1)]).catch(() => {});
        }
        return;
      }
      let msg; try { msg = JSON.parse(data.toString(), reviver); } catch { ws.close(1003); return; }
      if (!s.entry) {
        if (msg.m !== 'auth') { ws.close(4001, 'auth required'); return; }
        const entry = botInfo ? keys.verify(msg.key) : null;
        if (!botInfo) { send(s, { m: 'authfail', error: 'The relay is still starting. Try again in a moment.' }); setTimeout(() => ws.close(), 200); return; }
        if (!entry) {
          failed(ip); log(`auth failed from ${ip}`);
          send(s, { m: 'authfail', error: 'Invalid access key.' }); setTimeout(() => ws.close(), 300); return;
        }
        clearTimeout(authTimer);
        s.entry = entry; sessions.add(s);
        log(`+ "${entry.name}" (${entry.id}) from ${ip}`);
        send(s, { m: 'hello', user: botInfo.user, intents: botInfo.intents, canAddGuilds: !entry.guilds });
        return;
      }
      if (msg.m === 'call') handleCall(s, msg);
    });

    ws.on('close', () => {
      clearTimeout(authTimer);
      if (s.entry) log(`- "${s.entry.name}" (${s.entry.id})`);
      sessions.delete(s);
      if (voiceOwner === s) { voiceOwner = null; core.call('voiceLeave').catch(() => {}); }
    });
    ws.on('error', () => {});
  });

  // Drop sockets that stopped answering pings.
  const pinger = setInterval(() => {
    for (const s of sessions) {
      if (!s.alive) { s.ws.terminate(); continue; }
      s.alive = false; try { s.ws.ping(); } catch { /* ignore */ }
    }
  }, 30_000);

  // Revoked keys take effect immediately: drop live sessions, apply changed flags.
  const onKeysChanged = () => {
    const list = keys.list();
    for (const s of [...sessions]) {
      const fresh = list.find((k) => k.id === s.entry.id);
      if (!fresh) { log(`revoked "${s.entry.name}" (${s.entry.id})`); s.ws.close(4001, 'revoked'); } else s.entry = fresh;
    }
  };
  fs.watchFile(keys.file, { interval: 1000 }, onKeysChanged);

  return {
    server, keys, sessions,
    setBotInfo(info) { botInfo = info; },
    listen() { return new Promise((res) => server.listen(port, host, () => res(server.address()))); },
    close() {
      clearInterval(pinger); fs.unwatchFile(keys.file);
      for (const s of sessions) s.ws.terminate();
      return new Promise((res) => { wss.close(); server.close(() => res()); });
    },
  };
}

// ---------- CLI entry ----------
async function main() {
  const { BotCore } = require('../src/bot');
  const dataDir = path.resolve(process.env.RELAY_DATA || path.join(__dirname, 'data'));
  fs.mkdirSync(dataDir, { recursive: true });

  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(path.join(dataDir, 'relay.json'), 'utf8')); } catch { /* defaults */ }
  const port = Number(process.env.PORT || cfg.port || 8787);
  const host = process.env.HOST || cfg.host || '0.0.0.0';

  let token = process.env.BOT_TOKEN;
  if (!token) { try { token = fs.readFileSync(path.join(dataDir, 'token.txt'), 'utf8'); } catch { /* none */ } }
  token = (token || '').trim();
  if (!token) {
    console.error('No bot token found. Run:  node relay/admin.js set-token   (or set the BOT_TOKEN environment variable)');
    process.exit(1);
  }

  const core = new BotCore(path.join(dataDir, 'core'), { trackAll: true });
  const relay = createRelay({ core, dataDir, host, port, tls: cfg.tls || null });
  const addr = await relay.listen();
  console.log(`Botcord relay listening on ${cfg.tls ? 'wss' : 'ws'}://${addr.address}:${addr.port}`);
  if (!cfg.tls) console.log('No TLS configured: put it behind a TLS proxy / tunnel (see README) for anything outside your own network.');
  if (!relay.keys.list().length) console.log('No access keys yet. Create one:  node relay/admin.js add-key "friend name"');

  for (;;) {
    try {
      const info = await core.call('login', [token]);
      relay.setBotInfo(info);
      console.log(`Bot logged in as ${info.user.username}. Ready.`);
      break;
    } catch (err) {
      if (/invalid bot token/i.test(err.message)) { console.error('Discord rejected the bot token. Fix it with: node relay/admin.js set-token'); process.exit(1); }
      console.error('Login failed (' + err.message + '). Retrying in 10s…');
      await new Promise((r) => setTimeout(r, 10_000));
    }
  }
  const stop = async () => { try { await core.call('logout'); } catch { /* ignore */ } process.exit(0); };
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
}

module.exports = { createRelay };
if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });
