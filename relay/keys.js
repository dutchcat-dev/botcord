'use strict';
/**
 * Access keys for relay clients. Only the SHA-256 hash is stored, so a leaked keys.json
 * does not leak usable keys. A key is shown exactly once, when it is created.
 *
 * Per-key options:
 *   guilds   null  -> the person can add any server the bot is in (by ID)
 *            [ids] -> locked to exactly these servers, cannot add/remove
 *   voice    false -> cannot join voice channels
 *   readOnly true  -> can read but not send messages
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest();

class KeyStore {
  constructor(dir) { this.file = path.join(dir, 'keys.json'); }

  list() {
    try { const j = JSON.parse(fs.readFileSync(this.file, 'utf8')); return Array.isArray(j) ? j : []; } catch { return []; }
  }

  _save(list) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(list, null, 2), { mode: 0o600 });
  }

  add({ name, guilds = null, voice = true, readOnly = false }) {
    const list = this.list();
    const secret = 'bk_' + crypto.randomBytes(32).toString('base64url');
    let id; do { id = crypto.randomBytes(3).toString('hex'); } while (list.some((e) => e.id === id));
    const entry = {
      id, name: String(name || 'unnamed').slice(0, 60), hash: sha256(secret).toString('hex'),
      guilds: guilds && guilds.length ? guilds : null, voice: !!voice, readOnly: !!readOnly,
      created: new Date().toISOString(),
    };
    list.push(entry); this._save(list);
    return { key: secret, entry };
  }

  revoke(idOrName) {
    const list = this.list();
    const hit = list.filter((e) => e.id === idOrName || e.name === idOrName);
    if (!hit.length) return 0;
    this._save(list.filter((e) => !hit.includes(e)));
    return hit.length;
  }

  /** Constant-time lookup. Returns the key entry or null. */
  verify(secret) {
    if (typeof secret !== 'string' || secret.length < 20 || secret.length > 200) return null;
    const h = sha256(secret);
    let found = null;
    for (const e of this.list()) {
      const eh = Buffer.from(String(e.hash), 'hex');
      if (eh.length === h.length && crypto.timingSafeEqual(eh, h)) found = e;
    }
    return found;
  }
}

module.exports = { KeyStore };
