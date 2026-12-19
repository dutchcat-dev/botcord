# Botcord

A Discord-style client that logs in as a **bot** (discord.js) instead of a user account:
text channels, images/GIFs/embeds, attachments, replies, voice (listen + talk), member list.
Desktop UI (exe) and phone UI (apk) share the same code.

There are two ways to use it:

| | **Personal mode** | **Locked mode** (for giving the app to someone) |
|---|---|---|
| Who has the bot token | the app, stored encrypted | only your **relay server**; the app never has it |
| What you hand out | run it yourself | a `.exe` / `.AppImage` / `.dmg` / `.apk` |
| What the other person can do | n/a | use the bot only as far as their **access key** allows |

---

## Personal mode

```bash
npm install
npm start
```
Paste the bot token on first launch (stored encrypted: OS keychain by default, or an AES-256-GCM
passphrase vault). Press **+** and paste a server ID (the bot must already be in it).
`npm run dist:win` builds your own `.exe`.

**Bot setup** (Discord Developer Portal): create an app, add a Bot, copy the token. Under
*Privileged Gateway Intents* enable **Message Content** and **Server Members** (without them the app still
works, but message text is blank and the member list is partial). Invite the bot with: View Channels, Send
Messages, Read Message History, Attach Files, Connect, Speak.

---

## Locked mode: give someone the app without giving them the token

### Why a relay (read this first)
A token inside an exe/apk can always be extracted (it has to be in memory to talk to Discord, and traffic can
be inspected). So the token lives on a small server you control, the **relay**. The apps connect to the relay
with a revocable **access key** and never see the token, not on disk, in memory, or on the network.

```
 friend's exe/apk  --(wss + access key)-->  YOUR relay (has the token)  -->  Discord
```

### 1. Run the relay (on a PC/VPS that stays on)
```bash
npm install --omit=dev
node relay/admin.js set-token          # paste the bot token (hidden input, saved owner-only in relay/data/)
node relay/server.js                   # or:  BOT_TOKEN=... node relay/server.js
```
It listens on port 8787 without TLS. Put TLS in front of it, because the access key and voice travel over it:
* **VPS with a domain:** Caddy, one line: `relay.example.com { reverse_proxy 127.0.0.1:8787 }` -> use `wss://relay.example.com`
* **From your own PC:** `cloudflared tunnel --url http://localhost:8787` gives an `https://...` address -> use it as `wss://...`
  (the free quick tunnel changes address every run; a named tunnel is stable)
* Or set `{"tls":{"cert":"cert.pem","key":"key.pem"}}` in `relay/data/relay.json`.

The relay must be online whenever they use the app.

### 2. Make an access key per person
```bash
node relay/admin.js add-key "Mario"                                # can add any server the bot is in, voice + send
node relay/admin.js add-key "Luigi" --guilds 123...,456...         # locked to these servers (no add/remove button)
node relay/admin.js add-key "Peach" --guilds 123... --read-only --no-voice
node relay/admin.js list-keys
node relay/admin.js revoke Mario                                   # live apps are dropped within ~1 second
```
The key is printed once; only its hash is stored.

### 3. Build their app
```bash
node tools/build-locked.js --relay wss://relay.example.com --key bk_XXXX --name "Mario Chat" --target win
```
`--target` = `win` (portable `.exe`), `linux` (AppImage), `mac` (`.dmg`, build on a Mac), `android` (`.apk`), `ios` (iOS Simulator `.app`, build on a Mac), or `stage`
(just prepare the folder). Output goes to `dist-locked/`. Build desktop targets on their own OS (cross-building
needs Wine/etc.). The locked app has **no token screen, no discord.js, no bot code**; its page can only
connect to your relay's address.

### The APK
Needs: **Node 20+, JDK 21, Android SDK** (`ANDROID_HOME` set; easiest is installing Android Studio once).
```bash
node tools/build-locked.js --target android --relay wss://relay.example.com --key bk_XXXX --name "Mario Chat"
```
Result: `dist-locked/Mario-Chat.apk` (debug-signed, fine for sideloading; they enable "install unknown apps").
It adds the microphone permission and uses Capacitor 7 (Capacitor 9 needs Node 24).

**No Android tooling? Build it in the cloud:** push this folder to a **private** GitHub repo, add a repository secret
`BOTCORD_KEY` (the access key), then Actions -> *Build locked APK* -> Run workflow -> enter your relay address ->
download the APK artifact. (`.github/workflows/build-apk.yml`, `.github/workflows/build-ios.yml`)

### What this does and does NOT protect (be realistic)
* **Protected:** the bot token. It never leaves the relay, so it can't be read from the app, memory or traffic, and
  can't be used anywhere else.
* **Not protected:** the *access key* is inside the app, so a determined person can extract it from the file.
  Treat it as revocable, not secret-forever. Limits: one key per person, `--guilds` to lock servers, `--read-only`,
  `--no-voice`, and `revoke` the moment you don't trust it. Rate limits are enforced on the relay.
* They can see whatever the bot can see in the servers their key allows, and (unless read-only) post as the bot there.
  You (the relay owner) can see everything too.
* The bot has **one voice connection**: if one person is in a voice channel, others get "already in a voice channel".
* If you ever pasted the token anywhere else, regenerate it in the Developer Portal and run `set-token` again.

## Tests
`node test/relay.test.js` runs 16 end-to-end checks (auth, per-key limits, voice routing, revoke, reconnect) against a
fake bot, no Discord needed.

## Files
`main.js`, `preload.js`, `src/` (personal mode: bot, voice, vault) · `relay/` (server, admin CLI, key store) ·
`renderer/` (UI; `bridge.js` picks local vs relay) · `locked/main.js` (minimal Electron shell for locked builds) ·
`tools/build-locked.js` · `.github/workflows/build-apk.yml`, `.github/workflows/build-ios.yml`

## Known limits
* Voice is PCM with a small jitter buffer: fine for casual use, not studio quality. The mic uses a simple volume gate.
* No presence dots, DMs, threads/forums, or clickable reactions. Only a **bot** token works here. A user token breaks Discord's ToS.
