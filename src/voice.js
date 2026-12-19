'use strict';
/**
 * Voice: join a channel, play incoming audio on the host, send mic audio to Discord.
 *
 * Wire format between this module and the UI is raw PCM: signed 16-bit little-endian,
 * 48000 Hz, 2 channels (interleaved). 20 ms = 960 samples/channel = 3840 bytes.
 */
const { Readable } = require('stream');
const {
  joinVoiceChannel, createAudioPlayer, createAudioResource, StreamType,
  EndBehaviorType, VoiceConnectionStatus, entersState, NoSubscriberBehavior,
} = require('@discordjs/voice');
const prism = require('prism-media');

const MIC_IDLE_MS = 400; // end the outgoing stream after this much silence from the UI

class VoiceManager {
  constructor(client, emit) {
    this.client = client;
    this.emit = emit;
    this.conn = null;
    this.player = null;
    this.guildId = null;
    this.channelId = null;
    this.deaf = false;
    this.micStream = null;
    this.micTimer = null;
    this.listening = new Set();
  }

  async join(guildId, channelId) {
    if (this.conn) this.leave();
    const guild = this.client.guilds.cache.get(guildId);
    if (!guild) throw new Error('Server not found.');
    const conn = joinVoiceChannel({
      channelId, guildId, adapterCreator: guild.voiceAdapterCreator,
      selfDeaf: false, selfMute: false, daveEncryption: true,
    });
    try {
      await entersState(conn, VoiceConnectionStatus.Ready, 20_000);
    } catch {
      try { conn.destroy(); } catch { /* ignore */ }
      throw new Error('Could not connect to the voice channel (timed out).');
    }
    this.conn = conn;
    this.guildId = guildId;
    this.channelId = channelId;
    this.player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Play } });
    conn.subscribe(this.player);

    conn.on(VoiceConnectionStatus.Disconnected, async () => {
      try {
        await Promise.race([
          entersState(conn, VoiceConnectionStatus.Signalling, 5_000),
          entersState(conn, VoiceConnectionStatus.Connecting, 5_000),
        ]);
      } catch {
        if (this.conn === conn) this.leave();
      }
    });

    const receiver = conn.receiver;
    receiver.speaking.on('start', (userId) => {
      this.emit('voiceSpeaking', { userId, speaking: true });
      this._listen(receiver, userId);
    });
    receiver.speaking.on('end', (userId) => this.emit('voiceSpeaking', { userId, speaking: false }));

    this.emit('voiceStatus', { connected: true, guildId, channelId });
    return { guildId, channelId };
  }

  _listen(receiver, userId) {
    if (this.deaf || this.listening.has(userId)) return;
    this.listening.add(userId);
    const opus = receiver.subscribe(userId, { end: { behavior: EndBehaviorType.AfterSilence, duration: 300 } });
    const decoder = new prism.opus.Decoder({ rate: 48000, channels: 2, frameSize: 960 });
    opus.pipe(decoder);
    decoder.on('data', (pcm) => { if (!this.deaf) this.emit('voiceAudio', { userId, pcm }); });
    const done = () => { this.listening.delete(userId); try { decoder.destroy(); } catch { /* ignore */ } };
    opus.once('end', done);
    opus.once('close', done);
    opus.once('error', done);
    decoder.once('error', done);
  }

  pushMic(chunk) {
    if (!this.conn || !this.player) return;
    if (!this.micStream) {
      this.micStream = new Readable({ read() {}, highWaterMark: 3840 * 10 });
      const res = createAudioResource(this.micStream, { inputType: StreamType.Raw });
      this.player.play(res);
    }
    this.micStream.push(Buffer.from(chunk));
    clearTimeout(this.micTimer);
    this.micTimer = setTimeout(() => this._endMic(), MIC_IDLE_MS);
  }

  _endMic() {
    clearTimeout(this.micTimer);
    if (this.micStream) { this.micStream.push(null); this.micStream = null; }
  }

  setDeaf(v) {
    this.deaf = !!v;
    if (this.conn) {
      try { this.conn.rejoin({ selfDeaf: this.deaf, selfMute: false, channelId: this.channelId }); } catch { /* ignore */ }
    }
    return this.deaf;
  }

  leave() {
    this._endMic();
    this.listening.clear();
    if (this.player) { try { this.player.stop(true); } catch { /* ignore */ } this.player = null; }
    if (this.conn) { try { this.conn.destroy(); } catch { /* ignore */ } this.conn = null; }
    const was = this.channelId;
    this.guildId = null; this.channelId = null;
    if (was) this.emit('voiceStatus', { connected: false });
    return true;
  }
}

module.exports = { VoiceManager };
