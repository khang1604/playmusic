import { logger } from "../../utils/logger";
import type {
  DeckRuntimeState,
  DeckSlotConfig,
  DeckSummary,
  PlaybackStatus
} from "../../types";

export type PlayTriggerSource = "local" | "remote";

interface Channel {
  id: number;
  buffer: AudioBuffer | null;
  source: AudioBufferSourceNode | null;
  gainNode: GainNode;
  status: PlaybackStatus;
  startedAt: number;
  pausedAt: number;
  volume: number;
  isMuted: boolean;
  isLooping: boolean;
  cueInSeconds: number;
  listeners: Set<(state: DeckRuntimeState) => void>;
}

export class AudioEngine {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private duckGain: GainNode | null = null;
  private masterVolumeValue: number = 1.0;
  private duckRatio: number = 1.0;
  private analyserLeft: AnalyserNode | null = null;
  private analyserRight: AnalyserNode | null = null;
  private exclusiveMode: boolean = false;
  private channels: Map<number, Channel> = new Map();
  private trackEndedListeners: Set<(slotId: number) => void> = new Set();
  private slotStartedListeners: Set<(slotId: number, source: PlayTriggerSource) => void> = new Set();
  private engineChangeListeners: Set<() => void> = new Set();
  private tickerId: number | null = null;
  private dataL: Uint8Array<ArrayBuffer> | null = null;
  private dataR: Uint8Array<ArrayBuffer> | null = null;

  constructor() {
    // Lazily initialized on first user gesture
  }

  private initContext(): AudioContext {
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.ctx = new AudioCtx({ latencyHint: "interactive" });
      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.setValueAtTime(this.masterVolumeValue, this.ctx.currentTime);

      this.duckGain = this.ctx.createGain();
      this.duckGain.gain.setValueAtTime(this.duckRatio, this.ctx.currentTime);

      // Split post-duck master into Left & Right for Stereo VU Meter
      const splitter = this.ctx.createChannelSplitter(2);
      this.analyserLeft = this.ctx.createAnalyser();
      this.analyserRight = this.ctx.createAnalyser();
      this.analyserLeft.fftSize = 128;
      this.analyserRight.fftSize = 128;
      this.dataL = new Uint8Array(this.analyserLeft.frequencyBinCount);
      this.dataR = new Uint8Array(this.analyserRight.frequencyBinCount);

      this.masterGain.connect(this.duckGain);
      this.duckGain.connect(splitter);
      splitter.connect(this.analyserLeft, 0);
      splitter.connect(this.analyserRight, 1);

      this.duckGain.connect(this.ctx.destination);
      logger.info("Web AudioContext initialized with Stereo Analyser and Duck GainNode successfully");
    }
    if (this.ctx.state === "suspended") {
      void Promise.resolve(this.ctx.resume()).catch(() => {
        // Suspended until user gesture
      });
    }
    return this.ctx;
  }

  public getChannel(slotId: number): Channel {
    const ctx = this.initContext();
    let channel = this.channels.get(slotId);
    if (!channel) {
      const gainNode = ctx.createGain();
      if (this.masterGain) {
        gainNode.connect(this.masterGain);
      }
      channel = {
        id: slotId,
        buffer: null,
        source: null,
        gainNode,
        status: "idle",
        startedAt: 0,
        pausedAt: 0,
        volume: 1.0,
        isMuted: false,
        isLooping: false,
        cueInSeconds: 0,
        listeners: new Set()
      };
      this.channels.set(slotId, channel);
    }
    return channel;
  }

  public async loadAudioFile(slotId: number, file: File): Promise<AudioBuffer> {
    const ctx = this.initContext();
    const channel = this.getChannel(slotId);
    channel.status = "loading";
    this.notify(channel);

    try {
      const arrayBuffer = await file.arrayBuffer();
      const decodedBuffer = await ctx.decodeAudioData(arrayBuffer);
      channel.buffer = decodedBuffer;
      channel.status = "idle";
      channel.pausedAt = channel.cueInSeconds;
      this.notify(channel);
      logger.info(`Loaded audio file for slot ${slotId}`, {
        name: file.name,
        duration: decodedBuffer.duration
      });
      return decodedBuffer;
    } catch (err) {
      channel.status = "idle";
      this.notify(channel);
      logger.error(`Failed to decode audio for slot ${slotId}`, err);
      throw err;
    }
  }

  public async loadAudioBuffer(slotId: number, arrayBuffer: ArrayBuffer, fileName: string): Promise<AudioBuffer> {
    const ctx = this.initContext();
    const channel = this.getChannel(slotId);
    channel.status = "loading";
    this.notify(channel);

    try {
      const decodedBuffer = await ctx.decodeAudioData(arrayBuffer);
      channel.buffer = decodedBuffer;
      channel.status = "idle";
      channel.pausedAt = channel.cueInSeconds;
      this.notify(channel);
      logger.info(`Decoded raw audio buffer for slot ${slotId}`, {
        name: fileName,
        duration: decodedBuffer.duration
      });
      return decodedBuffer;
    } catch (err) {
      channel.status = "idle";
      this.notify(channel);
      logger.error(`Failed to decode raw audio for slot ${slotId}`, err);
      throw err;
    }
  }

  public play(slotId: number, fadeMs = 0, options?: { source?: PlayTriggerSource }) {
    const ctx = this.initContext();
    const channel = this.getChannel(slotId);
    if (!channel.buffer) return;

    if (channel.status === "playing") return;

    const triggerSource: PlayTriggerSource = options?.source ?? "local";

    // Exclusive Mode: Automatically fade out any other actively playing track
    if (this.exclusiveMode) {
      for (const [id, ch] of this.channels.entries()) {
        if (id !== slotId && ch.status === "playing") {
          this.stop(id, fadeMs);
        }
      }
    }

    // Disconnect old source if exists
    if (channel.source) {
      try {
        channel.source.onended = null;
        channel.source.stop();
        channel.source.disconnect();
      } catch {
        // Safe to ignore
      }
    }

    const source = ctx.createBufferSource();
    source.buffer = channel.buffer;
    source.loop = channel.isLooping;
    source.connect(channel.gainNode);

    // If resuming from paused state, use pausedAt. If starting fresh (idle), use cueInSeconds.
    let offset = channel.status === "paused" && channel.pausedAt > 0
      ? channel.pausedAt
      : channel.cueInSeconds;

    if (channel.buffer && offset >= channel.buffer.duration) {
      offset = 0;
    }

    const duration = channel.buffer.duration;

    source.onended = () => {
      if (channel.source === source && channel.status === "playing" && !channel.isLooping) {
        channel.source = null;
        channel.status = "idle";
        channel.pausedAt = channel.cueInSeconds;
        this.notify(channel);
        this.checkStopTicker();
        this.emitTrackEnded(slotId);
      }
    };

    source.start(0, offset);
    channel.source = source;
    channel.startedAt = ctx.currentTime - offset;
    channel.status = "playing";
    this.updateGain(channel);
    this.notify(channel);
    this.startPlaybackTicker();
    this.emitSlotStarted(slotId, triggerSource);
    logger.debug(`Slot ${slotId} playing at offset ${offset}s (Duration: ${duration}s)`);
  }

  public pause(slotId: number, fadeMs = 0) {
    const ctx = this.initContext();
    const channel = this.getChannel(slotId);
    if (channel.status !== "playing" || !channel.source) return;

    const activeSource = channel.source;
    activeSource.onended = null;

    const elapsed = ctx.currentTime - channel.startedAt;
    channel.pausedAt = channel.buffer ? elapsed % channel.buffer.duration : elapsed;

    if (fadeMs > 0) {
      const now = ctx.currentTime;
      channel.gainNode.gain.setValueAtTime(channel.gainNode.gain.value, now);
      channel.gainNode.gain.linearRampToValueAtTime(0.001, now + fadeMs / 1000);
      setTimeout(() => {
        try {
          activeSource.stop();
          activeSource.disconnect();
        } catch { /* ignored */ }
        if (channel.source === activeSource) {
          channel.source = null;
          channel.status = "paused";
          this.notify(channel);
          this.checkStopTicker();
        }
      }, fadeMs);
    } else {
      try {
        activeSource.stop();
        activeSource.disconnect();
      } catch { /* ignored */ }
      channel.source = null;
      channel.status = "paused";
      this.notify(channel);
      this.checkStopTicker();
    }
  }

  public stop(slotId: number, fadeMs = 0) {
    const ctx = this.initContext();
    const channel = this.getChannel(slotId);
    if (!channel.source) {
      channel.status = "idle";
      channel.pausedAt = channel.cueInSeconds;
      this.notify(channel);
      return;
    }

    const activeSource = channel.source;
    activeSource.onended = null;

    if (fadeMs > 0 && channel.status === "playing") {
      const now = ctx.currentTime;
      channel.gainNode.gain.setValueAtTime(channel.gainNode.gain.value, now);
      channel.gainNode.gain.linearRampToValueAtTime(0.001, now + fadeMs / 1000);
      setTimeout(() => {
        try {
          activeSource.stop();
          activeSource.disconnect();
        } catch { /* ignored */ }
        if (channel.source === activeSource) {
          channel.source = null;
          channel.status = "idle";
          channel.pausedAt = channel.cueInSeconds;
          this.updateGain(channel);
          this.notify(channel);
          this.checkStopTicker();
        }
      }, fadeMs);
    } else {
      try {
        activeSource.stop();
        activeSource.disconnect();
      } catch { /* ignored */ }
      channel.source = null;
      channel.status = "idle";
      channel.pausedAt = channel.cueInSeconds;
      this.updateGain(channel);
      this.notify(channel);
      this.checkStopTicker();
    }
  }

  public seek(slotId: number, targetTimeSeconds: number) {
    const ctx = this.initContext();
    const channel = this.getChannel(slotId);
    if (!channel.buffer) return;

    const clampedTime = Math.max(0, Math.min(targetTimeSeconds, channel.buffer.duration));
    channel.pausedAt = clampedTime;

    if (channel.status === "playing") {
      if (channel.source) {
        try {
          channel.source.onended = null;
          channel.source.stop();
          channel.source.disconnect();
        } catch { /* ignored */ }
      }

      const source = ctx.createBufferSource();
      source.buffer = channel.buffer;
      source.loop = channel.isLooping;
      source.connect(channel.gainNode);

      source.onended = () => {
        if (channel.source === source && channel.status === "playing" && !channel.isLooping) {
          channel.source = null;
          channel.status = "idle";
          channel.pausedAt = channel.cueInSeconds;
          this.notify(channel);
          this.checkStopTicker();
          this.emitTrackEnded(slotId);
        }
      };

      source.start(0, clampedTime);
      channel.source = source;
      channel.startedAt = ctx.currentTime - clampedTime;
      channel.status = "playing";
      this.updateGain(channel);
    }

    this.notify(channel);
    logger.debug(`Slot ${slotId} seeked to ${clampedTime.toFixed(2)}s`);
  }

  public togglePlayPause(slotId: number, fadeMs = 0, options?: { source?: PlayTriggerSource }) {
    const channel = this.getChannel(slotId);
    if (channel.status === "playing") {
      this.pause(slotId, fadeMs);
    } else {
      this.play(slotId, fadeMs, options);
    }
  }

  public restart(slotId: number, fadeMs = 0, options?: { source?: PlayTriggerSource }) {
    this.stop(slotId, 0);
    this.play(slotId, fadeMs, options);
  }

  public setExclusiveMode(enabled: boolean) {
    this.exclusiveMode = enabled;
    logger.info(`Exclusive mode set to: ${enabled}`);
  }

  public isExclusiveMode(): boolean {
    return this.exclusiveMode;
  }

  public getMasterLevels(): { left: number; right: number } {
    if (!this.analyserLeft || !this.analyserRight || !this.dataL || !this.dataR) {
      return { left: 0, right: 0 };
    }
    // Fast path: When no audio is playing, instantly return 0 without processing FFT or looping
    if (this.getActivePlayingCount() === 0) {
      return { left: 0, right: 0 };
    }

    this.analyserLeft.getByteFrequencyData(this.dataL);
    this.analyserRight.getByteFrequencyData(this.dataR);

    let sumL = 0;
    let sumR = 0;
    const len = this.dataL.length;
    for (let i = 0; i < len; i++) {
      sumL += this.dataL[i];
      sumR += this.dataR[i];
    }
    const avgL = sumL / (len * 255);
    const avgR = sumR / (len * 255);

    // If right channel is silent (e.g. mono audio file), mirror left channel
    const finalR = avgR > 0.005 ? avgR : avgL;

    return {
      left: Math.min(1, avgL * 2.5),
      right: Math.min(1, finalR * 2.5)
    };
  }

  public removeChannel(slotId: number) {
    const channel = this.channels.get(slotId);
    if (channel) {
      try {
        if (channel.source) {
          channel.source.onended = null;
          channel.source.stop();
          channel.source.disconnect();
        }
        channel.gainNode.disconnect();
      } catch {
        // Safe to ignore
      }
      this.channels.delete(slotId);
      logger.info(`Channel ${slotId} removed from AudioEngine`);
    }
  }

  public resetAllChannels() {
    this.checkStopTicker();
    for (const channel of this.channels.values()) {
      try {
        if (channel.source) {
          channel.source.onended = null;
          channel.source.stop();
          channel.source.disconnect();
          channel.source = null;
        }
      } catch {
        // Safe to ignore
      }
      channel.buffer = null;
      channel.status = "idle";
      channel.startedAt = 0;
      channel.pausedAt = 0;
      channel.cueInSeconds = 0;
      channel.isLooping = false;
      channel.isMuted = false;
      channel.volume = 1.0;
      this.updateGain(channel);
      this.notify(channel);
    }
    logger.info("All audio channels reset and cleared from AudioEngine");
  }

  public toggleMute(slotId: number) {
    const channel = this.getChannel(slotId);
    channel.isMuted = !channel.isMuted;
    this.updateGain(channel);
    this.notify(channel);
    logger.debug(`Slot ${slotId} mute toggled: ${channel.isMuted}`);
  }

  public setVolume(slotId: number, volume: number) {
    const channel = this.getChannel(slotId);
    channel.volume = Math.max(0, Math.min(1, volume));
    this.updateGain(channel);
  }

  public setLoop(slotId: number, isLooping: boolean) {
    const channel = this.getChannel(slotId);
    channel.isLooping = isLooping;
    if (channel.source) {
      channel.source.loop = isLooping;
    }
    this.notify(channel);
  }

  public setCueIn(slotId: number, seconds: number) {
    const channel = this.getChannel(slotId);
    channel.cueInSeconds = Math.max(0, seconds);
    if (channel.status === "idle") {
      channel.pausedAt = channel.cueInSeconds;
    }
    this.notify(channel);
  }

  public setMasterVolume(volume: number) {
    const clamped = Math.max(0, Math.min(1, Number.isFinite(volume) ? volume : 1));
    this.masterVolumeValue = clamped;
    if (this.masterGain && this.ctx) {
      this.masterGain.gain.setValueAtTime(clamped, this.ctx.currentTime);
    }
    this.emitEngineChange();
  }

  public getMasterVolume(): number {
    return this.masterVolumeValue;
  }

  public setDuckRatio(ratio: number, fadeMs = 600) {
    const clamped = Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 1));
    const safeFadeMs = Math.max(0, Number.isFinite(fadeMs) ? fadeMs : 600);
    this.duckRatio = clamped;

    if (!this.ctx && typeof window !== "undefined") {
      const hasAudioCtx = Boolean(
        window.AudioContext ||
          (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
      );
      if (hasAudioCtx) {
        this.initContext();
      }
    }

    if (this.duckGain && this.ctx) {
      const now = this.ctx.currentTime;
      const gainParam = this.duckGain.gain;
      if (typeof gainParam.cancelScheduledValues === "function") {
        gainParam.cancelScheduledValues(now);
      }
      gainParam.setValueAtTime(gainParam.value, now);
      if (safeFadeMs > 0) {
        gainParam.linearRampToValueAtTime(clamped, now + safeFadeMs / 1000);
      } else {
        gainParam.setValueAtTime(clamped, now);
      }
    }

    this.emitEngineChange();
    logger.debug(`Duck ratio set to ${clamped} (fadeMs: ${safeFadeMs})`);
  }

  public getDuckRatio(): number {
    return this.duckRatio;
  }

  public getDeckSummaries(slots: readonly DeckSlotConfig[]): DeckSummary[] {
    return slots.map((slot) => {
      const channel = this.channels.get(slot.id);
      const durationSeconds = channel?.buffer
        ? Math.round(channel.buffer.duration * 100) / 100
        : Math.max(0, Math.round((slot.durationSeconds || 0) * 100) / 100);

      let remainingSeconds = 0;
      if (channel?.buffer) {
        const state = this.getRuntimeState(channel);
        remainingSeconds = Math.round(state.remainingTime * 100) / 100;
      } else if (durationSeconds > 0) {
        remainingSeconds = Math.max(
          0,
          Math.round((durationSeconds - slot.cueInSeconds) * 100) / 100
        );
      }
      return {
        id: slot.id,
        label: slot.label,
        keymap: slot.keymap,
        color: slot.color,
        status: channel ? channel.status : "idle",
        hasAudio: Boolean(channel?.buffer || slot.fileName),
        durationSeconds,
        remainingSeconds,
        volume: slot.volume,
        isMuted: slot.isMuted,
        isPinned: Boolean(slot.isPinnedToMiniDeck)
      };
    });
  }

  public panicMuteAll(fadeMs = 200) {
    logger.warn("PANIC MUTE ALL TRIGGERED");
    for (const [id, channel] of this.channels.entries()) {
      if (channel.status === "playing") {
        this.stop(id, fadeMs);
      }
    }
    this.checkStopTicker();
  }

  private updateGain(channel: Channel) {
    if (!this.ctx) return;
    const targetGain = channel.isMuted ? 0 : channel.volume;
    channel.gainNode.gain.setValueAtTime(targetGain, this.ctx.currentTime);
  }

  public subscribe(slotId: number, callback: (state: DeckRuntimeState) => void) {
    const channel = this.getChannel(slotId);
    channel.listeners.add(callback);
    callback(this.getRuntimeState(channel));
    return () => {
      channel.listeners.delete(callback);
    };
  }

  public subscribeTrackEnded(callback: (slotId: number) => void) {
    this.trackEndedListeners.add(callback);
    return () => {
      this.trackEndedListeners.delete(callback);
    };
  }

  public subscribeSlotStarted(callback: (slotId: number, source: PlayTriggerSource) => void) {
    this.slotStartedListeners.add(callback);
    return () => {
      this.slotStartedListeners.delete(callback);
    };
  }

  public subscribeEngineChange(callback: () => void) {
    this.engineChangeListeners.add(callback);
    return () => {
      this.engineChangeListeners.delete(callback);
    };
  }

  private emitTrackEnded(slotId: number) {
    this.trackEndedListeners.forEach((fn) => fn(slotId));
  }

  private emitSlotStarted(slotId: number, source: PlayTriggerSource) {
    this.slotStartedListeners.forEach((fn) => fn(slotId, source));
  }

  private emitEngineChange() {
    this.engineChangeListeners.forEach((fn) => fn());
  }

  private getRuntimeState(channel: Channel): DeckRuntimeState {
    let currentTime =
      channel.status === "idle" ? channel.cueInSeconds : channel.pausedAt;
    let remainingTime = 0;
    if (channel.buffer) {
      const dur = channel.buffer.duration;
      if (channel.status === "playing" && this.ctx) {
        const raw = this.ctx.currentTime - channel.startedAt;
        currentTime = channel.isLooping ? raw % dur : Math.min(raw, dur);
      }
      remainingTime = Math.max(0, dur - currentTime);
    }
    return {
      id: channel.id,
      status: channel.status,
      currentTime,
      remainingTime,
      audioBuffer: channel.buffer
    };
  }

  private notify(channel: Channel) {
    const state = this.getRuntimeState(channel);
    channel.listeners.forEach((fn) => fn(state));
    this.emitEngineChange();
  }

  public checkStopTicker() {
    if (this.getActivePlayingCount() === 0 && this.tickerId) {
      if (typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(this.tickerId);
      }
      this.tickerId = null;
    }
  }

  private startPlaybackTicker() {
    if (this.tickerId || typeof requestAnimationFrame !== "function") return;
    let lastTick = 0;
    const THROTTLE_MS = 100; // 10 FPS is plenty for audio progress & time counters, cuts 90% CPU/GPU overhead

    const tick = (now: number) => {
      // If nothing is playing, stop immediately!
      if (this.getActivePlayingCount() === 0) {
        if (this.tickerId) {
          cancelAnimationFrame(this.tickerId);
          this.tickerId = null;
        }
        return;
      }

      if (now - lastTick >= THROTTLE_MS) {
        lastTick = now;
        for (const channel of this.channels.values()) {
          if (channel.status === "playing" && channel.listeners.size > 0) {
            const state = this.getRuntimeState(channel);
            channel.listeners.forEach((fn) => fn(state));
          }
        }
        this.emitEngineChange();
      }
      this.tickerId = requestAnimationFrame(tick);
    };
    this.tickerId = requestAnimationFrame(tick);
  }

  public getActivePlayingCount(): number {
    let count = 0;
    for (const channel of this.channels.values()) {
      if (channel.status === "playing") count++;
    }
    return count;
  }

  public getSlotStatus(slotId: number): PlaybackStatus {
    return this.channels.get(slotId)?.status || "idle";
  }
}

export const audioEngine = new AudioEngine();
