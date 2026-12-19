'use strict';
/* Botcord renderer. Talks only to window.bridge (see preload.js). Plain JS, no build step. */
(() => {
  const $ = (id) => document.getElementById(id);
  const bridge = window.bridge;
  const mobileMQ = window.matchMedia('(max-width: 768px)');
  const coarse = window.matchMedia('(pointer: coarse)').matches;

  const S = {
    me: null, intents: {}, guilds: [], guildId: null,
    cats: [], channels: [], channelId: null, canSend: true,
    msgs: [], loadingOld: false, noMore: false,
    voice: { connected: false, guildId: null, channelId: null, muted: false, deaf: false },
    voiceStates: {}, speaking: new Set(), unread: new Set(), collapsed: new Set(),
    replyTo: null, files: [], vaultSt: null,
  };

  // ---------- helpers ----------
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  function h(tag, props = {}, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (v == null || v === false) continue;
      if (k === 'class') e.className = v;
      else if (k === 'text') e.textContent = v;
      else if (k === 'html') e.innerHTML = v;
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
      else e.setAttribute(k, v === true ? '' : v);
    }
    for (const k of kids.flat()) if (k != null) e.append(k.nodeType ? k : document.createTextNode(k));
    return e;
  }
  let toastTimer;
  function toast(msg) {
    const t = $('toast'); t.textContent = msg; t.classList.remove('hidden');
    clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.add('hidden'), 4000);
  }
  const call = (m, ...a) => bridge.call(m, ...a);
  const guild = () => S.guilds.find((g) => g.id === S.guildId);
  const channel = () => S.channels.find((c) => c.id === S.channelId);

  // ---------- markdown ----------
  function md(text, opts = {}) {
    const stash = [];
    const hold = (html) => { stash.push(html); return '\u0000' + (stash.length - 1) + '\u0000'; };
    let t = esc(text);
    t = t.replace(/```(?:[a-z0-9+#-]*\n)?([\s\S]*?)```/gi, (_m, c) => hold('<pre><code>' + c.replace(/^\n|\n$/g, '') + '</code></pre>'));
    t = t.replace(/`([^`\n]+)`/g, (_m, c) => hold('<code>' + c + '</code>'));
    t = t.replace(/&lt;(a?):(\w+):(\d+)&gt;/g, (_m, a, n, id) => hold(
      `<img class="emoji${opts.jumbo ? ' big' : ''}" alt=":${n}:" title=":${n}:" src="https://cdn.discordapp.com/emojis/${id}.${a ? 'gif' : 'png'}?size=64">`));
    t = t.replace(/(https?:\/\/[^\s<]+[^\s<.,;:!?)\]'"])/g, (u) => hold(`<a href="${u}" target="_blank" rel="noopener noreferrer">${u}</a>`));
    t = t.replace(/\|\|([\s\S]+?)\|\|/g, '<span class="spoiler">$1</span>');
    t = t.replace(/\*\*([\s\S]+?)\*\*/g, '<b>$1</b>');
    t = t.replace(/__([\s\S]+?)__/g, '<u>$1</u>');
    t = t.replace(/(^|[^*\w])\*(?!\s)([^*\n]+?)\*(?!\w)/g, '$1<i>$2</i>');
    t = t.replace(/(^|[^_\w])_(?!\s)([^_\n]+?)_(?!\w)/g, '$1<i>$2</i>');
    t = t.replace(/~~([\s\S]+?)~~/g, '<s>$1</s>');
    t = t.replace(/(^|\n)&gt; ([^\n]*)/g, '$1<blockquote>$2</blockquote>');
    t = t.replace(/(^|\s)(@everyone|@here)\b/g, '$1<span class="mention">$2</span>');
    t = t.replace(/\u0000(\d+)\u0000/g, (_m, i) => stash[+i]);
    return t.replace(/<\/blockquote>\n/g, '</blockquote>');
  }
  const onlyEmoji = (s) => /^\s*(<a?:\w+:\d+>\s*){1,27}$/.test(s);

  const sameDay = (a, b) => new Date(a).toDateString() === new Date(b).toDateString();
  function fmtTime(ts) { return new Date(ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }); }
  function fmtStamp(ts) {
    const d = new Date(ts), now = new Date();
    if (sameDay(ts, now)) return 'Today at ' + fmtTime(ts);
    const y = new Date(now); y.setDate(y.getDate() - 1);
    if (sameDay(ts, y)) return 'Yesterday at ' + fmtTime(ts);
    return d.toLocaleDateString() + ' ' + fmtTime(ts);
  }
  const fmtSize = (b) => (b > 1048576 ? (b / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1024)) + ' KB');

  // ---------- login ----------
  // Locked build: no token form at all, just a connection screen with Retry.
  function lockedScreen(err, busy) {
    $('app').classList.add('hidden');
    $('login').classList.remove('hidden');
    $('loginTitle').textContent = bridge.appName || 'Botcord';
    $('loginSub').textContent = busy ? 'Connecting…' : (err ? 'Could not connect.' : '');
    ['loginTokenWrap', 'passWrap', 'rememberRow', 'usePassRow', 'forgetBtn'].forEach((id) => $(id).classList.add('hidden'));
    $('loginErr').textContent = err || '';
    $('loginBtn').disabled = !!busy; $('loginBtn').textContent = busy ? 'Connecting…' : 'Retry';
  }

  async function showLogin(err) {
    if (bridge.locked) return lockedScreen(err);
    S.vaultSt = await bridge.vaultStatus();
    const st = S.vaultSt;
    $('app').classList.add('hidden');
    $('login').classList.remove('hidden');
    $('loginErr').textContent = err || '';
    $('loginBtn').disabled = false; $('loginBtn').textContent = 'Log In';
    $('tokenInput').value = '';
    if (st.exists) {
      $('loginTokenWrap').classList.add('hidden');
      $('rememberRow').classList.add('hidden'); $('usePassRow').classList.add('hidden');
      $('forgetBtn').classList.remove('hidden');
      $('passWrap').classList.toggle('hidden', st.mode !== 'passphrase');
      $('passLabel').textContent = 'PASSPHRASE';
    } else {
      $('loginTokenWrap').classList.remove('hidden');
      $('rememberRow').classList.remove('hidden'); $('usePassRow').classList.remove('hidden');
      $('forgetBtn').classList.add('hidden');
      if (!st.osAvailable) { $('usePassInput').checked = true; $('usePassInput').disabled = true; }
      syncLoginForm();
    }
  }
  function syncLoginForm() {
    if (S.vaultSt && S.vaultSt.exists) return;
    const remember = $('rememberInput').checked;
    $('usePassRow').classList.toggle('hidden', !remember);
    const needPass = remember && $('usePassInput').checked;
    $('passWrap').classList.toggle('hidden', !needPass);
    $('passLabel').textContent = 'CHOOSE A PASSPHRASE';
  }
  $('rememberInput').addEventListener('change', syncLoginForm);
  $('usePassInput').addEventListener('change', syncLoginForm);
  $('forgetBtn').addEventListener('click', async () => { await bridge.vaultClear(); showLogin(); });

  $('loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (bridge.locked) return doLogin({});
    const st = S.vaultSt || { exists: false };
    const token = $('tokenInput').value.trim();
    const passphrase = $('passInput').value;
    const remember = $('rememberInput').checked;
    const usePassphrase = !$('passWrap').classList.contains('hidden') && !st.exists;
    if (!st.exists && !token) return ($('loginErr').textContent = 'Paste your bot token first.');
    if (usePassphrase && remember && passphrase.length < 6) return ($('loginErr').textContent = 'Passphrase must be at least 6 characters.');
    if (st.exists && st.mode === 'passphrase' && !passphrase) return ($('loginErr').textContent = 'Enter your passphrase.');
    await doLogin({ token: st.exists ? undefined : token, passphrase, remember, usePassphrase });
  });

  async function doLogin(opts) {
    $('loginErr').textContent = '';
    if (bridge.locked) lockedScreen('', true);
    $('loginBtn').disabled = true; $('loginBtn').textContent = bridge.locked ? 'Connecting…' : 'Logging in…';
    try {
      const r = await bridge.login(opts);
      $('passInput').value = ''; $('tokenInput').value = '';
      await enterApp(r);
    } catch (err) {
      await showLogin(err.message);
    }
  }

  async function enterApp(r) {
    S.me = r.user; S.intents = r.intents;
    S.canAdd = r.canAddGuilds !== false;
    $('logoutBtn').classList.toggle('hidden', !!bridge.locked); // locked builds have nothing to log out of
    $('login').classList.add('hidden');
    $('app').classList.remove('hidden');
    $('meAvatar').src = S.me.avatar; $('meName').textContent = S.me.username;
    S.guilds = await call('listGuilds');
    renderRail();
    if (S.guilds.length) selectGuild(S.guilds[0].id);
    else { $('guildName').textContent = 'No servers yet'; if (mobileMQ.matches) openNav(true); }
  }

  $('logoutBtn').addEventListener('click', async () => {
    await leaveVoice();
    await bridge.logout();
    Object.assign(S, { me: null, guilds: [], guildId: null, channels: [], cats: [], channelId: null, msgs: [] });
    $('messages').innerHTML = ''; $('channelList').innerHTML = ''; $('members').innerHTML = '';
    showLogin();
  });

  // ---------- rail / servers ----------
  function renderRail() {
    const rail = $('rail'); rail.innerHTML = '';
    for (const g of S.guilds) {
      const btn = h('button', { class: 'rail-item', title: g.name, onclick: () => selectGuild(g.id) },
        g.icon ? h('img', { src: g.icon, alt: '' }) : g.acronym);
      rail.append(h('div', { class: 'rail-wrap' + (g.id === S.guildId ? ' active' : '') }, btn));
      if (g.id === S.guildId) btn.classList.add('active');
    }
    if (S.guilds.length) rail.append(h('div', { class: 'rail-sep' }));
    if (S.canAdd !== false) rail.append(h('button', { class: 'rail-item add', title: 'Add a server', onclick: openAddModal }, '+'));
  }

  function openAddModal() { $('addErr').textContent = ''; $('guildIdInput').value = ''; $('modal').classList.remove('hidden'); $('guildIdInput').focus(); }
  $('addCancel').addEventListener('click', () => $('modal').classList.add('hidden'));
  $('modal').addEventListener('click', (e) => { if (e.target === $('modal')) $('modal').classList.add('hidden'); });
  $('addForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const g = await call('addGuild', $('guildIdInput').value);
      S.guilds.push(g); $('modal').classList.add('hidden'); renderRail(); selectGuild(g.id);
    } catch (err) { $('addErr').textContent = err.message; }
  });

  $('sideHead').addEventListener('click', async () => {
    const g = guild(); if (!g || S.canAdd === false) return;
    if (!confirm(`Remove "${g.name}" from Botcord? The bot stays in the server.`)) return;
    if (S.voice.connected && S.voice.guildId === g.id) await leaveVoice();
    await call('removeGuild', g.id);
    S.guilds = S.guilds.filter((x) => x.id !== g.id);
    S.guildId = null; S.channels = []; S.cats = []; S.channelId = null;
    renderRail(); $('channelList').innerHTML = ''; $('members').innerHTML = '';
    $('messages').innerHTML = '<div class="empty">Select a server.</div>'; $('composer').classList.add('hidden');
    $('guildName').textContent = 'Select a server';
    if (S.guilds.length) selectGuild(S.guilds[0].id);
  });

  async function selectGuild(id) {
    S.guildId = id; S.channelId = null; S.msgs = [];
    renderRail();
    $('guildName').textContent = guild().name;
    $('messages').innerHTML = ''; $('composer').classList.add('hidden');
    $('chanTitle').textContent = 'Welcome'; $('chanTopic').textContent = ''; $('chanHash').textContent = '#';
    try {
      await loadChannels();
      S.voiceStates = await call('getVoiceStates', id);
      renderChannels();
      loadMembers();
      const first = S.channels.find((c) => c.type === 'text' || c.type === 'announcement');
      if (first) openChannel(first.id, true);
      else $('messages').innerHTML = '<div class="empty">No readable text channels in this server.</div>';
    } catch (err) { toast(err.message); }
  }

  async function loadChannels() {
    const r = await call('getChannels', S.guildId);
    S.cats = r.categories; S.channels = r.channels;
  }

  // ---------- channel list ----------
  function renderChannels() {
    const box = $('channelList'); const top = box.scrollTop; box.innerHTML = '';
    const render = (list) => list.forEach((c) => box.append(...chanRows(c)));
    render(S.channels.filter((c) => !c.parentId));
    for (const cat of S.cats) {
      const kids = S.channels.filter((c) => c.parentId === cat.id);
      if (!kids.length) continue;
      const col = S.collapsed.has(cat.id);
      box.append(h('div', { class: 'cat' + (col ? ' collapsed' : ''), onclick: () => { col ? S.collapsed.delete(cat.id) : S.collapsed.add(cat.id); renderChannels(); } },
        h('span', { class: 'arrow' }, '▾'), cat.name));
      kids.filter((c) => !col || c.id === S.channelId || (S.voice.channelId === c.id)).forEach((c) => box.append(...chanRows(c)));
    }
    box.scrollTop = top;
  }

  function chanRows(c) {
    const isVoice = c.type === 'voice';
    const icon = isVoice ? '🔊' : c.type === 'announcement' ? '📢' : '#';
    const row = h('div', {
      class: 'chan' + (c.id === S.channelId ? ' active' : '') + (S.voice.channelId === c.id ? ' joined' : '') + (S.unread.has(c.id) ? ' joined' : ''),
      onclick: () => (isVoice ? joinVoice(c) : openChannel(c.id)),
    }, h('span', { class: 'ic' }, icon), h('span', { class: 'name' }, c.name));
    const rows = [row];
    if (isVoice && S.voiceStates[c.id]) {
      rows.push(h('div', { class: 'vc-users' }, S.voiceStates[c.id].map((u) =>
        h('div', { class: 'vc-user' + (S.speaking.has(u.id) ? ' speaking' : ''), 'data-uid': u.id },
          h('img', { src: u.avatar || '', alt: '' }), h('span', { class: 'name' }, u.name),
          u.deafened ? '🔇' : u.muted ? '🎙️✕' : ''))));
    }
    return rows;
  }

  function refreshSpeaking() {
    document.querySelectorAll('.vc-user').forEach((el) => el.classList.toggle('speaking', S.speaking.has(el.dataset.uid)));
  }

  // ---------- members ----------
  async function loadMembers() {
    const box = $('members'); box.innerHTML = '';
    try {
      const { members, complete } = await call('getMembers', S.guildId);
      const groups = new Map();
      for (const m of members) {
        const key = m.bot ? 'Bots' : m.roleName || 'Members';
        if (!groups.has(key)) groups.set(key, { pos: m.bot ? -2 : m.rolePos, list: [] });
        groups.get(key).list.push(m);
      }
      const ordered = [...groups.entries()].sort((a, b) => b[1].pos - a[1].pos);
      for (const [name, g] of ordered) {
        box.append(h('div', { class: 'role' }, `${name} — ${g.list.length}`));
        g.list.sort((a, b) => a.name.localeCompare(b.name)).forEach((m) => {
          box.append(h('div', { class: 'member' }, h('img', { src: m.avatar, alt: '' }),
            h('span', { class: 'name', style: m.color ? `color:${m.color}` : null }, m.name)));
        });
      }
      if (!complete) box.append(h('div', { class: 'note' }, 'Member list is partial. Enable "Server Members Intent" for the bot in the Developer Portal to see everyone.'));
    } catch (err) { box.append(h('div', { class: 'note' }, err.message)); }
  }
  $('membersBtn').addEventListener('click', () => {
    if (mobileMQ.matches) { $('app').classList.toggle('members-open'); $('app').classList.remove('nav-open'); }
    else $('members').classList.toggle('collapsed');
  });
  function openNav(open) { $('app').classList.toggle('nav-open', open); if (open) $('app').classList.remove('members-open'); }
  $('navBtn').addEventListener('click', () => openNav(!$('app').classList.contains('nav-open')));
  $('scrim').addEventListener('click', () => $('app').classList.remove('nav-open', 'members-open'));

  // ---------- messages ----------
  async function openChannel(id, silent) {
    const c = S.channels.find((x) => x.id === id); if (!c) return;
    S.channelId = id; S.msgs = []; S.noMore = false; S.unread.delete(id); S.replyTo = null; updateReply();
    $('chanTitle').textContent = c.name; $('chanHash').textContent = c.type === 'announcement' ? '📢' : '#';
    $('chanTopic').textContent = c.topic || '';
    S.canSend = c.canSend;
    const ta = $('msgInput');
    ta.disabled = !c.canSend; ta.placeholder = c.canSend ? `Message #${c.name}` : 'You do not have permission to send messages in this channel.';
    $('composer').classList.remove('hidden');
    renderChannels();
    if (mobileMQ.matches && !silent) $('app').classList.remove('nav-open');
    $('messages').innerHTML = '<div class="empty">Loading…</div>';
    try {
      const list = await call('getMessages', id);
      if (S.channelId !== id) return;
      S.msgs = list; renderMessages(true);
    } catch (err) { $('messages').innerHTML = ''; $('messages').append(h('div', { class: 'empty' }, err.message)); }
  }

  function isMediaAtt(a, kind) {
    const ct = a.contentType || ''; const n = (a.name || '').toLowerCase();
    if (kind === 'image') return ct.startsWith('image/') || /\.(png|jpe?g|gif|webp|avif|bmp)$/.test(n);
    if (kind === 'video') return ct.startsWith('video/') || /\.(mp4|webm|mov|m4v)$/.test(n);
    if (kind === 'audio') return ct.startsWith('audio/') || /\.(mp3|ogg|wav|flac|m4a|opus)$/.test(n);
    return false;
  }
  const lightbox = (src) => { const lb = $('lightbox'); lb.innerHTML = ''; lb.append(h('img', { src })); lb.classList.remove('hidden'); };
  $('lightbox').addEventListener('click', () => $('lightbox').classList.add('hidden'));
  const imgEl = (src, w, hgt) => h('img', { src, loading: 'lazy', alt: '', onclick: () => lightbox(src),
    style: w && hgt ? `aspect-ratio:${w}/${hgt}` : null });

  function renderEmbed(e, msg) {
    if (e.type === 'gifv' && e.video) {
      return h('div', { class: 'attach' }, h('video', { src: e.video.url, autoplay: true, loop: true, muted: true, playsinline: true, controls: false,
        onclick: (ev) => (ev.target.paused ? ev.target.play() : ev.target.pause()) }));
    }
    if (e.type === 'image') {
      const u = (e.thumbnail && e.thumbnail.url) || (e.image && e.image.url) || e.url;
      return h('div', { class: 'attach' }, imgEl(u));
    }
    const box = h('div', { class: 'embed', style: e.color ? `border-left-color:${e.color}` : null });
    if (e.provider) box.append(h('div', { class: 'e-prov' }, e.provider));
    if (e.author) box.append(h('div', { class: 'e-author' }, e.author.name));
    if (e.thumbnail && e.type !== 'video') box.append(h('img', { class: 'e-thumb', src: e.thumbnail.url, alt: '' }));
    if (e.title) box.append(e.url ? h('a', { class: 'e-title', href: e.url, target: '_blank', rel: 'noopener noreferrer', style: 'display:block' }, e.title) : h('div', { class: 'e-title plain' }, e.title));
    if (e.description) box.append(h('div', { class: 'e-desc', html: md(e.description) }));
    if (e.fields && e.fields.length) {
      const g = h('div', { class: 'e-fields' });
      e.fields.forEach((f) => g.append(h('div', { class: 'e-field' + (f.inline ? '' : ' block') }, h('b', { text: f.name }), h('span', { html: md(f.value) }))));
      box.append(g);
    }
    if (e.image) box.append(h('div', { class: 'e-img' }, imgEl(e.image.url)));
    else if (e.type === 'video' && e.thumbnail) box.append(h('div', { class: 'e-img' }, h('a', { href: e.url, target: '_blank', rel: 'noopener noreferrer' }, h('img', { src: e.thumbnail.url, alt: '' }))));
    if (e.footer) box.append(h('div', { class: 'e-foot', text: e.footer }));
    return box;
  }

  function buildMessage(m, prev) {
    const system = m.type !== 0 && m.type !== 19 && m.type !== 20 && m.type !== 23;
    const first = !prev || prev.author.id !== m.author.id || m.timestamp - prev.timestamp > 7 * 60000 || !!m.reply || system || prev.type > 23 || !sameDay(prev.timestamp, m.timestamp) || (prev.embeds && 0);
    const el = h('div', { class: 'msg' + (first ? ' first' : ''), 'data-id': m.id });
    if (first) el.append(h('img', { class: 'avatar', src: m.author.avatar, alt: '' }));
    else el.append(h('span', { class: 'stamp' }, fmtTime(m.timestamp)));

    const body = h('div', { class: 'msg-body' });
    if (first) {
      const head = h('div', { class: 'msg-head' },
        h('span', { class: 'author', style: m.author.color ? `color:${m.author.color}` : null, text: m.author.name }));
      if (m.author.bot) head.append(h('span', { class: 'bot-tag' }, 'APP'));
      head.append(h('span', { class: 'time' }, fmtStamp(m.timestamp)));
      body.append(head);
    }
    if (m.reply) {
      const ref = S.msgs.find((x) => x.id === m.reply.id);
      body.insertBefore(h('div', { class: 'reply-ref' }, ref ? `↪ ${ref.author.name}: ${(ref.content || 'Attachment').slice(0, 80)}` : '↪ Original message'), body.firstChild);
    }

    // Hide a bare link when it is fully represented by its embed (gifs, images), like Discord does.
    const bareLink = m.embeds.some((e) => (e.type === 'gifv' || e.type === 'image') && e.url && m.content.trim() === e.url);
    if (system && !m.content) body.append(h('div', { class: 'content', style: 'color:var(--text-muted);font-style:italic' }, '(system message)'));
    if (m.content && !bareLink) {
      const c = h('div', { class: 'content', html: md(m.content, { jumbo: onlyEmoji(m.content) }) });
      if (m.edited) c.append(h('span', { class: 'edited' }, ' (edited)'));
      body.append(c);
    }
    for (const s of m.stickers) body.append(h('div', { class: 'attach' }, h('img', { src: s.url, alt: s.name, style: 'max-width:160px;cursor:default' })));
    for (const a of m.attachments) {
      if (isMediaAtt(a, 'image')) body.append(h('div', { class: 'attach' }, imgEl(a.url, a.width, a.height)));
      else if (isMediaAtt(a, 'video')) body.append(h('div', { class: 'attach' }, h('video', { src: a.url, controls: true, preload: 'metadata' })));
      else if (isMediaAtt(a, 'audio')) body.append(h('div', { class: 'attach' }, h('audio', { src: a.url, controls: true })));
      else body.append(h('div', { class: 'attach' }, h('div', { class: 'file-card' },
        h('a', { href: a.url, target: '_blank', rel: 'noopener noreferrer', text: a.name }), h('span', { class: 'size' }, fmtSize(a.size)))));
    }
    for (const e of m.embeds) body.append(renderEmbed(e, m));
    if (m.reactions.length) {
      body.append(h('div', { class: 'reactions' }, m.reactions.map((r) => h('div', { class: 'reaction' },
        r.emoji.id ? h('img', { src: `https://cdn.discordapp.com/emojis/${r.emoji.id}.${r.emoji.animated ? 'gif' : 'png'}?size=32`, alt: '' }) : r.emoji.name, String(r.count)))));
    }
    el.append(body);

    const actions = h('div', { class: 'msg-actions' }, h('button', { class: 'icon-btn small', title: 'Reply', onclick: () => { S.replyTo = m; updateReply(); $('msgInput').focus(); } }, '↩'));
    if (m.author.id === S.me.id) actions.append(h('button', { class: 'icon-btn small', title: 'Delete', onclick: async () => {
      if (!confirm('Delete this message?')) return;
      try { await call('deleteMessage', m.channelId, m.id); } catch (err) { toast(err.message); }
    } }, '🗑'));
    el.append(actions);
    return el;
  }

  function renderMessages(stickBottom) {
    const box = $('messages'); const prevH = box.scrollHeight; const prevTop = box.scrollTop;
    box.innerHTML = '';
    if (!S.msgs.length) { box.append(h('div', { class: 'empty' }, 'This is the start of the channel.')); return; }
    let prev = null;
    for (const m of S.msgs) {
      if (!prev || !sameDay(prev.timestamp, m.timestamp)) box.append(h('div', { class: 'date-div' }, new Date(m.timestamp).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' })));
      box.append(buildMessage(m, prev)); prev = m;
    }
    if (stickBottom) box.scrollTop = box.scrollHeight; else box.scrollTop = prevTop + (box.scrollHeight - prevH);
    // Media loading shifts layout; keep pinned to the bottom for a moment after load.
    if (stickBottom) { const pin = () => { box.scrollTop = box.scrollHeight; }; box.querySelectorAll('img,video').forEach((n) => { n.addEventListener('load', pin, { once: true }); n.addEventListener('loadedmetadata', pin, { once: true }); }); }
  }

  function appendMessage(m) {
    const box = $('messages');
    const near = box.scrollHeight - box.scrollTop - box.clientHeight < 160;
    const prev = S.msgs[S.msgs.length - 1];
    if (S.msgs.some((x) => x.id === m.id)) return;
    S.msgs.push(m);
    if (!prev) return renderMessages(true);
    if (!sameDay(prev.timestamp, m.timestamp)) box.append(h('div', { class: 'date-div' }, new Date(m.timestamp).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' })));
    box.append(buildMessage(m, prev));
    if (near || m.author.id === S.me.id) {
      box.scrollTop = box.scrollHeight;
      box.lastChild.querySelectorAll('img,video').forEach((n) => { n.addEventListener('load', () => { box.scrollTop = box.scrollHeight; }, { once: true }); });
    }
  }

  $('messages').addEventListener('scroll', async (e) => {
    const box = e.target;
    if (box.scrollTop > 60 || S.loadingOld || S.noMore || !S.msgs.length) return;
    S.loadingOld = true;
    const cid = S.channelId;
    try {
      const older = await call('getMessages', cid, S.msgs[0].id);
      if (cid !== S.channelId) return;
      if (!older.length) S.noMore = true; else { S.msgs = older.concat(S.msgs); renderMessages(false); }
    } catch (err) { toast(err.message); }
    S.loadingOld = false;
  });
  document.addEventListener('click', (e) => { if (e.target.classList && e.target.classList.contains('spoiler')) e.target.classList.toggle('revealed'); });

  // ---------- composer ----------
  function updateReply() {
    $('replyBar').classList.toggle('hidden', !S.replyTo);
    if (S.replyTo) $('replyText').textContent = 'Replying to ' + S.replyTo.author.name;
  }
  $('replyCancel').addEventListener('click', () => { S.replyTo = null; updateReply(); });
  $('attachBtn').addEventListener('click', () => $('fileInput').click());
  $('fileInput').addEventListener('change', (e) => { addFiles([...e.target.files]); e.target.value = ''; });
  function addFiles(files) {
    for (const f of files) {
      if (f.size > 25 * 1024 * 1024) { toast(`${f.name} is larger than 25 MB.`); continue; }
      S.files.push(f);
    }
    renderAttach();
  }
  function renderAttach() {
    const box = $('attachPreview'); box.innerHTML = '';
    S.files.forEach((f, i) => box.append(h('div', { class: 'chip' }, f.name, h('button', { type: 'button', onclick: () => { S.files.splice(i, 1); renderAttach(); } }, '✕'))));
  }
  const ta = $('msgInput');
  ta.addEventListener('input', () => { ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight, window.innerHeight * 0.5) + 'px'; });
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !coarse && !e.isComposing) { e.preventDefault(); $('composer').requestSubmit(); }
  });
  ta.addEventListener('paste', (e) => {
    const files = [...(e.clipboardData?.files || [])];
    if (files.length) { e.preventDefault(); addFiles(files); }
  });
  $('composer').addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = ta.value.trim();
    if ((!text && !S.files.length) || !S.canSend) return;
    const files = await Promise.all(S.files.map(async (f) => ({ name: f.name, data: new Uint8Array(await f.arrayBuffer()) })));
    const replyTo = S.replyTo ? S.replyTo.id : null;
    const cid = S.channelId;
    ta.value = ''; ta.style.height = 'auto'; S.files = []; renderAttach(); S.replyTo = null; updateReply();
    try { await call('sendMessage', cid, text, files, replyTo); } catch (err) { toast('Could not send: ' + err.message); }
  });

  // ---------- voice ----------
  let playCtx = null, masterGain = null; const nextTime = new Map();
  let micCtx = null, micStream = null, micNode = null, micHang = 0;

  function ensurePlayback() {
    if (!playCtx) {
      playCtx = new AudioContext({ sampleRate: 48000 });
      masterGain = playCtx.createGain(); masterGain.connect(playCtx.destination);
    }
    if (playCtx.state === 'suspended') playCtx.resume();
    masterGain.gain.value = S.voice.deaf ? 0 : 1;
  }

  bridge.onVoiceAudio((userId, pcm) => {
    if (!playCtx || S.voice.deaf) return;
    const copy = pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.byteLength);
    const i16 = new Int16Array(copy);
    const frames = i16.length >> 1; if (!frames) return;
    const buf = playCtx.createBuffer(2, frames, 48000);
    const L = buf.getChannelData(0), R = buf.getChannelData(1);
    for (let i = 0; i < frames; i++) { L[i] = i16[2 * i] / 32768; R[i] = i16[2 * i + 1] / 32768; }
    const src = playCtx.createBufferSource(); src.buffer = buf; src.connect(masterGain);
    const now = playCtx.currentTime; let t = nextTime.get(userId) || 0;
    if (t < now + 0.02) t = now + 0.06; // small jitter buffer
    src.start(t); nextTime.set(userId, t + buf.duration);
  });

  async function startMic() {
    if (micStream) return;
    try {
      micStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
    } catch (err) { toast('Microphone unavailable: ' + err.message + '. You can still listen.'); return; }
    micCtx = new AudioContext({ sampleRate: 48000 });
    const src = micCtx.createMediaStreamSource(micStream);
    micNode = micCtx.createScriptProcessor(1024, 1, 1);
    const mute = micCtx.createGain(); mute.gain.value = 0;
    src.connect(micNode); micNode.connect(mute); mute.connect(micCtx.destination);
    micNode.onaudioprocess = (ev) => {
      if (S.voice.muted || S.voice.deaf || !S.voice.connected) return;
      const x = ev.inputBuffer.getChannelData(0);
      let sum = 0; for (let i = 0; i < x.length; i++) sum += x[i] * x[i];
      const rms = Math.sqrt(sum / x.length);
      if (rms > 0.012) micHang = 14; else if (micHang > 0) micHang--; else { setSelfSpeaking(false); return; }
      setSelfSpeaking(true);
      const out = new Int16Array(x.length * 2);
      for (let i = 0; i < x.length; i++) {
        const s = Math.max(-1, Math.min(1, x[i])); const v = s < 0 ? s * 0x8000 : s * 0x7fff;
        out[2 * i] = v; out[2 * i + 1] = v;
      }
      bridge.sendMic(new Uint8Array(out.buffer));
    };
  }
  function stopMic() {
    if (micNode) { micNode.disconnect(); micNode.onaudioprocess = null; micNode = null; }
    if (micStream) { micStream.getTracks().forEach((t) => t.stop()); micStream = null; }
    if (micCtx) { micCtx.close(); micCtx = null; }
    setSelfSpeaking(false);
  }
  let selfSpeaking = false;
  function setSelfSpeaking(v) {
    if (v === selfSpeaking || !S.me) return; selfSpeaking = v;
    v ? S.speaking.add(S.me.id) : S.speaking.delete(S.me.id); refreshSpeaking();
  }

  async function joinVoice(c) {
    if (!c.canJoin) return toast('The bot cannot join this voice channel.');
    if (S.voice.connected && S.voice.channelId === c.id) return;
    ensurePlayback();
    try {
      toast('Connecting to ' + c.name + '…');
      await call('voiceJoin', S.guildId, c.id);
      S.voice.connected = true; S.voice.guildId = S.guildId; S.voice.channelId = c.id;
      $('voiceBar').classList.remove('hidden'); $('vbChannel').textContent = c.name + ' / ' + guild().name;
      if (c.canSpeak) await startMic(); else toast('Connected, but the bot cannot speak in this channel.');
      S.voiceStates = await call('getVoiceStates', S.guildId); renderChannels();
    } catch (err) { toast(err.message); }
  }
  async function leaveVoice() {
    stopMic(); nextTime.clear();
    if (S.voice.connected) { try { await call('voiceLeave'); } catch { /* ignore */ } }
    voiceEnded();
  }
  function voiceEnded() {
    S.voice.connected = false; S.voice.channelId = null; S.voice.guildId = null;
    $('voiceBar').classList.add('hidden'); stopMic(); S.speaking.clear();
    if (S.guildId) renderChannels();
  }
  $('vbLeave').addEventListener('click', leaveVoice);
  $('micBtn').addEventListener('click', () => {
    S.voice.muted = !S.voice.muted;
    $('micBtn').classList.toggle('off', S.voice.muted);
    $('micOn').classList.toggle('hidden', S.voice.muted); $('micOff').classList.toggle('hidden', !S.voice.muted);
  });
  $('deafBtn').addEventListener('click', async () => {
    S.voice.deaf = !S.voice.deaf;
    $('deafBtn').classList.toggle('off', S.voice.deaf);
    $('deafOn').classList.toggle('hidden', S.voice.deaf); $('deafOff').classList.toggle('hidden', !S.voice.deaf);
    if (masterGain) masterGain.gain.value = S.voice.deaf ? 0 : 1;
    if (S.voice.connected) { try { await call('voiceSetDeaf', S.voice.deaf); } catch { /* ignore */ } }
  });

  // ---------- live events ----------
  bridge.onEvent(async (name, p) => {
    switch (name) {
      case 'messageCreate':
        if (p.channelId === S.channelId) appendMessage(p);
        else if (p.guildId === S.guildId && p.author.id !== S.me.id) { S.unread.add(p.channelId); renderChannels(); }
        break;
      case 'messageUpdate': {
        const i = S.msgs.findIndex((x) => x.id === p.id);
        if (i >= 0) { S.msgs[i] = p; renderMessages(false); }
        break;
      }
      case 'messageDelete':
        if (p.channelId === S.channelId) { S.msgs = S.msgs.filter((x) => x.id !== p.id); renderMessages(false); }
        break;
      case 'voiceStates':
        if (p.guildId === S.guildId) { try { S.voiceStates = await call('getVoiceStates', S.guildId); renderChannels(); } catch { /* ignore */ } }
        break;
      case 'voiceSpeaking':
        p.speaking ? S.speaking.add(p.userId) : S.speaking.delete(p.userId); refreshSpeaking();
        break;
      case 'voiceStatus':
        if (!p.connected && S.voice.connected) voiceEnded();
        break;
      case 'channelsChanged':
        if (p.guildId === S.guildId) { try { await loadChannels(); renderChannels(); } catch { /* ignore */ } }
        break;
      case 'guildChanged':
        try { S.guilds = await call('listGuilds'); renderRail(); if (guild()) $('guildName').textContent = guild().name; } catch { /* ignore */ }
        break;
      case 'guildGone':
        S.guilds = S.guilds.filter((g) => g.id !== p.id); renderRail();
        if (S.guildId === p.id) { toast('The bot was removed from that server.'); S.guildId = null; if (S.guilds.length) selectGuild(S.guilds[0].id); }
        break;
      case 'error': toast(p); break;
      default:
    }
  });

  // ---------- connection state (locked / relay builds) ----------
  bridge.onConnection(async (state, info) => {
    if (!S.me) return;
    if (state === 'down') {
      if (info && info.fatal) { S.me = null; voiceEnded(); showLogin(info.error); return; }
      toast('Connection lost. Reconnecting…');
      if (S.voice.connected) voiceEnded();
    } else if (state === 'up' && info && info.reconnect) {
      try {
        const prevCh = S.channelId;
        S.guilds = await call('listGuilds'); renderRail();
        const id = S.guilds.some((g) => g.id === S.guildId) ? S.guildId : (S.guilds[0] && S.guilds[0].id);
        if (id) { await selectGuild(id); if (S.channels.some((c) => c.id === prevCh)) openChannel(prevCh, true); }
        toast('Reconnected.');
      } catch (err) { toast(err.message); }
    }
  });

  // ---------- boot ----------
  (async function init() {
    if (bridge.locked) { await doLogin({}); return; }
    const st = await bridge.vaultStatus();
    S.vaultSt = st;
    if (st.exists && st.mode === 'os') {
      $('login').classList.remove('hidden');
      $('loginTokenWrap').classList.add('hidden');
      $('rememberRow').classList.add('hidden'); $('usePassRow').classList.add('hidden');
      $('loginBtn').disabled = true; $('loginBtn').textContent = 'Logging in…';
      await doLogin({});
    } else {
      await showLogin();
    }
  })();
})();
