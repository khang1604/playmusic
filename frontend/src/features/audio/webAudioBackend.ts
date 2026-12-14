import { logger } from "../../utils/logger";
import { resolveSlotDisplayLabel } from "../../utils/slotLabel";
import type {
  DeckRuntimeState,
  DeckSlotConfig,
  DeckSummary,
  PlaybackStatus
} from "../../types";
import type {
  AudioBackendMode,
  IAudioBackend,
  LoadedAudioMetadata,
  MasterLevels,
  PlayOptions,
  PlayTriggerSource
} from "./types";

interface WebChannel {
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
  cueOutSeconds: number;
  listeners: Set<(state: DeckRuntimeState) => void>;
}

function resolveEffectiveEnd(durationSeconds: number, cueInSeconds: number, cueOutSeconds: number): number {
  const safeDur = Number.isFinite(durationSeconds) && durationSeconds > 0 ? durationSeconds : 0;
  const safeIn = Number.isFinite(cueInSeconds) && cueInSeconds > 0 ? cueInSeconds : 0;
  const safeOut = Number.isFinite(cueOutSeconds) && cueOutSeconds > 0 ? cueOutSeconds : 0;
  if (safeOut > safeIn + 0.01 && (safeDur <= 0 || safeOut < safeDur)) {
    return safeOut;
  }
  return safeDur;
}

const TICKER_THROTTLE_MS = 100;

export class WebAudioBackend implements IAudioBackend {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private duckGain: GainNode | null = null;
  private masterVolumeValue = 1.0;
  private duckRatio = 1.0;
  private analyserLeft: AnalyserNode | null = null;
  private analyserRight: AnalyserNode | null = null;
  private exclusiveMode = false;
  private channels: Map<number, WebChannel> = new Map();
  private trackEndedListeners: Set<(slotId: number) => void> = new Set();
  private slotStartedListeners: Set<(slotId: number, source: PlayTriggerSource) => void> =
    new Set();
  private engineChangeListeners: Set<() => void> = new Set();
  private audioBlockedListeners: Set<(blocked: boolean) => void> = new Set();
  private audioBlockedByBrowser = false;
  private pendingPlay: { slotId: number; fadeMs: number; options?: PlayOptions } | null = null;
  private unlockListenersBound = false;
  private tickerId: number | null = null;
  private dataL: Uint8Array<ArrayBuffer> | null = null;
  private dataR: Uint8Array<ArrayBuffer> | null = null;

  constructor() {
    this.bindAutoUnlockListeners();
  }

  public getBackendMode(): AudioBackendMode {
    return "web-audio";
  }

  private bindAutoUnlockListeners(): void {
    if (
      this.unlockListenersBound ||
      typeof window === "undefined" ||
      typeof window.addEventListener !== "function"
    ) {
      return;
    }
    this.unlockListenersBound = true;
    const onFirstGesture = () => {
      void this.unlockAudio().then((unlocked) => {
        if (unlocked && typeof window.removeEventListener === "function") {
          window.removeEventListener("pointerdown", onFirstGesture, true);
          window.removeEventListener("keydown", onFirstGesture, true);
        }
      });
    };
    window.addEventListener("pointerdown", onFirstGesture, { capture: true, passive: true });
    window.addEventListener("keydown", onFirstGesture, { capture: true, passive: true });
  }

  private setAudioBlocked(blocked: boolean): void {
    if (this.audioBlockedByBrowser === blocked) return;
    this.audioBlockedByBrowser = blocked;
    this.audioBlockedListeners.forEach((fn) => fn(blocked));
    this.emitEngineChange();
  }

  private flushPendingPlayIfUnlocked(): void {
    if (!this.ctx || this.ctx.state !== "running") return;
    this.setAudioBlocked(false);
    const pending = this.pendingPlay;
    if (!pending) return;
    this.pendingPlay = null;
    this.play(pending.slotId, pending.fadeMs, pending.options);
  }

  public isAudioBlockedByBrowser(): boolean {
    return this.audioBlockedByBrowser;
  }

  public subscribeAudioBlocked(callback: (blocked: boolean) => void): () => void {
    this.audioBlockedListeners.add(callback);
    callback(this.audioBlockedByBrowser);
    return () => {
      this.audioBlockedListeners.delete(callback);
    };
  }

  public async unlockAudio(): Promise<boolean> {
    if (typeof window === "undefined") return false;
    const hasAudioCtx = Boolean(
      window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    );
    if (!hasAudioCtx) return false;

    const ctx = this.initContext();
    if (ctx.state === "suspended") {
      try {
        await Promise.resolve(ctx.resume());
      } catch {
        // Still blocked until direct gesture
      }
    }
    const unlocked = (ctx.state as string) === "running";
    if (unlocked) {
      this.flushPendingPlayIfUnlocked();
    }
    return unlocked;
  }

  private initContext(): AudioContext {
    if (!this.ctx) {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.ctx = new AudioCtx({ latencyHint: "interactive" });
      this.ctx.onstatechange = () => {
        if (this.ctx && this.ctx.state === "running") {
          this.flushPendingPlayIfUnlocked();
        }
      };
      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.setValueAtTime(this.masterVolumeValue, this.ctx.currentTime);

      this.duckGain = this.ctx.createGain();
      this.duckGain.gain.setValueAtTime(this.duckRatio, this.ctx.currentTime);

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
      logger.info("Web AudioContext fallback initialized");
    }
    if (this.ctx.state === "suspended") {
      void Promise.resolve(this.ctx.resume())
        .then(() => {
          this.flushPendingPlayIfUnlocked();
        })
        .catch(() => {
          // Suspended until user gesture
        });
    }
    return this.ctx;
  }

  public getChannel(slotId: number): WebChannel {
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
        cueOutSeconds: 0,
        listeners: new Set()
      };
      this.channels.set(slotId, channel);
    }
    return channel;
  }

  public async loadAudioFile(slotId: number, file: File): Promise<LoadedAudioMetadata> {
    const arrayBuffer = await file.arrayBuffer();
    return this.loadAudioBuffer(slotId, arrayBuffer, file.name);
  }

  public async loadAudioBuffer(
    slotId: number,
    arrayBuffer: ArrayBuffer,
    fileName: string
  ): Promise<LoadedAudioMetadata> {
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
      logger.info(`Decoded Web Audio buffer for slot ${slotId}`, {
        name: fileName,
        duration: decodedBuffer.duration
      });
      return {
        durationSeconds: decodedBuffer.duration,
        audioBuffer: decodedBuffer
      };
    } catch (err) {
      channel.status = "idle";
      this.notify(channel);
      logger.error(`Failed to decode Web Audio for slot ${slotId}`, err);
      throw err;
    }
  }

  public async loadAudioPath(
    _slotId: number,
    _filePath: string,
    _fileName: string
  ): Promise<LoadedAudioMetadata> {
    throw new Error("loadAudioPath is only available in Tauri desktop Rust audio mode");
  }

  private detachSource(channel: WebChannel): void {
    if (!channel.source) return;
    try {
      channel.source.onended = null;
      channel.source.stop();
      channel.source.disconnect();
    } catch {
      // Safe to ignore
    }
    channel.source = null;
  }

  private getEffectiveEnd(channel: WebChannel): number {
    const dur = channel.buffer ? channel.buffer.duration : 0;
    return resolveEffectiveEnd(dur, channel.cueInSeconds, channel.cueOutSeconds);
  }

  private startBufferSource(channel: WebChannel, startOffset: number): void {
    if (!this.ctx || !channel.buffer) return;
    const source = this.ctx.createBufferSource();
    source.buffer = channel.buffer;
    source.loop = channel.isLooping;
    source.connect(channel.gainNode);

    const dur = channel.buffer.duration;
    const effectiveEnd = this.getEffectiveEnd(channel);
    if (channel.isLooping) {
      source.loopStart = channel.cueInSeconds;
      source.loopEnd = effectiveEnd > channel.cueInSeconds + 0.01 ? effectiveEnd : dur;
    }

    source.onended = () => {
      if (channel.source === source && channel.status === "playing" && !channel.isLooping) {
        channel.source = null;
        channel.status = "idle";
        channel.pausedAt = channel.cueInSeconds;
        this.notify(channel);
        this.checkStopTicker();
        this.emitTrackEnded(channel.id);
      }
    };

    if (!channel.isLooping && effectiveEnd > 0 && effectiveEnd < dur - 0.001) {
      const remainingPlayDuration = Math.max(0.001, effectiveEnd - startOffset);
      source.start(0, startOffset, remainingPlayDuration);
    } else {
      source.start(0, startOffset);
    }

    channel.source = source;
    channel.startedAt = this.ctx.currentTime - startOffset;
  }

  public play(slotId: number, fadeMs = 0, options?: PlayOptions): void {
    const ctx = this.initContext();
    const channel = this.getChannel(slotId);
    if (!channel.buffer || channel.status === "playing") return;

    // Guard against silent fake timeline playback when Chromium holds AudioContext suspended
    if (ctx.state === "suspended") {
      this.pendingPlay = { slotId, fadeMs, options };
      this.setAudioBlocked(true);
      void Promise.resolve(ctx.resume())
        .then(() => {
          this.flushPendingPlayIfUnlocked();
        })
        .catch(() => {
          this.setAudioBlocked(true);
        });
      logger.warn(`Browser suspended AudioContext for slot #${slotId}; awaiting user gesture`);
      return;
    }

    this.setAudioBlocked(false);
    const triggerSource: PlayTriggerSource = options?.source ?? "local";
    if (this.exclusiveMode) {
      for (const [id, ch] of this.channels.entries()) {
        if (id !== slotId && ch.status === "playing") {
          this.stop(id, fadeMs);
        }
      }
    }

    this.detachSource(channel);

    const effectiveEnd = this.getEffectiveEnd(channel);
    let offset =
      channel.status === "paused" && channel.pausedAt > 0
        ? channel.pausedAt
        : channel.cueInSeconds;
    if (effectiveEnd > 0 && offset >= effectiveEnd) {
      offset = channel.cueInSeconds < effectiveEnd ? channel.cueInSeconds : 0;
    }

    this.startBufferSource(channel, offset);
    channel.status = "playing";
    this.updateGain(channel);
    this.notify(channel);
    this.startPlaybackTicker();
    this.emitSlotStarted(slotId, triggerSource);
  }

  public pause(slotId: number, fadeMs = 0): void {
    const ctx = this.initContext();
    const channel = this.getChannel(slotId);
    if (channel.status !== "playing" || !channel.source) return;

    const activeSource = channel.source;
    activeSource.onended = null;
    channel.pausedAt = this.getRuntimeState(channel).currentTime;

    const finalize = () => {
      try {
        activeSource.stop();
        activeSource.disconnect();
      } catch {
        // Safe to ignore
      }
      if (channel.source === activeSource) {
        channel.source = null;
        channel.status = "paused";
        this.notify(channel);
        this.checkStopTicker();
      }
    };

    if (fadeMs > 0) {
      const now = ctx.currentTime;
      channel.gainNode.gain.setValueAtTime(channel.gainNode.gain.value, now);
      channel.gainNode.gain.linearRampToValueAtTime(0.001, now + fadeMs / 1000);
      setTimeout(finalize, fadeMs);
    } else {
      finalize();
    }
  }

  public stop(slotId: number, fadeMs = 0): void {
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

    const finalize = () => {
      try {
        activeSource.stop();
        activeSource.disconnect();
      } catch {
        // Safe to ignore
      }
      if (channel.source === activeSource) {
        channel.source = null;
        channel.status = "idle";
        channel.pausedAt = channel.cueInSeconds;
        this.updateGain(channel);
        this.notify(channel);
        this.checkStopTicker();
      }
    };

    if (fadeMs > 0 && channel.status === "playing") {
      const now = ctx.currentTime;
      channel.gainNode.gain.setValueAtTime(channel.gainNode.gain.value, now);
      channel.gainNode.gain.linearRampToValueAtTime(0.001, now + fadeMs / 1000);
      setTimeout(finalize, fadeMs);
    } else {
      finalize();
    }
  }

  public seek(slotId: number, targetTimeSeconds: number): void {
    this.initContext();
    const channel = this.getChannel(slotId);
    if (!channel.buffer) return;

    const effectiveEnd = this.getEffectiveEnd(channel);
    const clampedTime = Math.max(0, Math.min(targetTimeSeconds, effectiveEnd));
    channel.pausedAt = clampedTime;

    if (channel.status === "playing") {
      this.detachSource(channel);
      this.startBufferSource(channel, clampedTime);
      channel.status = "playing";
      this.updateGain(channel);
    }

    this.notify(channel);
  }

  public togglePlayPause(slotId: number, fadeMs = 0, options?: PlayOptions): void {
    const channel = this.getChannel(slotId);
    if (channel.status === "playing") {
      this.pause(slotId, fadeMs);
    } else {
      this.play(slotId, fadeMs, options);
    }
  }

  public restart(slotId: number, fadeMs = 0, options?: PlayOptions): void {
    this.stop(slotId, 0);
    this.play(slotId, fadeMs, options);
  }

  public setExclusiveMode(enabled: boolean): void {
    this.exclusiveMode = enabled;
  }

  public isExclusiveMode(): boolean {
    return this.exclusiveMode;
  }

  public getMasterLevels(): MasterLevels {
    if (!this.analyserLeft || !this.analyserRight || !this.dataL || !this.dataR) {
      return { left: 0, right: 0 };
    }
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
    const finalR = avgR > 0.005 ? avgR : avgL;
    return {
      left: Math.min(1, avgL * 2.5),
      right: Math.min(1, finalR * 2.5)
    };
  }

  public removeChannel(slotId: number): void {
    const channel = this.channels.get(slotId);
    if (!channel) return;
    this.detachSource(channel);
    channel.buffer = null;
    channel.status = "idle";
    channel.startedAt = 0;
    channel.pausedAt = 0;
    channel.cueInSeconds = 0;
    channel.cueOutSeconds = 0;
    channel.isLooping = false;
    channel.isMuted = false;
    channel.volume = 1.0;
    this.updateGain(channel);
    this.checkStopTicker();
    this.notify(channel);

    // Keep channel entry alive while DeckCard still subscribes so reloading into the same slot keeps receiving updates.
    if (channel.listeners.size === 0) {
      try {
        channel.gainNode.disconnect();
      } catch {
        // Safe to ignore
      }
      this.channels.delete(slotId);
    }
  }

  public resetAllChannels(): void {
    this.checkStopTicker();
    for (const channel of this.channels.values()) {
      this.detachSource(channel);
      channel.buffer = null;
      channel.status = "idle";
      channel.startedAt = 0;
      channel.pausedAt = 0;
      channel.cueInSeconds = 0;
      channel.cueOutSeconds = 0;
      channel.isLooping = false;
      channel.isMuted = false;
      channel.volume = 1.0;
      this.updateGain(channel);
      this.notify(channel);
    }
  }

  public toggleMute(slotId: number): void {
    const channel = this.getChannel(slotId);
    channel.isMuted = !channel.isMuted;
    this.updateGain(channel);
    this.notify(channel);
  }

  public setMute(slotId: number, muted: boolean): void {
    const channel = this.getChannel(slotId);
    channel.isMuted = muted;
    this.updateGain(channel);
    this.notify(channel);
  }

  public setVolume(slotId: number, volume: number): void {
    const channel = this.getChannel(slotId);
    channel.volume = Math.max(0, Math.min(1, volume));
    this.updateGain(channel);
  }

  public setLoop(slotId: number, isLooping: boolean): void {
    const channel = this.getChannel(slotId);
    channel.isLooping = isLooping;
    if (channel.source) {
      channel.source.loop = isLooping;
      if (isLooping && channel.buffer) {
        const effectiveEnd = this.getEffectiveEnd(channel);
        channel.source.loopStart = channel.cueInSeconds;
        channel.source.loopEnd =
          effectiveEnd > channel.cueInSeconds + 0.01 ? effectiveEnd : channel.buffer.duration;
      }
    }
    this.notify(channel);
  }

  public setCueIn(slotId: number, seconds: number): void {
    const channel = this.getChannel(slotId);
    channel.cueInSeconds = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
    if (channel.status === "idle") {
      channel.pausedAt = channel.cueInSeconds;
    }
    if (channel.source && channel.isLooping && channel.buffer) {
      const effectiveEnd = this.getEffectiveEnd(channel);
      channel.source.loopStart = channel.cueInSeconds;
      channel.source.loopEnd =
        effectiveEnd > channel.cueInSeconds + 0.01 ? effectiveEnd : channel.buffer.duration;
    }
    this.notify(channel);
  }

  public setCueOut(slotId: number, seconds: number): void {
    const channel = this.getChannel(slotId);
    channel.cueOutSeconds = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
    if (channel.status === "playing" && channel.buffer) {
      const effectiveEnd = this.getEffectiveEnd(channel);
      const currentPos = this.getRuntimeState(channel).currentTime;
      this.detachSource(channel);
      if (!channel.isLooping && effectiveEnd > 0 && currentPos >= effectiveEnd) {
        channel.status = "idle";
        channel.pausedAt = channel.cueInSeconds;
        this.notify(channel);
        this.checkStopTicker();
        this.emitTrackEnded(slotId);
        return;
      }
      this.startBufferSource(channel, Math.min(currentPos, effectiveEnd));
    }
    this.notify(channel);
  }

  public setMasterVolume(volume: number): void {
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

  public setDuckRatio(ratio: number, fadeMs = 600): void {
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
        const effectiveEnd = resolveEffectiveEnd(
          durationSeconds,
          slot.cueInSeconds,
          slot.cueOutSeconds ?? 0
        );
        remainingSeconds = Math.max(
          0,
          Math.round((effectiveEnd - slot.cueInSeconds) * 100) / 100
        );
      }

      return {
        id: slot.id,
        label: resolveSlotDisplayLabel(slot),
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

  public panicMuteAll(fadeMs = 200): void {
    logger.warn("PANIC MUTE ALL TRIGGERED");
    for (const [id, channel] of this.channels.entries()) {
      if (channel.status === "playing") {
        this.stop(id, fadeMs);
      }
    }
    this.checkStopTicker();
  }

  private updateGain(channel: WebChannel): void {
    if (!this.ctx) return;
    const targetGain = channel.isMuted ? 0 : channel.volume;
    channel.gainNode.gain.setValueAtTime(targetGain, this.ctx.currentTime);
  }

  public subscribe(slotId: number, callback: (state: DeckRuntimeState) => void): () => void {
    const channel = this.getChannel(slotId);
    channel.listeners.add(callback);
    callback(this.getRuntimeState(channel));
    return () => {
      channel.listeners.delete(callback);
    };
  }

  public subscribeTrackEnded(callback: (slotId: number) => void): () => void {
    this.trackEndedListeners.add(callback);
    return () => {
      this.trackEndedListeners.delete(callback);
    };
  }

  public subscribeSlotStarted(
    callback: (slotId: number, source: PlayTriggerSource) => void
  ): () => void {
    this.slotStartedListeners.add(callback);
    return () => {
      this.slotStartedListeners.delete(callback);
    };
  }

  public subscribeEngineChange(callback: () => void): () => void {
    this.engineChangeListeners.add(callback);
    return () => {
      this.engineChangeListeners.delete(callback);
    };
  }

  private emitTrackEnded(slotId: number): void {
    this.trackEndedListeners.forEach((fn) => fn(slotId));
  }

  private emitSlotStarted(slotId: number, source: PlayTriggerSource): void {
    this.slotStartedListeners.forEach((fn) => fn(slotId, source));
  }

  private emitEngineChange(): void {
    this.engineChangeListeners.forEach((fn) => fn());
  }

  private getRuntimeState(channel: WebChannel): DeckRuntimeState {
    let currentTime =
      channel.status === "idle" ? channel.cueInSeconds : channel.pausedAt;
    let remainingTime = 0;
    const durationSeconds = channel.buffer ? channel.buffer.duration : 0;
    const effectiveEnd = this.getEffectiveEnd(channel);

    if (channel.buffer) {
      if (channel.status === "playing" && this.ctx) {
        const raw = this.ctx.currentTime - channel.startedAt;
        if (channel.isLooping) {
          const span = effectiveEnd - channel.cueInSeconds;
          currentTime =
            span > 0.01 && raw >= channel.cueInSeconds
              ? channel.cueInSeconds + ((raw - channel.cueInSeconds) % span)
              : raw % (effectiveEnd || durationSeconds);
        } else {
          currentTime = Math.min(raw, effectiveEnd);
        }
      }
      remainingTime = Math.max(0, effectiveEnd - currentTime);
    }

    return {
      id: channel.id,
      status: channel.status,
      currentTime,
      remainingTime,
      durationSeconds,
      hasAudio: Boolean(channel.buffer),
      audioBuffer: channel.buffer
    };
  }

  private notify(channel: WebChannel): void {
    const state = this.getRuntimeState(channel);
    channel.listeners.forEach((fn) => fn(state));
    this.emitEngineChange();
  }

  public checkStopTicker(): void {
    if (this.getActivePlayingCount() === 0 && this.tickerId) {
      if (typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(this.tickerId);
      }
      this.tickerId = null;
    }
  }

  private startPlaybackTicker(): void {
    if (this.tickerId || typeof requestAnimationFrame !== "function") return;
    let lastTick = 0;

    const tick = (now: number) => {
      if (this.getActivePlayingCount() === 0) {
        if (this.tickerId) {
          cancelAnimationFrame(this.tickerId);
          this.tickerId = null;
        }
        return;
      }

      if (now - lastTick >= TICKER_THROTTLE_MS) {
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
