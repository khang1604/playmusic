import { z } from "zod";
import {
  AppRoleSchema,
  DeckSummarySchema,
  LedCueSummarySchema,
  QuickTriggerSummarySchema,
} from "./capabilities.js";
import {
  MAX_CAPABILITIES_COUNT,
  MAX_FADE_MS,
  MAX_IDENTIFIER_LENGTH,
  MAX_PAYLOAD_BYTES,
  MAX_PIN_LENGTH,
  MAX_SNAPSHOT_ITEMS,
  MAX_TITLE_LENGTH,
  MAX_TOKEN_LENGTH,
} from "./constants.js";
import {
  errorResponse,
  getUtf8ByteLength,
  type JSendResponse,
  successResponse,
} from "./envelope.js";

export const HelloMessageSchema = z.object({
  type: z.literal("hello"),
  peerId: z.string().min(1).max(MAX_IDENTIFIER_LENGTH),
  appName: z.string().min(1).max(MAX_IDENTIFIER_LENGTH),
  role: AppRoleSchema,
  version: z.string().min(1).max(64),
  token: z.string().max(MAX_TOKEN_LENGTH).optional(),
  pin: z.string().max(MAX_PIN_LENGTH).optional(),
  capabilities: z.array(z.string().min(1).max(64)).max(MAX_CAPABILITIES_COUNT),
});

export type HelloMessage = z.infer<typeof HelloMessageSchema>;

export const AuthResultMessageSchema = z.object({
  type: z.literal("auth_result"),
  success: z.boolean(),
  peerId: z.string().min(1).max(MAX_IDENTIFIER_LENGTH),
  message: z.string().max(512).optional(),
  retryAfterSeconds: z.number().int().min(0).optional(),
});

export type AuthResultMessage = z.infer<typeof AuthResultMessageSchema>;

export const PlayMusicSnapshotMessageSchema = z.object({
  type: z.literal("playmusic.snapshot"),
  eventName: z.string().max(MAX_TITLE_LENGTH),
  masterVolume: z.number().min(0).max(2),
  duckRatio: z.number().min(0).max(1),
  decks: z.array(DeckSummarySchema).max(MAX_SNAPSHOT_ITEMS),
});

export type PlayMusicSnapshotMessage = z.infer<typeof PlayMusicSnapshotMessageSchema>;

export const LedStageSnapshotMessageSchema = z.object({
  type: z.literal("ledstage.snapshot"),
  showName: z.string().max(MAX_TITLE_LENGTH),
  outputActive: z.boolean(),
  liveCueId: z.string().max(MAX_IDENTIFIER_LENGTH).nullable(),
  nextCueId: z.string().max(MAX_IDENTIFIER_LENGTH).nullable(),
  liveCueTitle: z.string().max(MAX_TITLE_LENGTH).nullable(),
  remainingSeconds: z.number().min(0),
  isBlackout: z.boolean(),
  isLogoActive: z.boolean(),
  overlayVisible: z.boolean(),
  cues: z.array(LedCueSummarySchema).max(MAX_SNAPSHOT_ITEMS),
  triggers: z.array(QuickTriggerSummarySchema).max(MAX_SNAPSHOT_ITEMS),
});

export type LedStageSnapshotMessage = z.infer<typeof LedStageSnapshotMessageSchema>;

export const AudioDeckActionSchema = z.enum(["play", "pause", "stop", "toggle", "restart"]);
export type AudioDeckAction = z.infer<typeof AudioDeckActionSchema>;

export const AudioDeckCommandMessageSchema = z.object({
  type: z.literal("audio.deck.command"),
  action: AudioDeckActionSchema,
  slotId: z.number().int().min(1),
  fadeMs: z.number().int().min(0).max(MAX_FADE_MS).optional(),
});

export type AudioDeckCommandMessage = z.infer<typeof AudioDeckCommandMessageSchema>;

export const AudioDuckCommandMessageSchema = z.object({
  type: z.literal("audio.duck.command"),
  active: z.boolean(),
  ratio: z.number().min(0).max(1),
  fadeMs: z.number().int().min(0).max(MAX_FADE_MS),
});

export type AudioDuckCommandMessage = z.infer<typeof AudioDuckCommandMessageSchema>;

export const AudioPanicCommandMessageSchema = z.object({
  type: z.literal("audio.panic.command"),
  fadeMs: z.number().int().min(0).max(MAX_FADE_MS).optional(),
});

export type AudioPanicCommandMessage = z.infer<typeof AudioPanicCommandMessageSchema>;

export const LedCueActionSchema = z.enum(["go", "jump"]);
export type LedCueAction = z.infer<typeof LedCueActionSchema>;

export const LedCueCommandMessageSchema = z.object({
  type: z.literal("led.cue.command"),
  action: LedCueActionSchema,
  cueId: z.string().min(1).max(MAX_IDENTIFIER_LENGTH).optional(),
});

export type LedCueCommandMessage = z.infer<typeof LedCueCommandMessageSchema>;

export const LedTriggerModeSchema = z.enum(["activate", "deactivate", "toggle"]);
export type LedTriggerMode = z.infer<typeof LedTriggerModeSchema>;

export const LedTriggerCommandMessageSchema = z.object({
  type: z.literal("led.trigger.command"),
  triggerId: z.string().min(1).max(MAX_IDENTIFIER_LENGTH),
  mode: LedTriggerModeSchema,
});

export type LedTriggerCommandMessage = z.infer<typeof LedTriggerCommandMessageSchema>;

export const LedBlackoutCommandMessageSchema = z.object({
  type: z.literal("led.blackout.command"),
  active: z.boolean(),
});

export type LedBlackoutCommandMessage = z.infer<typeof LedBlackoutCommandMessageSchema>;

/**
 * Discriminated union of all EventLink v1 real-time messages.
 */
export const EventLinkMessageSchema = z.discriminatedUnion("type", [
  HelloMessageSchema,
  AuthResultMessageSchema,
  PlayMusicSnapshotMessageSchema,
  LedStageSnapshotMessageSchema,
  AudioDeckCommandMessageSchema,
  AudioDuckCommandMessageSchema,
  AudioPanicCommandMessageSchema,
  LedCueCommandMessageSchema,
  LedTriggerCommandMessageSchema,
  LedBlackoutCommandMessageSchema,
]);

export type EventLinkMessage = z.infer<typeof EventLinkMessageSchema>;
export type EventLinkMessageType = EventLinkMessage["type"];

const sharedTextDecoder = new TextDecoder("utf-8", { fatal: true });

/**
 * Safely validates byte bounds (<= 64 KiB), UTF-8 decoding, JSON syntax, and EventLink schema.
 */
export function parseEventLinkFrame(
  raw: string | Uint8Array,
  maxBytes: number = MAX_PAYLOAD_BYTES,
): JSendResponse<EventLinkMessage> {
  const byteLength = getUtf8ByteLength(raw);
  if (byteLength > maxBytes) {
    return errorResponse(
      "PAYLOAD_TOO_LARGE",
      `Frame size (${byteLength} bytes) exceeds maximum allowed (${maxBytes} bytes)`,
      { byteLength, maxBytes },
    );
  }

  let text: string;
  if (typeof raw === "string") {
    text = raw;
  } else {
    try {
      text = sharedTextDecoder.decode(raw);
    } catch {
      return errorResponse("INVALID_UTF8", "Frame contains invalid UTF-8 bytes");
    }
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(text);
  } catch {
    return errorResponse("INVALID_JSON", "Frame is not valid JSON");
  }

  const result = EventLinkMessageSchema.safeParse(parsedJson);
  if (!result.success) {
    return errorResponse(
      "SCHEMA_VALIDATION_FAILED",
      "EventLink message failed schema validation",
      result.error.flatten(),
    );
  }

  if (result.data.type === "led.cue.command" && result.data.action === "jump" && !result.data.cueId) {
    return errorResponse(
      "SCHEMA_VALIDATION_FAILED",
      "cueId is required when led.cue.command action is 'jump'",
    );
  }

  return successResponse(result.data);
}

/**
 * Validates an outgoing EventLinkMessage and enforces the 64 KiB frame cap on serialized JSON.
 */
export function encodeEventLinkFrame(
  message: EventLinkMessage,
  maxBytes: number = MAX_PAYLOAD_BYTES,
): JSendResponse<string> {
  const validated = EventLinkMessageSchema.safeParse(message);
  if (!validated.success) {
    return errorResponse(
      "SCHEMA_VALIDATION_FAILED",
      "Outgoing EventLink message failed schema validation",
      validated.error.flatten(),
    );
  }

  if (validated.data.type === "led.cue.command" && validated.data.action === "jump" && !validated.data.cueId) {
    return errorResponse(
      "SCHEMA_VALIDATION_FAILED",
      "cueId is required when led.cue.command action is 'jump'",
    );
  }

  const serialized = JSON.stringify(validated.data);
  const byteLength = getUtf8ByteLength(serialized);
  if (byteLength > maxBytes) {
    return errorResponse(
      "PAYLOAD_TOO_LARGE",
      `Serialized frame (${byteLength} bytes) exceeds maximum allowed (${maxBytes} bytes)`,
      { byteLength, maxBytes },
    );
  }

  return successResponse(serialized);
}
