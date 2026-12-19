'use strict';
/**
 * Encrypted token storage.
 *
 * Two modes, chosen at save time:
 *   "os"         -> Electron safeStorage (Windows DPAPI / macOS Keychain / Linux libsecret).
 *                   The token can only be decrypted by this OS user on this machine.
 *   "passphrase" -> AES-256-GCM, key derived from a user passphrase with scrypt.
 *                   Nothing to remember if you use "os"; much stronger if the PC is shared.
 *
 * This module does not import electron directly. The host passes in `safeStorage`
 * (Electron main process) or an equivalent adapter (e.g. Android Keystore on mobile),
 * which keeps it reusable outside Electron.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

class Vault {
  /**
   * @param {string} dir directory where vault.json is stored
   * @param {{isEncryptionAvailable():boolean, encryptString(s:string):Buffer, decryptString(b:Buffer):string}|null} osStore
   */
  constructor(dir, osStore) {
    this.file = path.join(dir, 'vault.json');
    this.osStore = osStore;
  }

  _read() {
    try { return JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { return null; }
  }

  exists() { return !!this._read(); }

  mode() { const v = this._read(); return v ? v.mode : null; }

  osAvailable() { return !!(this.osStore && this.osStore.isEncryptionAvailable()); }

  save(token, passphrase) {
    let record;
    if (passphrase) {
      const salt = crypto.randomBytes(16);
      const iv = crypto.randomBytes(12);
      const key = crypto.scryptSync(passphrase, salt, 32, { N: 1 << 15, r: 8, p: 1, maxmem: 128 * 1024 * 1024 });
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      const data = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
      record = {
        v: 1, mode: 'passphrase',
        salt: salt.toString('base64'), iv: iv.toString('base64'),
        tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64'),
      };
    } else if (this.osAvailable()) {
      record = { v: 1, mode: 'os', data: this.osStore.encryptString(token).toString('base64') };
    } else {
      throw new Error('OS secure storage is not available here. Set a passphrase instead.');
    }
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(record), { mode: 0o600 });
  }

  load(passphrase) {
    const r = this._read();
    if (!r) throw new Error('No saved token.');
    if (r.mode === 'os') {
      return this.osStore.decryptString(Buffer.from(r.data, 'base64'));
    }
    if (!passphrase) throw new Error('Passphrase required.');
    const key = crypto.scryptSync(passphrase, Buffer.from(r.salt, 'base64'), 32, { N: 1 << 15, r: 8, p: 1, maxmem: 128 * 1024 * 1024 });
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(r.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(r.tag, 'base64'));
    try {
      return Buffer.concat([decipher.update(Buffer.from(r.data, 'base64')), decipher.final()]).toString('utf8');
    } catch {
      throw new Error('Wrong passphrase.');
    }
  }

  clear() { try { fs.unlinkSync(this.file); } catch { /* already gone */ } }
}

module.exports = { Vault };
