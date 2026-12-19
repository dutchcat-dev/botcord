'use strict';
/**
 * Bot core. Pure Node + discord.js, no Electron imports, so the same file can run
 * inside Electron's main process or inside nodejs-mobile for an Android build.
 *
 * Usage: const core = new BotCore(configDir); core.on('event', (name, payload) => ...);
 *        await core.call('login', [token]);
 */
const EventEmitter = require('events');
const fs = require('fs');
const path = require('path');
const {
  Client, GatewayIntentBits, ChannelType, PermissionsBitField, Partials,
} = require('discord.js');
const { VoiceManager } = require('./voice');

const PRIV_ERR = /disallowed intents|privileged intent/i;

class BotCore extends EventEmitter {
  /**
   * @param {string} configDir
   * @param {{trackAll?: boolean}} [opts] trackAll: emit events for every guild the bot is in
   *   (the relay filters them per connected client instead of using the local server list).
   */
  constructor(configDir, opts = {}) {
    super();
    this.trackAll = !!opts.trackAll;
    this.configFile = path.join(configDir, 'config.json');
    this.config = this._loadConfig();
    this.client = null;
    this.voice = null;
    this.intents = { members: false, content: false };
  }

  _loadConfig() {
    try { return JSON.parse(fs.readFileSync(this.configFile, 'utf8')); } catch { return { guilds: [] }; }
  }
  _saveConfig() {
    fs.mkdirSync(path.dirname(this.configFile), { recursive: true });
    fs.writeFileSync(this.configFile, JSON.stringify(this.config));
  }

  emitEvent(name, payload) { this.emit('event', name, payload); }

  /** Single entry point used by both the Electron IPC layer and any mobile bridge. */
  async call(method, args = []) {
    const fn = this['api_' + method];
    if (!fn) throw new Error('Unknown method: ' + method);
    return fn.apply(this, args);
  }

  // ---------- connection ----------
  async api_login(token) {
    if (this.client) await this.api_logout();
    let privileged = true;
    for (;;) {
      const intents = [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.GuildVoiceStates,
        GatewayIntentBits.GuildMessageReactions,
        GatewayIntentBits.GuildEmojisAndStickers,
      ];
      if (privileged) intents.push(GatewayIntentBits.MessageContent, GatewayIntentBits.GuildMembers);
      const client = new Client({ intents, partials: [Partials.Message, Partials.Channel] });
      try {
        await new Promise((resolve, reject) => {
          client.once('clientReady', resolve);
          client.once('error', reject);
          client.login(token).catch(reject);
        });
        this.client = client;
        this.intents = { members: privileged, content: privileged };
        break;
      } catch (e) {
        try { client.destroy(); } catch { /* ignore */ }
        if (privileged && PRIV_ERR.test(String(e && e.message))) { privileged = false; continue; }
        throw new Error(/invalid token|TokenInvalid/i.test(String(e && (e.code || e.message))) ? 'Invalid bot token.' : String(e.message || e));
      }
    }
    this._wire();
    this.voice = new VoiceManager(this.client, (n, p) => this.emitEvent(n, p));
    const u = this.client.user;
    return {
      user: { id: u.id, username: u.username, avatar: u.displayAvatarURL({ size: 128, extension: 'png' }) },
      intents: this.intents,
    };
  }

  async api_logout() {
    if (this.voice) { try { this.voice.leave(); } catch { /* ignore */ } this.voice = null; }
    if (this.client) { try { await this.client.destroy(); } catch { /* ignore */ } this.client = null; }
    return true;
  }

  _wire() {
    const c = this.client;
    c.on('messageCreate', (m) => { if (this._tracked(m.guildId)) this.emitEvent('messageCreate', this._msg(m)); });
    c.on('messageUpdate', (_o, m) => { if (this._tracked(m.guildId) && !m.partial) this.emitEvent('messageUpdate', this._msg(m)); });
    c.on('messageDelete', (m) => { if (this._tracked(m.guildId)) this.emitEvent('messageDelete', { id: m.id, channelId: m.channelId, guildId: m.guildId }); });
    c.on('voiceStateUpdate', (_o, n) => { if (this._tracked(n.guild.id)) this.emitEvent('voiceStates', { guildId: n.guild.id }); });
    c.on('guildDelete', (g) => this.emitEvent('guildGone', { id: g.id }));
    c.on('guildUpdate', (_o, g) => this.emitEvent('guildChanged', { id: g.id }));
    c.on('channelCreate', (ch) => ch.guildId && this.emitEvent('channelsChanged', { guildId: ch.guildId }));
    c.on('channelDelete', (ch) => ch.guildId && this.emitEvent('channelsChanged', { guildId: ch.guildId }));
    c.on('channelUpdate', (_o, ch) => ch.guildId && this.emitEvent('channelsChanged', { guildId: ch.guildId }));
    c.on('error', (e) => this.emitEvent('error', String(e && e.message || e)));
  }

  _tracked(guildId) { return !!guildId && (this.trackAll || this.config.guilds.includes(guildId)); }

  // ---------- servers ----------
  _guildInfo(g) {
    return {
      id: g.id, name: g.name,
      icon: g.iconURL({ size: 128, extension: 'png' }),
      acronym: g.nameAcronym,
      memberCount: g.memberCount,
    };
  }

  /** Info for one guild the bot is in (fetches if not cached); null if the bot is not a member. */
  async api_guildInfo(id) {
    let g = this.client.guilds.cache.get(id);
    if (!g) { try { g = await this.client.guilds.fetch(id); } catch { /* not a member */ } }
    return g ? this._guildInfo(g) : null;
  }

  /** Which guild a channel belongs to (null if unknown / not a guild channel). Used for authorization. */
  async api_channelGuild(channelId) {
    try { const ch = await this.client.channels.fetch(channelId); return (ch && ch.guildId) || null; } catch { return null; }
  }

  async api_listGuilds() {
    const out = [];
    for (const id of this.config.guilds) {
      const g = this.client.guilds.cache.get(id);
      if (g) out.push(this._guildInfo(g));
    }
    return out;
  }

  async api_addGuild(id) {
    id = String(id || '').trim();
    if (!/^\d{15,22}$/.test(id)) throw new Error('That does not look like a server ID.');
    if (this.config.guilds.includes(id)) throw new Error('That server is already added.');
    let g = this.client.guilds.cache.get(id);
    if (!g) {
      try { g = await this.client.guilds.fetch(id); } catch { /* not a member */ }
    }
    if (!g) throw new Error('The bot is not in that server. Invite the bot first, then try again.');
    this.config.guilds.push(id);
    this._saveConfig();
    return this._guildInfo(g);
  }

  async api_removeGuild(id) {
    this.config.guilds = this.config.guilds.filter((x) => x !== id);
    this._saveConfig();
    return true;
  }

  // ---------- channels ----------
  async api_getChannels(guildId) {
    const g = this.client.guilds.cache.get(guildId);
    if (!g) throw new Error('Server not found.');
    await g.channels.fetch();
    const me = g.members.me || (await g.members.fetchMe());
    const visible = g.channels.cache.filter((ch) => {
      if (ch.isThread()) return false;
      const p = ch.permissionsFor(me);
      return p && p.has(PermissionsBitField.Flags.ViewChannel);
    });
    const mapCh = (ch) => ({
      id: ch.id,
      name: ch.name,
      type: ch.type === ChannelType.GuildVoice || ch.type === ChannelType.GuildStageVoice ? 'voice'
        : ch.type === ChannelType.GuildAnnouncement ? 'announcement'
        : ch.type === ChannelType.GuildForum ? 'forum'
        : 'text',
      parentId: ch.parentId,
      position: ch.rawPosition,
      topic: ch.topic || null,
      canSend: !!ch.permissionsFor(me)?.has(PermissionsBitField.Flags.SendMessages),
      canJoin: !!ch.permissionsFor(me)?.has(PermissionsBitField.Flags.Connect),
      canSpeak: !!ch.permissionsFor(me)?.has(PermissionsBitField.Flags.Speak),
    });
    const cats = visible.filter((c) => c.type === ChannelType.GuildCategory)
      .map((c) => ({ id: c.id, name: c.name, position: c.rawPosition }))
      .sort((a, b) => a.position - b.position);
    const chans = visible.filter((c) => c.type !== ChannelType.GuildCategory)
      .map(mapCh)
      .filter((c) => c.type !== 'forum')
      .sort((a, b) => a.position - b.position);
    return { categories: cats, channels: chans };
  }

  async api_getVoiceStates(guildId) {
    const g = this.client.guilds.cache.get(guildId);
    const out = {};
    if (!g) return out;
    for (const vs of g.voiceStates.cache.values()) {
      if (!vs.channelId) continue;
      const m = vs.member;
      const user = m ? m.user : this.client.users.cache.get(vs.id);
      (out[vs.channelId] ||= []).push({
        id: vs.id,
        name: m ? m.displayName : (user ? user.username : vs.id),
        avatar: (m || user) ? (m ? m.displayAvatarURL({ size: 64, extension: 'png' }) : user.displayAvatarURL({ size: 64, extension: 'png' })) : null,
        muted: vs.selfMute || vs.serverMute,
        deafened: vs.selfDeaf || vs.serverDeaf,
        bot: user ? user.bot : false,
      });
    }
    return out;
  }

  // ---------- members ----------
  async api_getMembers(guildId) {
    const g = this.client.guilds.cache.get(guildId);
    if (!g) throw new Error('Server not found.');
    if (this.intents.members) {
      try { await g.members.fetch(); } catch { /* use cache */ }
    }
    const list = [...g.members.cache.values()].map((m) => ({
      id: m.id,
      name: m.displayName,
      avatar: m.displayAvatarURL({ size: 64, extension: 'png' }),
      color: m.displayHexColor && m.displayHexColor !== '#000000' ? m.displayHexColor : null,
      bot: m.user.bot,
      roleName: m.roles.hoist ? m.roles.hoist.name : null,
      rolePos: m.roles.hoist ? m.roles.hoist.position : -1,
    }));
    return { members: list, complete: this.intents.members };
  }

  // ---------- messages ----------
  _msg(m) {
    const member = m.member;
    const embeds = m.embeds.map((e) => ({
      type: e.data.type,
      url: e.url,
      title: e.title,
      description: e.description,
      color: e.hexColor,
      author: e.author ? { name: e.author.name, url: e.author.url } : null,
      footer: e.footer ? e.footer.text : null,
      fields: e.fields || [],
      image: e.image ? { url: e.image.url, width: e.image.width, height: e.image.height } : null,
      thumbnail: e.thumbnail ? { url: e.thumbnail.url } : null,
      video: e.video ? { url: e.video.url, width: e.video.width, height: e.video.height } : null,
      provider: e.provider ? e.provider.name : null,
    }));
    return {
      id: m.id,
      channelId: m.channelId,
      guildId: m.guildId,
      content: m.cleanContent,
      timestamp: m.createdTimestamp,
      edited: m.editedTimestamp,
      type: m.type,
      author: {
        id: m.author.id,
        name: member ? member.displayName : m.author.displayName || m.author.username,
        avatar: (member || m.author).displayAvatarURL({ size: 64, extension: 'png' }),
        color: member && member.displayHexColor !== '#000000' ? member.displayHexColor : null,
        bot: m.author.bot,
      },
      attachments: [...m.attachments.values()].map((a) => ({
        id: a.id, url: a.url, name: a.name, size: a.size,
        contentType: a.contentType, width: a.width, height: a.height,
      })),
      embeds,
      stickers: [...m.stickers.values()].map((s) => ({ id: s.id, name: s.name, url: s.url, format: s.format })),
      reactions: [...m.reactions.cache.values()].map((r) => ({
        emoji: r.emoji.id ? { id: r.emoji.id, name: r.emoji.name, animated: r.emoji.animated } : { name: r.emoji.name },
        count: r.count,
      })),
      reply: m.reference && m.reference.messageId ? { id: m.reference.messageId } : null,
    };
  }

  async api_getMessages(channelId, before) {
    const ch = await this.client.channels.fetch(channelId);
    if (!ch || !ch.messages) throw new Error('Not a text channel.');
    const opts = { limit: 50 };
    if (before) opts.before = before;
    const col = await ch.messages.fetch(opts);
    return [...col.values()].sort((a, b) => a.createdTimestamp - b.createdTimestamp).map((m) => this._msg(m));
  }

  async api_sendMessage(channelId, content, files, replyTo) {
    const ch = await this.client.channels.fetch(channelId);
    const payload = {};
    if (content) payload.content = content;
    if (files && files.length) {
      payload.files = files.map((f) => ({ attachment: Buffer.from(f.data), name: f.name }));
    }
    if (replyTo) payload.reply = { messageReference: replyTo, failIfNotExists: false };
    if (!payload.content && !payload.files) return null;
    payload.allowedMentions = { parse: ['users'], repliedUser: false };
    const m = await ch.send(payload);
    return this._msg(m);
  }

  async api_deleteMessage(channelId, messageId) {
    const ch = await this.client.channels.fetch(channelId);
    const m = await ch.messages.fetch(messageId);
    if (m.author.id !== this.client.user.id) throw new Error('You can only delete the bot\'s own messages.');
    await m.delete();
    return true;
  }

  // ---------- voice (delegated) ----------
  async api_voiceJoin(guildId, channelId) { return this.voice.join(guildId, channelId); }
  async api_voiceLeave() { return this.voice.leave(); }
  async api_voiceSetDeaf(v) { return this.voice.setDeaf(v); }
  /** Binary mic frames come in through this method (fire-and-forget). */
  api_voiceMic(chunk) { if (this.voice) this.voice.pushMic(chunk); return true; }
}

module.exports = { BotCore };
