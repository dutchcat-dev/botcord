'use strict';
const { contextBridge, ipcRenderer } = require('electron');

/**
 * The renderer only ever talks to `window.bridge` (renderer/bridge.js maps it to this `localBridge`, or to a relay WebSocket in locked builds). A mobile build provides the same
 * object (backed by nodejs-mobile messaging instead of Electron IPC), so renderer/ is shared.
 */
contextBridge.exposeInMainWorld('localBridge', {
  platform: 'desktop',
  locked: false,
  vaultStatus: () => ipcRenderer.invoke('vault:status'),
  vaultClear: () => ipcRenderer.invoke('vault:clear'),
  login: (opts) => ipcRenderer.invoke('auth:login', opts)
    .catch((e) => { throw new Error(String(e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')); }),
  logout: () => ipcRenderer.invoke('auth:logout'),
  call: async (method, ...args) => {
    const r = await ipcRenderer.invoke('bot:call', method, args);
    if (!r.ok) throw new Error(r.error);
    return r.data;
  },
  sendMic: (chunk) => ipcRenderer.send('voice:mic', chunk),
  onEvent: (cb) => ipcRenderer.on('bot:event', (_e, d) => cb(d.name, d.payload)),
  onVoiceAudio: (cb) => ipcRenderer.on('voice:audio', (_e, d) => cb(d.userId, d.pcm)),
  onConnection: () => {},
});
