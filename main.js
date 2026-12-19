'use strict';
const { app, BrowserWindow, ipcMain, safeStorage, shell, session } = require('electron');
const path = require('path');
const { Vault } = require('./src/vault');
const { BotCore } = require('./src/bot');

let win = null;
let core = null;
let vault = null;

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280, height: 800, minWidth: 940, minHeight: 560,
    backgroundColor: '#1e1f22',
    title: 'Botcord',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  // Open links in the real browser instead of inside the app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith('file://')) { e.preventDefault(); if (/^https?:\/\//i.test(url)) shell.openExternal(url); }
  });
}

app.whenReady().then(() => {
  // Only allow microphone access (needed for talking in voice channels).
  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => cb(permission === 'media'));
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => permission === 'media');

  const dir = app.getPath('userData');
  vault = new Vault(dir, safeStorage);
  core = new BotCore(dir);
  core.on('event', (name, payload) => {
    if (name === 'voiceAudio') return send('voice:audio', { userId: payload.userId, pcm: payload.pcm });
    send('bot:event', { name, payload });
  });

  // --- vault ---
  ipcMain.handle('vault:status', () => ({
    exists: vault.exists(), mode: vault.mode(), osAvailable: vault.osAvailable(),
  }));
  ipcMain.handle('vault:clear', () => { vault.clear(); return true; });

  // Log in with a freshly typed token (and save it) or with the stored one.
  ipcMain.handle('auth:login', async (_e, { token, passphrase, remember, usePassphrase }) => {
    let tok = token;
    if (!tok) tok = vault.load(passphrase);
    const result = await core.call('login', [tok.trim()]);
    if (token && remember) vault.save(tok.trim(), usePassphrase ? passphrase : null);
    return result;
  });
  ipcMain.handle('auth:logout', () => core.call('logout'));

  // Generic bot API passthrough.
  ipcMain.handle('bot:call', async (_e, method, args) => {
    try { return { ok: true, data: await core.call(method, args || []) }; }
    catch (err) { return { ok: false, error: String(err && err.message || err) }; }
  });
  // Mic frames are fire-and-forget for low latency.
  ipcMain.on('voice:mic', (_e, chunk) => { core.call('voiceMic', [chunk]).catch(() => {}); });

  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('window-all-closed', async () => {
  try { await core.call('logout'); } catch { /* ignore */ }
  if (process.platform !== 'darwin') app.quit();
});
