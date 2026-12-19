#!/usr/bin/env node
'use strict';
/**
 * Relay admin CLI (run on the machine that hosts the relay).
 *
 *   node relay/admin.js set-token
 *   node relay/admin.js add-key "Mario" [--guilds 123,456] [--no-voice] [--read-only] [--relay wss://host]
 *   node relay/admin.js list-keys
 *   node relay/admin.js revoke <id|name>
 */
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { Writable } = require('stream');
const { KeyStore } = require('./keys');

const dataDir = path.resolve(process.env.RELAY_DATA || path.join(__dirname, 'data'));
const keys = new KeyStore(dataDir);

function flag(args, name) { const i = args.indexOf(name); if (i < 0) return undefined; const v = args[i + 1]; args.splice(i, v && !v.startsWith('--') ? 2 : 1); return v && !v.startsWith('--') ? v : true; }

function promptHidden(q) {
  return new Promise((resolve) => {
    process.stdout.write(q);
    const muted = new Writable({ write(_c, _e, cb) { cb(); } });
    const rl = readline.createInterface({ input: process.stdin, output: muted, terminal: !!process.stdin.isTTY });
    rl.question('', (a) => { rl.close(); process.stdout.write('\n'); resolve(a); });
  });
}

(async () => {
  const [cmd, ...rest] = process.argv.slice(2);
  switch (cmd) {
    case 'set-token': {
      const t = (await promptHidden('Paste the bot token (input is hidden): ')).trim();
      if (!t) { console.error('Nothing entered.'); process.exit(1); }
      if (t.split('.').length !== 3) console.warn('Warning: this does not look like a bot token (expected three dot-separated parts).');
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(path.join(dataDir, 'token.txt'), t, { mode: 0o600 });
      console.log('Saved to ' + path.join(dataDir, 'token.txt') + ' (owner-only). Restart the relay to apply.');
      break;
    }
    case 'add-key': {
      const args = rest.slice();
      const guilds = flag(args, '--guilds'); const noVoice = flag(args, '--no-voice');
      const readOnly = flag(args, '--read-only'); const relay = flag(args, '--relay');
      const name = args.join(' ').trim();
      if (!name) { console.error('Give the key a name, e.g.  add-key "Mario"'); process.exit(1); }
      const gl = typeof guilds === 'string' ? guilds.split(',').map((x) => x.trim()).filter(Boolean) : null;
      if (gl && gl.some((g) => !/^\d{15,22}$/.test(g))) { console.error('--guilds must be a comma-separated list of server IDs.'); process.exit(1); }
      const { key, entry } = keys.add({ name, guilds: gl, voice: !noVoice, readOnly: !!readOnly });
      console.log(`\nAccess key for "${entry.name}" (id ${entry.id}):\n\n  ${key}\n`);
      console.log('Shown once; only its hash is stored. Servers: ' + (entry.guilds ? entry.guilds.join(', ') + ' (locked)' : 'person can add any server the bot is in') +
        ` | voice: ${entry.voice ? 'yes' : 'no'} | send messages: ${entry.readOnly ? 'no' : 'yes'}`);
      const r = typeof relay === 'string' ? relay : 'wss://YOUR-RELAY-HOST';
      console.log(`\nBuild their app:\n  node tools/build-locked.js --relay ${r} --key ${key} --name "Botcord" --target win`);
      console.log('                                                                     (or --target android)\n');
      break;
    }
    case 'list-keys': {
      const list = keys.list();
      if (!list.length) return console.log('No keys.');
      for (const e of list) console.log(`${e.id}  ${e.name.padEnd(20)} servers: ${e.guilds ? e.guilds.join(',') : 'any'}  voice:${e.voice ? 'y' : 'n'}  send:${e.readOnly ? 'n' : 'y'}  created ${e.created}`);
      break;
    }
    case 'revoke': {
      const n = keys.revoke(rest.join(' ').trim());
      console.log(n ? `Revoked ${n} key(s). Connected apps using it are dropped within a second.` : 'No key with that id or name.');
      break;
    }
    default:
      console.log('Commands: set-token | add-key "<name>" [--guilds id,id] [--no-voice] [--read-only] [--relay wss://host] | list-keys | revoke <id|name>');
  }
})();
