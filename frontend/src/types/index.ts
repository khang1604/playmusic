import type { StageColor } from "./schemas";

export * from "./schemas";

export type PlaybackStatus = "idle" | "playing" | "paused" | "loading";

export interface DeckRuntimeState {
  id: number;
  status: PlaybackStatus;
  currentTime: number;
  remainingTime: number;
  durationSeconds: number;
  hasAudio: boolean;
  audioBuffer: AudioBuffer | null;
}

export interface DeckSummary {
  id: number;
  label: string;
  keymap: string;
  color: StageColor;
  status: PlaybackStatus;
  hasAudio: boolean;
  durationSeconds?: number;
  remainingSeconds: number;
  volume: number;
  isMuted: boolean;
  isPinned?: boolean;
}

export interface JSendResponse<T> {
  success: boolean;
  data?: T;
  message?: string;
  error?: {
    code: string;
    message: string;
    details?: unknown;
  };
}
