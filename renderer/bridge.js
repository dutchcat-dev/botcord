'use strict';
/**
 * Picks the backend for the UI and exposes it as window.bridge.
 *   mode 'local' -> window.localBridge (Electron preload: bot runs inside the app)
 *   mode 'relay' -> a WebSocket to your relay server (works in Electron AND in the Android WebView).
 *                   The bot token never reaches this code; only a revocable access key does.
 */
(() => {
  const cfg = window.BOTCORD_CONFIG || { mode: 'local' };
  if (cfg.mode !== 'relay') { window.bridge = window.localBridge; return; }

  const eventCbs = []; const audioCbs = []; const connCbs = [];
  const pending = new Map();
  let ws = null, nextId = 1, manualClose = false, fatal = false, hello = null, retryTimer = null, backoff = 1000;

  const emitConn = (state, info) => connCbs.forEach((cb) => { try { cb(state, info); } catch { /* ignore */ } });

  function toB64(u8) {
    let s = ''; const CH = 0x8000;
    for (let i = 0; i < u8.length; i += CH) s += String.fromCharCode.apply(null, u8.subarray(i, i + CH));
    return btoa(s);
  }
  // ArrayBuffer.isView works across realms (instanceof does not), so binary args always encode correctly.
  const replacer = (_k, v) => (ArrayBuffer.isView(v) ? { __b64: toB64(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)) } : v);

  function onBinary(buf) {
    const u8 = new Uint8Array(buf);
    if (u8[0] !== 2 || u8.length < 3) return;
    const n = u8[1];
    const uid = String.fromCharCode.apply(null, u8.subarray(2, 2 + n));
    const pcm = u8.subarray(2 + n);
    audioCbs.forEach((cb) => cb(uid, pcm));
  }

  function failAll(err) { for (const p of pending.values()) { clearTimeout(p.t); p.reject(err); } pending.clear(); }

  function connect() {
    return new Promise((resolve, reject) => {
      let sock;
      try { sock = new WebSocket(cfg.relay); } catch { return reject(new Error('Invalid server address.')); }
      sock.binaryType = 'arraybuffer';
      let settled = false;
      const timer = setTimeout(() => { if (!settled) { settled = true; try { sock.close(); } catch { /* ignore */ } reject(new Error('The server did not respond.')); } }, 12000);

      sock.onopen = () => sock.send(JSON.stringify({ m: 'auth', key: cfg.key }));
      sock.onmessage = (ev) => {
        if (typeof ev.data !== 'string') return onBinary(ev.data);
        let msg; try { msg = JSON.parse(ev.data); } catch { return; }
        if (msg.m === 'hello') {
          settled = true; clearTimeout(timer); ws = sock; hello = msg;
          return resolve({ user: msg.user, intents: msg.intents, canAddGuilds: msg.canAddGuilds });
        }
        if (msg.m === 'authfail') { fatal = true; settled = true; clearTimeout(timer); return reject(new Error(msg.error || 'Access denied.')); }
        if (msg.m === 'event') return eventCbs.forEach((cb) => cb(msg.name, msg.payload));
        if (msg.id != null && pending.has(msg.id)) {
          const p = pending.get(msg.id); pending.delete(msg.id); clearTimeout(p.t);
          msg.ok ? p.resolve(msg.data) : p.reject(new Error(msg.error || 'Request failed.'));
        }
      };
      sock.onerror = () => {};
      sock.onclose = (ev) => {
        clearTimeout(timer);
        if (!settled) { settled = true; return reject(new Error('Cannot reach the server.')); }
        if (ws !== sock) return;
        ws = null; failAll(new Error('Connection lost.'));
        if (ev.code === 4001) fatal = true;
        if (manualClose) return;
        if (fatal) return emitConn('down', { fatal: true, error: ev.reason === 'revoked' ? 'Your access was revoked.' : 'Access denied.' });
        emitConn('down', {}); scheduleReconnect();
      };
    });
  }

  function scheduleReconnect() {
    clearTimeout(retryTimer);
    retryTimer = setTimeout(async () => {
      try { await connect(); backoff = 1000; emitConn('up', { reconnect: true }); }
      catch (err) {
        if (fatal) return emitConn('down', { fatal: true, error: err.message });
        backoff = Math.min(backoff * 2, 15000); scheduleReconnect();
      }
    }, backoff);
  }

  window.bridge = {
    locked: true,
    appName: cfg.appName || 'Botcord',
    vaultStatus: async () => ({ exists: false, mode: null, osAvailable: false }),
    vaultClear: async () => true,
    login: async () => { manualClose = false; fatal = false; return connect(); },
    logout: async () => { manualClose = true; clearTimeout(retryTimer); if (ws) ws.close(); ws = null; return true; },
    call: (method, ...args) => new Promise((resolve, reject) => {
      if (!ws || ws.readyState !== 1) return reject(new Error('Not connected to the server.'));
      const id = nextId++;
      const t = setTimeout(() => { pending.delete(id); reject(new Error('The server took too long to answer.')); }, 120000);
      pending.set(id, { resolve, reject, t });
      ws.send(JSON.stringify({ m: 'call', id, method, args }, replacer));
    }),
    sendMic: (chunk) => {
      if (!ws || ws.readyState !== 1 || ws.bufferedAmount > 1048576) return;
      const out = new Uint8Array(chunk.length + 1); out[0] = 1; out.set(chunk, 1); ws.send(out);
    },
    onEvent: (cb) => eventCbs.push(cb),
    onVoiceAudio: (cb) => audioCbs.push(cb),
    onConnection: (cb) => connCbs.push(cb),
  };
})();
