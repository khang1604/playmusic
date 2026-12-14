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

export interface RustLoadedTrackInfo {
  slotId: number;
  durationSeconds: number;
  cachedPath: string;
}

export interface RustSlotTick {
  id: number;
  status: PlaybackStatus;
  currentTime: number;
  remainingTime: number;
  durationSeconds: number;
  hasAudio: boolean;
}

export interface RustAudioTickPayload {
  slots: RustSlotTick[];
  levels: MasterLevels;
  activeCount: number;
}

export interface RustTrackEndedPayload {
  slotId: number;
}

export interface TauriAudioTransport {
  invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T>;
  listen<T>(event: string, handler: (payload: T) => void): Promise<() => void>;
}

interface SlotMirror {
  id: number;
  status: PlaybackStatus;
  currentTime: number;
  remainingTime: number;
  durationSeconds: number;
  hasAudio: boolean;
  cueInSeconds: number;
  cueOutSeconds: number;
  volume: number;
  isMuted: boolean;
  isLooping: boolean;
  cachedPath: string | null;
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

async function createDefaultTauriTransport(): Promise<TauriAudioTransport> {
  const [{ invoke }, { listen }] = await Promise.all([
    import("@tauri-apps/api/core"),
    import("@tauri-apps/api/event")
  ]);
  return {
    invoke: <T,>(cmd: string, args?: Record<string, unknown>) => invoke<T>(cmd, args),
    listen: <T,>(event: string, handler: (payload: T) => void) =>
      listen<T>(event, (ev) => handler(ev.payload))
  };
}

/**
 * Desktop Tauri adapter backed by the Rust Native Streaming Audio Engine
 * (`symphonia` + `cpal` + `ringbuf`). Holds zero `AudioBuffer` PCM data in JS RAM.
 */
export class RustAudioBackend implements IAudioBackend {
  private channels: Map<number, SlotMirror> = new Map();
  private trackEndedListeners: Set<(slotId: number) => void> = new Set();
  private slotStartedListeners: Set<(slotId: number, source: PlayTriggerSource) => void> =
    new Set();
  private engineChangeListeners: Set<() => void> = new Set();
  private masterVolumeValue = 1.0;
  private duckRatio = 1.0;
  private exclusiveMode = false;
  private levels: MasterLevels = { left: 0, right: 0 };
  private transportPromise: Promise<TauriAudioTransport>;
  private listenersReady = false;
  private unlistenFns: Array<() => void> = [];

  constructor(customTransport?: TauriAudioTransport) {
    this.transportPromise = customTransport
      ? Promise.resolve(customTransport)
      : createDefaultTauriTransport();
    void this.ensureEventListeners();
  }

  public getBackendMode(): AudioBackendMode {
    return "rust-native";
  }

  private async ensureEventListeners(): Promise<void> {
    if (this.listenersReady) return;
    this.listenersReady = true;

    try {
      const transport = await this.transportPromise;
      const unlistenTick = await transport.listen<RustAudioTickPayload>(
        "playmusic://audio-tick",
        (payload) => this.handleAudioTick(payload)
      );
      const unlistenEnded = await transport.listen<RustTrackEndedPayload>(
        "playmusic://track-ended",
        (payload) => this.handleTrackEnded(payload.slotId)
      );
      this.unlistenFns.push(unlistenTick, unlistenEnded);
    } catch (err) {
      this.listenersReady = false;
      logger.warn("Failed subscribing to Rust audio telemetry events", err);
    }
  }

  public dispose(): void {
    for (const unlisten of this.unlistenFns) {
      try {
        unlisten();
      } catch {
        // Safe to ignore
      }
    }
    this.unlistenFns = [];
    this.listenersReady = false;
  }

  private fireCommand(cmd: string, args?: Record<string, unknown>): void {
    void this.transportPromise
      .then((transport) => transport.invoke(cmd, args))
      .catch((err) => {
        logger.debug(`Rust audio command '${cmd}' failed`, err);
      });
  }

  private getOrCreateMirror(slotId: number): SlotMirror {
    let mirror = this.channels.get(slotId);
    if (!mirror) {
      mirror = {
        id: slotId,
        status: "idle",
        currentTime: 0,
        remainingTime: 0,
        durationSeconds: 0,
        hasAudio: false,
        cueInSeconds: 0,
        cueOutSeconds: 0,
        volume: 1.0,
        isMuted: false,
        isLooping: false,
        cachedPath: null,
        listeners: new Set()
      };
      this.channels.set(slotId, mirror);
    }
    return mirror;
  }

  private toRuntimeState(mirror: SlotMirror): DeckRuntimeState {
    return {
      id: mirror.id,
      status: mirror.status,
      currentTime: mirror.currentTime,
      remainingTime: mirror.remainingTime,
      durationSeconds: mirror.durationSeconds,
      hasAudio: mirror.hasAudio,
      audioBuffer: null
    };
  }

  private notifySlot(mirror: SlotMirror, emitEngine = true): void {
    const state = this.toRuntimeState(mirror);
    mirror.listeners.forEach((fn) => fn(state));
    if (emitEngine) {
      this.emitEngineChange();
    }
  }

  private handleAudioTick(payload: RustAudioTickPayload): void {
    this.levels = {
      left: Number.isFinite(payload.levels?.left) ? payload.levels.left : 0,
      right: Number.isFinite(payload.levels?.right) ? payload.levels.right : 0
    };

    let anySlotChanged = false;
    for (const tick of payload.slots ?? []) {
      const mirror = this.getOrCreateMirror(tick.id);
      if (mirror.status === "loading") continue;

      const changed =
        mirror.status !== tick.status ||
        mirror.hasAudio !== tick.hasAudio ||
        Math.abs(mirror.currentTime - tick.currentTime) > 0.02 ||
        Math.abs(mirror.remainingTime - tick.remainingTime) > 0.02 ||
        Math.abs(mirror.durationSeconds - tick.durationSeconds) > 0.02;

      if (changed) {
        mirror.status = tick.status;
        mirror.currentTime = tick.currentTime;
        mirror.remainingTime = tick.remainingTime;
        mirror.durationSeconds = tick.durationSeconds;
        mirror.hasAudio = tick.hasAudio;
        this.notifySlot(mirror, false);
        anySlotChanged = true;
      }
    }

    if (anySlotChanged) {
      this.emitEngineChange();
    }
  }

  private getMirrorEffectiveEnd(mirror: SlotMirror): number {
    return resolveEffectiveEnd(mirror.durationSeconds, mirror.cueInSeconds, mirror.cueOutSeconds);
  }

  private handleTrackEnded(slotId: number): void {
    const mirror = this.getOrCreateMirror(slotId);
    const effectiveEnd = this.getMirrorEffectiveEnd(mirror);
    mirror.status = "idle";
    mirror.currentTime = mirror.cueInSeconds;
    mirror.remainingTime = Math.max(0, effectiveEnd - mirror.cueInSeconds);
    this.notifySlot(mirror);
    this.trackEndedListeners.forEach((fn) => fn(slotId));
  }

  public async loadAudioPath(
    slotId: number,
    filePath: string,
    fileName: string,
    cueInSeconds?: number,
    cueOutSeconds?: number
  ): Promise<LoadedAudioMetadata> {
    await this.ensureEventListeners();
    const mirror = this.getOrCreateMirror(slotId);
    const effectiveCue = cueInSeconds ?? mirror.cueInSeconds;
    const effectiveCueOut = cueOutSeconds ?? mirror.cueOutSeconds;
    mirror.status = "loading";
    this.notifySlot(mirror);

    try {
      const transport = await this.transportPromise;
      const payload: Record<string, unknown> = {
        slotId,
        filePath,
        cueInSeconds: effectiveCue
      };
      if (effectiveCueOut > 0) {
        payload.cueOutSeconds = effectiveCueOut;
      }
      const info = await transport.invoke<RustLoadedTrackInfo>("audio_load_path", payload);
      this.applyLoadedInfo(mirror, info, effectiveCue, effectiveCueOut);
      logger.info(`Rust engine loaded track for slot #${slotId}`, {
        name: fileName,
        duration: info.durationSeconds
      });
      return {
        durationSeconds: info.durationSeconds,
        cachedPath: info.cachedPath,
        audioBuffer: null
      };
    } catch (err) {
      mirror.status = "idle";
      this.notifySlot(mirror);
      logger.error(`Rust engine failed loading path for slot #${slotId}`, err);
      throw err;
    }
  }

  public async loadAudioFile(slotId: number, file: File): Promise<LoadedAudioMetadata> {
    const nativePath = (file as unknown as { path?: string }).path;
    if (nativePath && nativePath.trim().length > 0) {
      return this.loadAudioPath(slotId, nativePath, file.name);
    }
    const arrayBuffer = await file.arrayBuffer();
    return this.loadAudioBuffer(slotId, arrayBuffer, file.name);
  }

  public async loadAudioBuffer(
    slotId: number,
    arrayBuffer: ArrayBuffer,
    fileName: string
  ): Promise<LoadedAudioMetadata> {
    await this.ensureEventListeners();
    const mirror = this.getOrCreateMirror(slotId);
    mirror.status = "loading";
    this.notifySlot(mirror);

    try {
      const transport = await this.transportPromise;
      const bytes = Array.from(new Uint8Array(arrayBuffer));
      const payload: Record<string, unknown> = {
        slotId,
        fileName,
        bytes,
        cueInSeconds: mirror.cueInSeconds
      };
      if (mirror.cueOutSeconds > 0) {
        payload.cueOutSeconds = mirror.cueOutSeconds;
      }
      const info = await transport.invoke<RustLoadedTrackInfo>("audio_load_bytes", payload);
      this.applyLoadedInfo(mirror, info, mirror.cueInSeconds, mirror.cueOutSeconds);
      return {
        durationSeconds: info.durationSeconds,
        cachedPath: info.cachedPath,
        audioBuffer: null
      };
    } catch (err) {
      mirror.status = "idle";
      this.notifySlot(mirror);
      logger.error(`Rust engine failed loading bytes for slot #${slotId}`, err);
      throw err;
    }
  }

  private applyLoadedInfo(
    mirror: SlotMirror,
    info: RustLoadedTrackInfo,
    cueInSeconds: number,
    cueOutSeconds: number
  ): void {
    mirror.durationSeconds = info.durationSeconds;
    mirror.cachedPath = info.cachedPath;
    mirror.hasAudio = true;
    mirror.status = "idle";
    mirror.cueInSeconds =
      info.durationSeconds > 0 && cueInSeconds >= info.durationSeconds
        ? 0
        : Math.max(0, cueInSeconds);
    mirror.cueOutSeconds =
      cueOutSeconds > mirror.cueInSeconds + 0.01 &&
      (info.durationSeconds <= 0 || cueOutSeconds < info.durationSeconds)
        ? cueOutSeconds
        : 0;
    const effectiveEnd = this.getMirrorEffectiveEnd(mirror);
    mirror.currentTime = mirror.cueInSeconds;
    mirror.remainingTime = Math.max(0, effectiveEnd - mirror.cueInSeconds);
    this.notifySlot(mirror);
  }

  public play(slotId: number, fadeMs = 0, options?: PlayOptions): void {
    const mirror = this.getOrCreateMirror(slotId);
    if (!mirror.hasAudio || mirror.status === "playing") return;

    if (this.exclusiveMode && fadeMs === 0) {
      for (const [id, ch] of this.channels.entries()) {
        if (id !== slotId && ch.status === "playing") {
          const otherEnd = this.getMirrorEffectiveEnd(ch);
          ch.status = "idle";
          ch.currentTime = ch.cueInSeconds;
          ch.remainingTime = Math.max(0, otherEnd - ch.cueInSeconds);
          this.notifySlot(ch, false);
        }
      }
    }

    const effectiveEnd = this.getMirrorEffectiveEnd(mirror);
    const startTime =
      mirror.status === "paused" ? mirror.currentTime : mirror.cueInSeconds;
    mirror.currentTime =
      effectiveEnd > 0 && startTime >= effectiveEnd ? mirror.cueInSeconds : startTime;
    mirror.remainingTime = Math.max(0, effectiveEnd - mirror.currentTime);
    mirror.status = "playing";
    this.notifySlot(mirror);

    this.fireCommand("audio_play", { slotId, fadeMs: Math.max(0, Math.round(fadeMs)) });
    const source: PlayTriggerSource = options?.source ?? "local";
    this.slotStartedListeners.forEach((fn) => fn(slotId, source));
  }

  public pause(slotId: number, fadeMs = 0): void {
    const mirror = this.getOrCreateMirror(slotId);
    if (mirror.status !== "playing") return;

    if (fadeMs === 0) {
      mirror.status = "paused";
      this.notifySlot(mirror);
    }
    this.fireCommand("audio_pause", { slotId, fadeMs: Math.max(0, Math.round(fadeMs)) });
  }

  public stop(slotId: number, fadeMs = 0): void {
    const mirror = this.getOrCreateMirror(slotId);
    if (fadeMs === 0 || mirror.status !== "playing") {
      const effectiveEnd = this.getMirrorEffectiveEnd(mirror);
      mirror.status = "idle";
      mirror.currentTime = mirror.cueInSeconds;
      mirror.remainingTime = Math.max(0, effectiveEnd - mirror.cueInSeconds);
      this.notifySlot(mirror);
    }
    this.fireCommand("audio_stop", { slotId, fadeMs: Math.max(0, Math.round(fadeMs)) });
  }

  public restart(slotId: number, fadeMs = 0, options?: PlayOptions): void {
    const mirror = this.getOrCreateMirror(slotId);
    if (!mirror.hasAudio) return;

    const effectiveEnd = this.getMirrorEffectiveEnd(mirror);
    mirror.status = "playing";
    mirror.currentTime = mirror.cueInSeconds;
    mirror.remainingTime = Math.max(0, effectiveEnd - mirror.cueInSeconds);
    this.notifySlot(mirror);

    this.fireCommand("audio_restart", {
      slotId,
      fadeMs: Math.max(0, Math.round(fadeMs))
    });
    const source: PlayTriggerSource = options?.source ?? "local";
    this.slotStartedListeners.forEach((fn) => fn(slotId, source));
  }

  public seek(slotId: number, targetTimeSeconds: number): void {
    const mirror = this.getOrCreateMirror(slotId);
    if (!mirror.hasAudio) return;

    const effectiveEnd = this.getMirrorEffectiveEnd(mirror);
    const clamped = Math.max(0, Math.min(targetTimeSeconds, effectiveEnd));
    mirror.currentTime = clamped;
    mirror.remainingTime = Math.max(0, effectiveEnd - clamped);
    this.notifySlot(mirror);
    this.fireCommand("audio_seek", { slotId, targetSeconds: clamped });
  }

  public togglePlayPause(slotId: number, fadeMs = 0, options?: PlayOptions): void {
    const mirror = this.getOrCreateMirror(slotId);
    if (mirror.status === "playing") {
      this.pause(slotId, fadeMs);
    } else {
      this.play(slotId, fadeMs, options);
    }
  }

  public setExclusiveMode(enabled: boolean): void {
    this.exclusiveMode = enabled;
    this.fireCommand("audio_set_exclusive_mode", { enabled });
  }

  public isExclusiveMode(): boolean {
    return this.exclusiveMode;
  }

  public getMasterLevels(): MasterLevels {
    if (this.getActivePlayingCount() === 0) {
      return { left: 0, right: 0 };
    }
    return this.levels;
  }

  public removeChannel(slotId: number): void {
    this.fireCommand("audio_remove_channel", { slotId });
    const mirror = this.channels.get(slotId);
    if (mirror) {
      mirror.hasAudio = false;
      mirror.durationSeconds = 0;
      mirror.status = "idle";
      mirror.currentTime = 0;
      mirror.remainingTime = 0;
      mirror.cueInSeconds = 0;
      mirror.cueOutSeconds = 0;
      mirror.isLooping = false;
      mirror.isMuted = false;
      mirror.volume = 1.0;
      mirror.cachedPath = null;
      this.notifySlot(mirror, false);
      if (mirror.listeners.size === 0) {
        this.channels.delete(slotId);
      }
    }
    this.emitEngineChange();
  }

  public resetAllChannels(): void {
    for (const mirror of this.channels.values()) {
      mirror.hasAudio = false;
      mirror.durationSeconds = 0;
      mirror.status = "idle";
      mirror.currentTime = 0;
      mirror.remainingTime = 0;
      mirror.cueInSeconds = 0;
      mirror.cueOutSeconds = 0;
      mirror.isLooping = false;
      mirror.isMuted = false;
      mirror.volume = 1.0;
      mirror.cachedPath = null;
      this.notifySlot(mirror, false);
    }
    this.levels = { left: 0, right: 0 };
    this.duckRatio = 1.0;
    this.fireCommand("audio_reset_all");
    this.emitEngineChange();
  }

  public toggleMute(slotId: number): void {
    const mirror = this.getOrCreateMirror(slotId);
    this.setMute(slotId, !mirror.isMuted);
  }

  public setMute(slotId: number, muted: boolean): void {
    const mirror = this.getOrCreateMirror(slotId);
    mirror.isMuted = muted;
    this.fireCommand("audio_set_mute", { slotId, muted });
    this.notifySlot(mirror);
  }

  public setVolume(slotId: number, volume: number): void {
    const mirror = this.getOrCreateMirror(slotId);
    const clamped = Math.max(0, Math.min(1, Number.isFinite(volume) ? volume : 1));
    mirror.volume = clamped;
    this.fireCommand("audio_set_volume", { slotId, volume: clamped });
  }

  public setLoop(slotId: number, isLooping: boolean): void {
    const mirror = this.getOrCreateMirror(slotId);
    mirror.isLooping = isLooping;
    this.fireCommand("audio_set_loop", { slotId, isLooping });
    this.notifySlot(mirror);
  }

  public setCueIn(slotId: number, seconds: number): void {
    const mirror = this.getOrCreateMirror(slotId);
    const safeSec = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
    mirror.cueInSeconds = safeSec;
    if (mirror.status === "idle") {
      const effectiveEnd = this.getMirrorEffectiveEnd(mirror);
      mirror.currentTime = safeSec;
      mirror.remainingTime = Math.max(0, effectiveEnd - safeSec);
    }
    this.fireCommand("audio_set_cue_in", { slotId, cueInSeconds: safeSec });
    this.notifySlot(mirror);
  }

  public setCueOut(slotId: number, seconds: number): void {
    const mirror = this.getOrCreateMirror(slotId);
    const safeSec = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
    mirror.cueOutSeconds = safeSec;
    const effectiveEnd = this.getMirrorEffectiveEnd(mirror);
    mirror.remainingTime = Math.max(0, effectiveEnd - mirror.currentTime);
    this.fireCommand("audio_set_cue_out", { slotId, cueOutSeconds: safeSec });
    this.notifySlot(mirror);
  }

  public setMasterVolume(volume: number): void {
    const clamped = Math.max(0, Math.min(1, Number.isFinite(volume) ? volume : 1));
    this.masterVolumeValue = clamped;
    this.fireCommand("audio_set_master_volume", { volume: clamped });
    this.emitEngineChange();
  }

  public getMasterVolume(): number {
    return this.masterVolumeValue;
  }

  public setDuckRatio(ratio: number, fadeMs = 600): void {
    const clamped = Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 1));
    const safeFade = Math.max(0, Math.round(Number.isFinite(fadeMs) ? fadeMs : 600));
    this.duckRatio = clamped;
    this.fireCommand("audio_set_duck_ratio", { ratio: clamped, fadeMs: safeFade });
    this.emitEngineChange();
  }

  public getDuckRatio(): number {
    return this.duckRatio;
  }

  public getDeckSummaries(slots: readonly DeckSlotConfig[]): DeckSummary[] {
    return slots.map((slot) => {
      const mirror = this.channels.get(slot.id);
      const durationSeconds =
        mirror && mirror.durationSeconds > 0
          ? Math.round(mirror.durationSeconds * 100) / 100
          : Math.max(0, Math.round((slot.durationSeconds || 0) * 100) / 100);

      let remainingSeconds = 0;
      if (mirror?.hasAudio) {
        remainingSeconds = Math.round(mirror.remainingTime * 100) / 100;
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
        status: mirror ? mirror.status : "idle",
        hasAudio: Boolean(mirror?.hasAudio || slot.fileName),
        durationSeconds,
        remainingSeconds,
        volume: slot.volume,
        isMuted: slot.isMuted,
        isPinned: Boolean(slot.isPinnedToMiniDeck)
      };
    });
  }

  public panicMuteAll(fadeMs = 200): void {
    logger.warn("PANIC MUTE ALL TRIGGERED (Rust Native Audio Engine)");
    if (fadeMs === 0) {
      for (const mirror of this.channels.values()) {
        if (mirror.status === "playing") {
          const effectiveEnd = this.getMirrorEffectiveEnd(mirror);
          mirror.status = "idle";
          mirror.currentTime = mirror.cueInSeconds;
          mirror.remainingTime = Math.max(0, effectiveEnd - mirror.cueInSeconds);
          this.notifySlot(mirror, false);
        }
      }
      this.levels = { left: 0, right: 0 };
      this.emitEngineChange();
    }
    this.fireCommand("audio_panic_mute_all", {
      fadeMs: Math.max(0, Math.round(fadeMs))
    });
  }

  public subscribe(slotId: number, callback: (state: DeckRuntimeState) => void): () => void {
    const mirror = this.getOrCreateMirror(slotId);
    mirror.listeners.add(callback);
    callback(this.toRuntimeState(mirror));
    return () => {
      mirror.listeners.delete(callback);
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

  public subscribeAudioBlocked(callback: (blocked: boolean) => void): () => void {
    // Rust native cpal output directly drives OS audio (WASAPI/ALSA) and is never browser-blocked.
    callback(false);
    return () => undefined;
  }

  public isAudioBlockedByBrowser(): boolean {
    return false;
  }

  public async unlockAudio(): Promise<boolean> {
    return true;
  }

  private emitEngineChange(): void {
    this.engineChangeListeners.forEach((fn) => fn());
  }

  public checkStopTicker(): void {
    // Telemetry lifecycle is managed natively in Rust
  }

  public getActivePlayingCount(): number {
    let count = 0;
    for (const mirror of this.channels.values()) {
      if (mirror.status === "playing") count++;
    }
    return count;
  }

  public getSlotStatus(slotId: number): PlaybackStatus {
    return this.channels.get(slotId)?.status ?? "idle";
  }
}
