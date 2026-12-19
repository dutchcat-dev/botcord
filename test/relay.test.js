'use strict';
// Run: node test/relay.test.js   (no Discord connection needed: uses a fake bot core)
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const EventEmitter = require('events');
const { createRelay } = require('../relay/server');

const G1 = '111111111111111111', G2 = '222222222222222222';
const CH = { '300000000000000001': G1, '300000000000000002': G2, '300000000000000003': G1 /* voice */ };
const SECRET = 'SECRET.BOT.TOKEN.DO.NOT.LEAK';

class FakeCore extends EventEmitter {
  constructor() { super(); this.calls = []; this.voice = { guildId: null }; this.client = { token: SECRET }; }
  async call(method, args = []) {
    this.calls.push([method, args]);
    switch (method) {
      case 'guildInfo': return [G1, G2].includes(args[0]) ? { id: args[0], name: 'Guild ' + args[0].slice(0, 2), icon: null, acronym: 'G' } : null;
      case 'channelGuild': return CH[args[0]] || null;
      case 'getChannels': return { categories: [], channels: [
        { id: '300000000000000001', name: 'general', type: 'text', canSend: true, canJoin: false, canSpeak: false },
        { id: '300000000000000003', name: 'vc', type: 'voice', canSend: false, canJoin: true, canSpeak: true }] };
      case 'getVoiceStates': case 'getMembers': return {};
      case 'getMessages': return [{ id: '1', content: 'hi', channelId: args[0] }];
      case 'sendMessage': return { id: '9', content: args[1], files: args[2].length };
      case 'deleteMessage': return true;
      case 'voiceJoin': this.voice.guildId = args[0]; return { guildId: args[0], channelId: args[1] };
      case 'voiceLeave': this.voice.guildId = null; return true;
      case 'voiceSetDeaf': return !!args[0];
      case 'voiceMic': return true;
      default: throw new Error('fake core: ' + method);
    }
  }
}

function makeClient(url, key) {
  const win = { BOTCORD_CONFIG: { mode: 'relay', relay: url, key } };
  const ctx = vm.createContext({ window: win, WebSocket, btoa, setTimeout, clearTimeout, console });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'renderer', 'bridge.js'), 'utf8'), ctx);
  const b = win.bridge; b.events = []; b.audio = []; b.conn = [];
  b.onEvent((n, p) => b.events.push([n, p])); b.onVoiceAudio((u, p) => b.audio.push([u, Buffer.from(p)])); b.onConnection((s, i) => b.conn.push([s, i]));
  return b;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rejects = async (p, re) => { try { await p; } catch (e) { assert.match(e.message, re); return; } assert.fail('expected rejection ' + re); };

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-'));
  const core = new FakeCore();
  const relay = createRelay({ core, dataDir: dir, host: '127.0.0.1', port: 0, log: () => {} });
  const { port } = await relay.listen();
  const url = `ws://127.0.0.1:${port}`;
  relay.setBotInfo({ user: { id: '1', username: 'TestBot', avatar: '' }, intents: { members: true, content: true } });

  const open = relay.keys.add({ name: 'open' });
  const locked = relay.keys.add({ name: 'locked', guilds: [G1] });
  const ro = relay.keys.add({ name: 'ro', guilds: [G1], readOnly: true });
  const nv = relay.keys.add({ name: 'novoice', guilds: [G1], voice: false });
  const fs2 = JSON.parse(fs.readFileSync(path.join(dir, 'keys.json'), 'utf8'));
  assert(!JSON.stringify(fs2).includes(open.key), 'raw key must not be stored');
  const t = (name, ok) => console.log('  ok  ' + name);

  // 1. auth
  await rejects(makeClient(url, 'bk_' + 'x'.repeat(43)).login(), /Invalid access key/); t('wrong key rejected');
  await rejects(makeClient(url, 'short').login(), /Invalid access key/); t('malformed key rejected');
  const a = makeClient(url, open.key); const r = await a.login();
  assert.strictEqual(r.user.username, 'TestBot'); assert.strictEqual(r.canAddGuilds, true);
  assert(!JSON.stringify(r).includes(SECRET)); t('open key logs in, token not in hello');

  // 2. open key: guild scoping
  assert.strictEqual(JSON.stringify(await a.call('listGuilds')), '[]');
  await rejects(a.call('addGuild', '999999999999999999'), /not in that server/);
  await rejects(a.call('getChannels', G1), /Server not found/);
  await rejects(a.call('getMessages', '300000000000000001'), /Channel not found/);
  assert.strictEqual((await a.call('addGuild', G1)).id, G1);
  assert.strictEqual((await a.call('listGuilds')).length, 1);
  assert.strictEqual((await a.call('getChannels', G1)).channels.length, 2);
  await rejects(a.call('getMessages', '300000000000000002'), /Channel not found/); // G2 not added
  await rejects(a.call('getChannels', 'not-an-id'), /Server not found/);
  await rejects(a.call('nuke'), /Unknown method/);
  await rejects(a.call('login', 'x'), /Unknown method/); await rejects(a.call('logout'), /Unknown method/); t('guild scoping + unknown methods blocked');

  // 3. locked key
  const b = makeClient(url, locked.key); const rb = await b.login();
  assert.strictEqual(rb.canAddGuilds, false);
  assert.strictEqual(JSON.stringify((await b.call('listGuilds')).map((g) => g.id)), JSON.stringify([G1]));
  await rejects(b.call('addGuild', G2), /locked to specific servers/);
  await rejects(b.call('getChannels', G2), /Server not found/);
  await rejects(b.call('sendMessage', '300000000000000002', 'x', []), /Channel not found/);
  const file = new Uint8Array([1, 2, 3, 250, 255]);
  const sent = await b.call('sendMessage', '300000000000000001', 'hello', [{ name: 'a/b.png', data: file }], null);
  assert.strictEqual(sent.files, 1);
  const call = core.calls.filter((c) => c[0] === 'sendMessage').pop();
  assert(Buffer.isBuffer(call[1][2][0].data) && call[1][2][0].data.equals(Buffer.from(file)) && call[1][2][0].name === 'a_b.png'); t('locked key + file upload round trip');

  // 4. read-only / no-voice
  const c = makeClient(url, ro.key); await c.login();
  await rejects(c.call('sendMessage', '300000000000000001', 'x', []), /read-only/);
  assert((await c.call('getChannels', G1)).channels.every((x) => !x.canSend)); t('read-only key');
  const d = makeClient(url, nv.key); await d.login();
  await rejects(d.call('voiceJoin', G1, '300000000000000003'), /Voice is disabled/);
  assert((await d.call('getChannels', G1)).channels.every((x) => !x.canJoin)); t('no-voice key');

  // 5. events only to the right clients
  core.emit('event', 'messageCreate', { id: 'm', channelId: '300000000000000002', guildId: G2 });
  core.emit('event', 'messageCreate', { id: 'm', channelId: '300000000000000001', guildId: G1 });
  await sleep(100);
  assert.strictEqual(a.events.filter((e) => e[0] === 'messageCreate').length, 1);
  assert.strictEqual(a.events.find((e) => e[0] === 'messageCreate')[1].guildId, G1); t('events filtered per client guilds');

  // 6. voice ownership + audio routing
  const VC = '300000000000000003';
  await a.call('voiceJoin', G1, VC);
  await rejects(b.call('voiceJoin', G1, VC), /already in a voice channel/);
  a.sendMic(new Uint8Array(3840)); b.sendMic(new Uint8Array(3840)); await sleep(100);
  assert.strictEqual(core.calls.filter((x) => x[0] === 'voiceMic').length, 1); t('only voice owner can send mic audio');
  const pcm = Buffer.from([1, 0, 2, 0, 3, 0, 4, 0]);
  core.emit('event', 'voiceAudio', { userId: '777777777777777777', pcm }); await sleep(100);
  assert.strictEqual(a.audio.length, 1); assert.strictEqual(a.audio[0][0], '777777777777777777'); assert(a.audio[0][1].equals(pcm));
  assert.strictEqual(b.audio.length, 0); t('voice audio delivered to owner only, bytes intact');
  core.emit('event', 'voiceSpeaking', { userId: '5', speaking: true }); await sleep(100);
  assert(a.events.some((e) => e[0] === 'voiceSpeaking') && b.events.some((e) => e[0] === 'voiceSpeaking')); t('speaking indicator to everyone in that guild');
  assert.strictEqual(await b.call('voiceLeave'), true); assert.strictEqual(core.voice.guildId, G1); // non-owner can't kick the owner
  const before = core.calls.length;
  await a.logout(); await sleep(200);
  assert(core.calls.slice(before).some((x) => x[0] === 'voiceLeave')); t('owner disconnect leaves voice; non-owner cannot end it');

  // 7. rate limit
  const e = makeClient(url, locked.key); await e.login();
  let limited = 0; for (let i = 0; i < 9; i++) { try { await e.call('sendMessage', '300000000000000001', 'spam', []); } catch (err) { if (/too fast/.test(err.message)) limited++; } }
  assert(limited >= 3); t('send rate limit');

  // 8. revoke drops live session
  const f = makeClient(url, nv.key); await f.login();
  relay.keys.revoke(nv.entry.id);
  for (let i = 0; i < 40 && !f.conn.length; i++) await sleep(100);
  assert(f.conn.length && f.conn[0][0] === 'down' && f.conn[0][1].fatal && /revoked/i.test(f.conn[0][1].error)); t('revoked key disconnects live session');
  await rejects(makeClient(url, nv.key).login(), /Invalid access key/); t('revoked key cannot log in again');

  // 9. auto-reconnect when the server drops (non-fatal)
  const g = makeClient(url, locked.key); await g.login();
  for (const s of relay.sessions) if (s.entry.id === locked.entry.id) s.ws.terminate();
  for (let i = 0; i < 50 && !g.conn.some((x) => x[0] === 'up'); i++) await sleep(100);
  assert(g.conn[0][0] === 'down' && !g.conn[0][1].fatal && g.conn.some((x) => x[0] === 'up' && x[1].reconnect));
  assert.strictEqual((await g.call('listGuilds')).length, 1); t('client auto-reconnects after a dropped connection');

  await relay.close();
  console.log('\nAll relay tests passed.');
  process.exit(0);
})().catch((e) => { console.error('\nFAILED:', e); process.exit(1); });
