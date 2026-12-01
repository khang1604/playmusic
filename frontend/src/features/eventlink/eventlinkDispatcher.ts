import {
  MAX_KEYMAP_LENGTH,
  MAX_PAYLOAD_BYTES,
  MAX_SNAPSHOT_ITEMS,
  MAX_TITLE_LENGTH,
  parseEventLinkFrame,
  type AudioDeckAction,
  type LedStageSnapshotMessage,
  type PlayMusicSnapshotMessage
} from "@event-suite/protocol";
import type { AudioEngine } from "../audio/audioEngine";
import type { DeckSlotConfig } from "../../types";
import { logger } from "../../utils/logger";

export interface EventLinkDispatcherDeps {
  engine: AudioEngine;
  defaultFadeMs: number;
  selfPeerId?: string;
  onRemotePlayTrigger?: (slotId: number) => void;
  onRemoteStopTrigger?: (slotId: number) => void;
  onRemotePanic?: () => void;
}

export type EventLinkDispatchResult =
  | { kind: "invalid"; code: string; message: string }
  | { kind: "ignored" }
  | { kind: "peer_hello"; peerId: string; role: string }
  | {
      kind: "auth_result";
      success: boolean;
      message?: string;
    }
  | { kind: "ledstage_snapshot"; snapshot: LedStageSnapshotMessage }
  | { kind: "deck_command_executed"; action: AudioDeckAction; slotId: number }
  | { kind: "duck_updated"; duckRatio: number; fadeMs: number }
  | { kind: "panic_executed"; fadeMs: number };

export function buildPlayMusicSnapshot(params: {
  eventName: string;
  masterVolume: number;
  slots: readonly DeckSlotConfig[];
  engine: AudioEngine;
}): PlayMusicSnapshotMessage {
  const rawSummaries = params.engine.getDeckSummaries(params.slots);
  const decks = rawSummaries.slice(0, MAX_SNAPSHOT_ITEMS).map((deck) => ({
    ...deck,
    label: deck.label.slice(0, MAX_TITLE_LENGTH),
    keymap: deck.keymap.slice(0, MAX_KEYMAP_LENGTH),
    volume: Math.max(0, Math.min(2, deck.volume)),
    durationSeconds: Math.max(0, deck.durationSeconds ?? 0),
    remainingSeconds: Math.max(0, deck.remainingSeconds)
  }));

  return {
    type: "playmusic.snapshot",
    eventName: (params.eventName || "PlayMusic Show").slice(0, MAX_TITLE_LENGTH),
    masterVolume: Math.max(0, Math.min(2, params.masterVolume)),
    duckRatio: Math.max(0, Math.min(1, params.engine.getDuckRatio())),
    decks
  };
}

function normalizeToFrameInput(
  rawInput: string | Uint8Array | unknown
): string | Uint8Array | null {
  if (typeof rawInput === "string" || rawInput instanceof Uint8Array) {
    return rawInput;
  }
  if (rawInput && typeof rawInput === "object") {
    try {
      return JSON.stringify(rawInput);
    } catch {
      return null;
    }
  }
  return null;
}

export function dispatchIncomingEventLinkMessage(
  rawInput: string | Uint8Array | unknown,
  deps: EventLinkDispatcherDeps
): EventLinkDispatchResult {
  const frameInput = normalizeToFrameInput(rawInput);
  if (frameInput === null) {
    return {
      kind: "invalid",
      code: "INVALID_FRAME_TYPE",
      message: "Unsupported EventLink payload type"
    };
  }

  const parsed = parseEventLinkFrame(frameInput, MAX_PAYLOAD_BYTES);
  if (!parsed.success) {
    logger.warn("Rejected invalid EventLink frame", {
      code: parsed.error.code,
      message: parsed.error.message
    });
    return {
      kind: "invalid",
      code: parsed.error.code,
      message: parsed.error.message
    };
  }

  const msg = parsed.data;

  switch (msg.type) {
    case "hello": {
      if (deps.selfPeerId && msg.peerId === deps.selfPeerId) {
        return { kind: "ignored" };
      }
      return {
        kind: "peer_hello",
        peerId: msg.peerId,
        role: msg.role
      };
    }

    case "auth_result": {
      return {
        kind: "auth_result",
        success: msg.success,
        message: msg.message
      };
    }

    case "ledstage.snapshot": {
      return {
        kind: "ledstage_snapshot",
        snapshot: msg
      };
    }

    case "audio.deck.command": {
      if (msg.action === "restart") {
        deps.onRemotePlayTrigger?.(msg.slotId);
        deps.engine.restart(msg.slotId, msg.fadeMs ?? 0, { source: "remote" });
      } else if (msg.action === "play") {
        const fadeMs = msg.fadeMs ?? deps.defaultFadeMs;
        if (deps.engine.getSlotStatus(msg.slotId) !== "playing") {
          deps.onRemotePlayTrigger?.(msg.slotId);
        }
        deps.engine.play(msg.slotId, fadeMs, { source: "remote" });
      } else if (msg.action === "pause") {
        deps.engine.pause(msg.slotId, msg.fadeMs ?? deps.defaultFadeMs);
      } else if (msg.action === "stop") {
        deps.onRemoteStopTrigger?.(msg.slotId);
        deps.engine.stop(msg.slotId, msg.fadeMs ?? deps.defaultFadeMs);
      } else if (msg.action === "toggle") {
        const fadeMs = msg.fadeMs ?? deps.defaultFadeMs;
        if (deps.engine.getSlotStatus(msg.slotId) !== "playing") {
          deps.onRemotePlayTrigger?.(msg.slotId);
        }
        deps.engine.togglePlayPause(msg.slotId, fadeMs, { source: "remote" });
      }

      return {
        kind: "deck_command_executed",
        action: msg.action,
        slotId: msg.slotId
      };
    }

    case "audio.duck.command": {
      const targetRatio = msg.active ? msg.ratio : 1.0;
      deps.engine.setDuckRatio(targetRatio, msg.fadeMs);
      return {
        kind: "duck_updated",
        duckRatio: deps.engine.getDuckRatio(),
        fadeMs: msg.fadeMs
      };
    }

    case "audio.panic.command": {
      const fadeMs = msg.fadeMs ?? deps.defaultFadeMs;
      deps.onRemotePanic?.();
      deps.engine.panicMuteAll(fadeMs);
      return {
        kind: "panic_executed",
        fadeMs
      };
    }

    default:
      return { kind: "ignored" };
  }
}
