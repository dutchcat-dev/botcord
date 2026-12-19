#!/usr/bin/env node
'use strict';
/**
 * Build a "locked" app: an exe / AppImage / dmg / APK that connects to YOUR relay with an
 * access key. The bot token is not in the build at all, so the person using it can never read it.
 *
 *   node tools/build-locked.js --relay wss://relay.example.com --key bk_xxx --target win
 *
 *   --relay   relay address (wss://... ; ws:// only for testing on a LAN)
 *   --key     access key from  node relay/admin.js add-key
 *   --target  win | linux | mac | android | ios | stage      (stage = just prepare the folder)
 *   --name    app name shown in the window / launcher   (default "Botcord")
 *   --app-id  android package id                         (default com.botcord.client)
 *   --out     output folder                              (default dist-locked)
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const args = {};
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (a.startsWith('--')) { const n = a.slice(2); const v = process.argv[i + 1]; if (v && !v.startsWith('--')) { args[n] = v; i++; } else args[n] = true; }
}
const die = (m) => { console.error('\nError: ' + m + '\n'); process.exit(1); };

const relay = args.relay, key = args.key, target = args.target || 'stage';
const appName = String(args.name || 'Botcord').replace(/[^\p{L}\p{N} ._-]/gu, '').trim() || 'Botcord';
const appId = String(args['app-id'] || 'com.botcord.client');
const out = path.resolve(args.out || path.join(ROOT, 'dist-locked'));

if (!relay || !/^wss?:\/\/[^\s/]+/i.test(relay)) die('--relay must look like wss://your-relay-host (or ws://host:port for testing).');
if (!key || !/^bk_[A-Za-z0-9_-]{20,}$/.test(key)) die('--key must be an access key from:  node relay/admin.js add-key "name"');
if (!['win', 'linux', 'mac', 'android', 'ios', 'stage'].includes(target)) die('--target must be win, linux, mac, android or stage.');
if (!/^[a-zA-Z][\w]*(\.[a-zA-Z][\w]*)+$/.test(appId)) die('--app-id must look like com.example.app');
const insecure = /^ws:\/\//i.test(relay);
if (insecure) console.warn('\nWarning: ws:// is unencrypted. The access key, chat and voice travel in clear text. Use wss:// for anything beyond local testing.\n');
const relayOrigin = relay.replace(/^(wss?:\/\/[^/]+).*$/i, '$1');

function run(cmd, cmdArgs, cwd, extraEnv) {
  console.log(`\n> ${cmd} ${cmdArgs.join(' ')}   (in ${path.relative(ROOT, cwd) || '.'})`);
  const r = spawnSync(cmd, cmdArgs, { cwd, stdio: 'inherit', shell: process.platform === 'win32', env: { ...process.env, ...extraEnv } });
  if (r.status !== 0) die(`"${cmd} ${cmdArgs[0] || ''}" failed (exit ${r.status}).`);
}
function have(cmd, a = ['--version']) { try { return spawnSync(cmd, a, { shell: process.platform === 'win32' }).status === 0; } catch { return false; } }
function copyDir(src, dst) { fs.mkdirSync(dst, { recursive: true }); fs.cpSync(src, dst, { recursive: true }); }

// ---------- stage the web UI with the relay config baked in ----------
const stage = path.join(ROOT, '.stage', target);
fs.rmSync(stage, { recursive: true, force: true });
const uiDir = ['android', 'ios'].includes(target) ? path.join(stage, 'www') : path.join(stage, 'renderer');
copyDir(path.join(ROOT, 'renderer'), uiDir);

fs.writeFileSync(path.join(uiDir, 'config.js'),
  `window.BOTCORD_CONFIG = Object.freeze(${JSON.stringify({ mode: 'relay', relay, key, appName })});\n`);

let html = fs.readFileSync(path.join(uiDir, 'index.html'), 'utf8');
html = html.replace("connect-src 'self' ws: wss:", `connect-src 'self' ${relayOrigin}`); // can only talk to your relay
html = html.replace(/<title>[^<]*<\/title>/, `<title>${appName.replace(/[<>&]/g, '')}</title>`);
fs.writeFileSync(path.join(uiDir, 'index.html'), html);

if (target === 'stage') {
  console.log(`\nStaged at ${stage}\nOpen ${path.join(uiDir, 'index.html')} in a browser to try the UI against your relay.`);
  process.exit(0);
}

fs.mkdirSync(out, { recursive: true });

// ---------- desktop (Electron) ----------
if (!['android', 'ios'].includes(target)) {
  fs.copyFileSync(path.join(ROOT, 'locked', 'main.js'), path.join(stage, 'main.js'));
  const slug = appName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'botcord';
  const rootPkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const pkg = {
    name: slug, productName: appName, version: '1.0.0', main: 'main.js', description: appName,
    devDependencies: { electron: rootPkg.devDependencies.electron, 'electron-builder': rootPkg.devDependencies['electron-builder'] },
    build: {
      appId, productName: appName, files: ['main.js', 'renderer/**/*', 'package.json'],
      directories: { output: 'out' }, publish: null, // no auto-update feed: stops electron-builder looking for a publish target
      artifactName: '${productName}.${ext}',
      win: { target: ['portable'] }, linux: { target: ['AppImage'], category: 'Network' }, mac: { category: 'public.app-category.social-networking' },
    },
  };
  fs.writeFileSync(path.join(stage, 'package.json'), JSON.stringify(pkg, null, 2));
  const host = process.platform === 'win32' ? 'win' : process.platform === 'darwin' ? 'mac' : 'linux';
  if (host !== target) console.warn(`\nNote: you are on ${host} but building ${target}. Cross-building usually needs extra tools (Wine for Windows from Linux; macOS builds need a Mac). Building on the target OS is the reliable route.`);
  run('npm', ['install', '--no-audit', '--no-fund'], stage);
  run('npx', ['electron-builder', `--${target}`, '--publish', 'never'], stage);
  const outDir = path.join(stage, 'out');
  const made = fs.readdirSync(outDir).filter((f) => /\.(exe|AppImage|dmg|zip)$/i.test(f) && !/blockmap/.test(f));
  made.forEach((f) => fs.copyFileSync(path.join(outDir, f), path.join(out, f)));
  console.log(`\nDone. Give them:\n${made.map((f) => '  ' + path.join(out, f)).join('\n')}\n`);
  process.exit(0);
}

// ---------- Mobile (Capacitor) ----------
const CAP = '^7.6.11'; // Capacitor 7 supports Node >= 20.
if (Number(process.versions.node.split('.')[0]) < 20) die('Node 20 or newer is required.');

const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT;
if (target === 'android') {
  if (!have('java', ['-version'])) die('Java (JDK 21) not found. Install JDK 21 and make sure `java` is on PATH.');
  if (!sdk || !fs.existsSync(sdk)) die('Android SDK not found. Install Android Studio and set ANDROID_HOME.');
}
if (target === 'ios' && process.platform !== 'darwin') die('iOS builds require macOS and Xcode. Use the GitHub Actions workflow on a Mac runner, or run this command on your Mac.');

fs.writeFileSync(path.join(stage, 'package.json'), JSON.stringify({
  name: `botcord-${target}`, version: '1.0.0', private: true,
  dependencies: { '@capacitor/core': CAP, [target === 'ios' ? '@capacitor/ios' : '@capacitor/android']: CAP },
  devDependencies: { '@capacitor/cli': CAP },
}, null, 2));
const capConfig = {
  appId, appName, webDir: 'www',
  server: insecure ? { androidScheme: 'http', cleartext: true } : { androidScheme: 'https' },
  android: { allowMixedContent: false },
};
fs.writeFileSync(path.join(stage, 'capacitor.config.json'), JSON.stringify(capConfig, null, 2));

run('npm', ['install', '--no-audit', '--no-fund'], stage);
run('npx', ['cap', 'add', target], stage);

if (target === 'ios') {
  // iOS requires a usage description before WKWebView can request microphone access.
  const plist = path.join(stage, 'ios', 'App', 'App', 'Info.plist');
  let info = fs.readFileSync(plist, 'utf8');
  const mic = '<key>NSMicrophoneUsageDescription</key>\n\t<string>Botcord uses the microphone so you can talk in voice channels.</string>\n';
  if (!info.includes('NSMicrophoneUsageDescription')) info = info.replace('</dict>', `${mic}</dict>`);
  fs.writeFileSync(plist, info);
  run('npx', ['cap', 'sync', 'ios'], stage);
  run('xcodebuild', ['-project', 'ios/App/App.xcodeproj', '-scheme', 'App', '-sdk', 'iphonesimulator', '-configuration', 'Release', '-derivedDataPath', 'build/ios', 'CODE_SIGNING_ALLOWED=NO', 'build'], stage);
  const builtApp = path.join(stage, 'build', 'ios', 'Build', 'Products', 'Release-iphonesimulator', 'App.app');
  if (!fs.existsSync(builtApp)) die('Xcode finished but the simulator app was not found at ' + builtApp);
  const dest = path.join(out, appName.replace(/ /g, '-') + '-iOS-Simulator.app');
  copyDir(builtApp, dest);
  console.log(`\\nDone. Simulator build: ${dest}\\nThis .app is for the iOS Simulator. To install on a physical iPhone or publish on the App Store, configure Apple signing in Xcode.`);
  process.exit(0);
}

// Microphone permission (talking in voice channels) + no cloud backup of app data.
const manifestPath = path.join(stage, 'android', 'app', 'src', 'main', 'AndroidManifest.xml');
let manifest = fs.readFileSync(manifestPath, 'utf8');
const perms = ['RECORD_AUDIO', 'MODIFY_AUDIO_SETTINGS'].filter((p) => !manifest.includes(`android.permission.${p}`))
  .map((p) => `    <uses-permission android:name="android.permission.${p}" />\n`).join('');
manifest = manifest.replace(/(\s*)<\/manifest>/, `\n${perms}$1</manifest>`);
manifest = manifest.replace(/android:allowBackup="true"/, 'android:allowBackup="false"');
fs.writeFileSync(manifestPath, manifest);

run('npx', ['cap', 'sync', 'android'], stage);
const gradlew = process.platform === 'win32' ? 'gradlew.bat' : './gradlew';
if (process.platform !== 'win32') { try { fs.chmodSync(path.join(stage, 'android', 'gradlew'), 0o755); } catch { /* ignore */ } }
run(gradlew, ['assembleDebug'], path.join(stage, 'android'), { ANDROID_HOME: sdk, ANDROID_SDK_ROOT: sdk });

const apk = path.join(stage, 'android', 'app', 'build', 'outputs', 'apk', 'debug', 'app-debug.apk');
if (!fs.existsSync(apk)) die('Gradle finished but the APK was not found at ' + apk);
const dest = path.join(out, appName.replace(/ /g, '-') + '.apk');
fs.copyFileSync(apk, dest);
console.log(`\nDone. Give them:\n  ${dest}\n(Debug-signed: fine for sideloading. They must allow "install unknown apps".)\n`);
