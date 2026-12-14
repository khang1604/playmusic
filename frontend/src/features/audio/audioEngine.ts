import type {
  DeckRuntimeState,
  DeckSlotConfig,
  DeckSummary,
  PlaybackStatus
} from "../../types";
import { RustAudioBackend } from "./rustAudioBackend";
import { WebAudioBackend } from "./webAudioBackend";
import {
  isTauriRuntime,
  type AudioBackendMode,
  type IAudioBackend,
  type LoadedAudioMetadata,
  type MasterLevels,
  type PlayOptions,
  type PlayTriggerSource
} from "./types";

export {
  RustAudioBackend,
  type RustAudioTickPayload,
  type RustLoadedTrackInfo,
  type RustSlotTick,
  type RustTrackEndedPayload,
  type TauriAudioTransport
} from "./rustAudioBackend";
export { WebAudioBackend } from "./webAudioBackend";
export {
  isTauriRuntime,
  type AudioBackendMode,
  type IAudioBackend,
  type LoadedAudioMetadata,
  type MasterLevels,
  type PlayOptions,
  type PlayTriggerSource
} from "./types";

/**
 * Dual-Backend Audio Engine facade:
 * - Desktop Tauri runtime -> Rust Native Streaming Engine (`symphonia` + `cpal` + `ringbuf`)
 * - Standalone Web Browser -> Web Audio API fallback
 */
export class AudioEngine implements IAudioBackend {
  private readonly backend: IAudioBackend;

  constructor(backendOverride?: IAudioBackend) {
    this.backend =
      backendOverride ??
      (isTauriRuntime() ? new RustAudioBackend() : new WebAudioBackend());
  }

  public getBackendMode(): AudioBackendMode {
    return this.backend.getBackendMode();
  }

  public getChannel(slotId: number) {
    if (this.backend instanceof WebAudioBackend) {
      return this.backend.getChannel(slotId);
    }
    return null;
  }

  public loadAudioFile(slotId: number, file: File): Promise<LoadedAudioMetadata> {
    return this.backend.loadAudioFile(slotId, file);
  }

  public loadAudioBuffer(
    slotId: number,
    arrayBuffer: ArrayBuffer,
    fileName: string
  ): Promise<LoadedAudioMetadata> {
    return this.backend.loadAudioBuffer(slotId, arrayBuffer, fileName);
  }

  public loadAudioPath(
    slotId: number,
    filePath: string,
    fileName: string,
    cueInSeconds?: number,
    cueOutSeconds?: number
  ): Promise<LoadedAudioMetadata> {
    return this.backend.loadAudioPath(slotId, filePath, fileName, cueInSeconds, cueOutSeconds);
  }

  public play(slotId: number, fadeMs = 0, options?: PlayOptions): void {
    this.backend.play(slotId, fadeMs, options);
  }

  public pause(slotId: number, fadeMs = 0): void {
    this.backend.pause(slotId, fadeMs);
  }

  public stop(slotId: number, fadeMs = 0): void {
    this.backend.stop(slotId, fadeMs);
  }

  public restart(slotId: number, fadeMs = 0, options?: PlayOptions): void {
    this.backend.restart(slotId, fadeMs, options);
  }

  public seek(slotId: number, targetTimeSeconds: number): void {
    this.backend.seek(slotId, targetTimeSeconds);
  }

  public togglePlayPause(slotId: number, fadeMs = 0, options?: PlayOptions): void {
    this.backend.togglePlayPause(slotId, fadeMs, options);
  }

  public setExclusiveMode(enabled: boolean): void {
    this.backend.setExclusiveMode(enabled);
  }

  public isExclusiveMode(): boolean {
    return this.backend.isExclusiveMode();
  }

  public getMasterLevels(): MasterLevels {
    return this.backend.getMasterLevels();
  }

  public removeChannel(slotId: number): void {
    this.backend.removeChannel(slotId);
  }

  public resetAllChannels(): void {
    this.backend.resetAllChannels();
  }

  public toggleMute(slotId: number): void {
    this.backend.toggleMute(slotId);
  }

  public setMute(slotId: number, muted: boolean): void {
    this.backend.setMute(slotId, muted);
  }

  public setVolume(slotId: number, volume: number): void {
    this.backend.setVolume(slotId, volume);
  }

  public setLoop(slotId: number, isLooping: boolean): void {
    this.backend.setLoop(slotId, isLooping);
  }

  public setCueIn(slotId: number, seconds: number): void {
    this.backend.setCueIn(slotId, seconds);
  }

  public setCueOut(slotId: number, seconds: number): void {
    this.backend.setCueOut(slotId, seconds);
  }

  public setMasterVolume(volume: number): void {
    this.backend.setMasterVolume(volume);
  }

  public getMasterVolume(): number {
    return this.backend.getMasterVolume();
  }

  public setDuckRatio(ratio: number, fadeMs = 600): void {
    this.backend.setDuckRatio(ratio, fadeMs);
  }

  public getDuckRatio(): number {
    return this.backend.getDuckRatio();
  }

  public getDeckSummaries(slots: readonly DeckSlotConfig[]): DeckSummary[] {
    return this.backend.getDeckSummaries(slots);
  }

  public panicMuteAll(fadeMs = 200): void {
    this.backend.panicMuteAll(fadeMs);
  }

  public subscribe(slotId: number, callback: (state: DeckRuntimeState) => void): () => void {
    return this.backend.subscribe(slotId, callback);
  }

  public subscribeTrackEnded(callback: (slotId: number) => void): () => void {
    return this.backend.subscribeTrackEnded(callback);
  }

  public subscribeSlotStarted(
    callback: (slotId: number, source: PlayTriggerSource) => void
  ): () => void {
    return this.backend.subscribeSlotStarted(callback);
  }

  public subscribeEngineChange(callback: () => void): () => void {
    return this.backend.subscribeEngineChange(callback);
  }

  public subscribeAudioBlocked(callback: (blocked: boolean) => void): () => void {
    return this.backend.subscribeAudioBlocked(callback);
  }

  public isAudioBlockedByBrowser(): boolean {
    return this.backend.isAudioBlockedByBrowser();
  }

  public unlockAudio(): Promise<boolean> {
    return this.backend.unlockAudio();
  }

  public checkStopTicker(): void {
    this.backend.checkStopTicker();
  }

  public getActivePlayingCount(): number {
    return this.backend.getActivePlayingCount();
  }

  public getSlotStatus(slotId: number): PlaybackStatus {
    return this.backend.getSlotStatus(slotId);
  }
}

export const audioEngine = new AudioEngine();
