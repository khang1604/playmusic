import type {
  DeckRuntimeState,
  DeckSlotConfig,
  DeckSummary,
  PlaybackStatus
} from "../../types";

export type PlayTriggerSource = "local" | "remote";
export type AudioBackendMode = "rust-native" | "web-audio";

export interface LoadedAudioMetadata {
  durationSeconds: number;
  cachedPath?: string | null;
  audioBuffer?: AudioBuffer | null;
}

export interface MasterLevels {
  left: number;
  right: number;
}

export interface PlayOptions {
  source?: PlayTriggerSource;
}

export function isTauriRuntime(): boolean {
  return (
    typeof window !== "undefined" &&
    Boolean(
      (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__
    )
  );
}

export interface IAudioBackend {
  getBackendMode(): AudioBackendMode;
  loadAudioFile(slotId: number, file: File): Promise<LoadedAudioMetadata>;
  loadAudioBuffer(
    slotId: number,
    arrayBuffer: ArrayBuffer,
    fileName: string
  ): Promise<LoadedAudioMetadata>;
  loadAudioPath(
    slotId: number,
    filePath: string,
    fileName: string,
    cueInSeconds?: number,
    cueOutSeconds?: number
  ): Promise<LoadedAudioMetadata>;
  play(slotId: number, fadeMs?: number, options?: PlayOptions): void;
  pause(slotId: number, fadeMs?: number): void;
  stop(slotId: number, fadeMs?: number): void;
  restart(slotId: number, fadeMs?: number, options?: PlayOptions): void;
  seek(slotId: number, targetTimeSeconds: number): void;
  togglePlayPause(slotId: number, fadeMs?: number, options?: PlayOptions): void;
  setExclusiveMode(enabled: boolean): void;
  isExclusiveMode(): boolean;
  getMasterLevels(): MasterLevels;
  removeChannel(slotId: number): void;
  resetAllChannels(): void;
  toggleMute(slotId: number): void;
  setMute(slotId: number, muted: boolean): void;
  setVolume(slotId: number, volume: number): void;
  setLoop(slotId: number, isLooping: boolean): void;
  setCueIn(slotId: number, seconds: number): void;
  setCueOut(slotId: number, seconds: number): void;
  setMasterVolume(volume: number): void;
  getMasterVolume(): number;
  setDuckRatio(ratio: number, fadeMs?: number): void;
  getDuckRatio(): number;
  getDeckSummaries(slots: readonly DeckSlotConfig[]): DeckSummary[];
  panicMuteAll(fadeMs?: number): void;
  subscribe(slotId: number, callback: (state: DeckRuntimeState) => void): () => void;
  subscribeTrackEnded(callback: (slotId: number) => void): () => void;
  subscribeSlotStarted(
    callback: (slotId: number, source: PlayTriggerSource) => void
  ): () => void;
  subscribeEngineChange(callback: () => void): () => void;
  subscribeAudioBlocked(callback: (blocked: boolean) => void): () => void;
  isAudioBlockedByBrowser(): boolean;
  unlockAudio(): Promise<boolean>;
  checkStopTicker(): void;
  getActivePlayingCount(): number;
  getSlotStatus(slotId: number): PlaybackStatus;
}
