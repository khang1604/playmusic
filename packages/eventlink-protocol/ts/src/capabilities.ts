import { z } from "zod";
import {
  MAX_CAPABILITIES_COUNT,
  MAX_IDENTIFIER_LENGTH,
  MAX_KEYMAP_LENGTH,
  MAX_TITLE_LENGTH,
} from "./constants.js";

/**
 * 8 Stage Colors aligned 1:1 with PlayMusic Studio & LEDStage Studio.
 */
export const StageColorSchema = z.enum([
  "slate",
  "blue",
  "emerald",
  "amber",
  "rose",
  "purple",
  "cyan",
  "orange",
]);

export type StageColor = z.infer<typeof StageColorSchema>;

/**
 * Ecosystem application roles participating on EventLink.
 */
export const AppRoleSchema = z.enum([
  "playmusic",
  "ledstage",
  "stage_timer",
  "generic",
]);

export type AppRole = z.infer<typeof AppRoleSchema>;

/**
 * Discovered or connected EventLink peer metadata.
 */
export const EventLinkPeerInfoSchema = z.object({
  peerId: z.string().min(1).max(MAX_IDENTIFIER_LENGTH),
  appName: z.string().min(1).max(MAX_IDENTIFIER_LENGTH),
  role: AppRoleSchema,
  version: z.string().min(1).max(64),
  host: z.string().min(1).max(255),
  port: z.number().int().min(1).max(65535),
  requiresPin: z.boolean(),
  capabilities: z.array(z.string().min(1).max(64)).max(MAX_CAPABILITIES_COUNT),
});

export type EventLinkPeerInfo = z.infer<typeof EventLinkPeerInfoSchema>;

export const DeckPlaybackStatusSchema = z.enum([
  "idle",
  "playing",
  "paused",
  "loading",
]);

export type DeckPlaybackStatus = z.infer<typeof DeckPlaybackStatusSchema>;

/**
 * Lightweight PlayMusic deck summary (zero AudioBuffer payload).
 */
export const DeckSummarySchema = z.object({
  id: z.number().int().min(1),
  label: z.string().max(MAX_TITLE_LENGTH),
  keymap: z.string().max(MAX_KEYMAP_LENGTH),
  color: StageColorSchema,
  status: DeckPlaybackStatusSchema,
  hasAudio: z.boolean(),
  durationSeconds: z.number().nonnegative().optional(),
  remainingSeconds: z.number().min(0),
  volume: z.number().min(0).max(2),
  isMuted: z.boolean(),
  isPinned: z.boolean().optional(),
});

export type DeckSummary = z.infer<typeof DeckSummarySchema>;

export const LedCueKindSchema = z.enum([
  "video",
  "image",
  "color",
  "capture_card",
  "screen",
  "ndi",
  "web",
  "custom",
]);

export type LedCueKind = z.infer<typeof LedCueKindSchema>;

/**
 * Lightweight LEDStage cue summary for cross-app binding & mini-deck display.
 */
export const LedCueSummarySchema = z.object({
  id: z.string().min(1).max(MAX_IDENTIFIER_LENGTH),
  index: z.number().int().min(0),
  title: z.string().max(MAX_TITLE_LENGTH),
  kind: z.string().min(1).max(64),
  color: StageColorSchema,
  hasAudio: z.boolean(),
  durationSeconds: z.number().min(0),
});

export type LedCueSummary = z.infer<typeof LedCueSummarySchema>;

export const QuickTriggerKindSchema = z.enum([
  "blackout",
  "logo",
  "loop",
  "freeze",
  "custom",
]);

export type QuickTriggerKind = z.infer<typeof QuickTriggerKindSchema>;

/**
 * LEDStage quick trigger pad summary.
 */
export const QuickTriggerSummarySchema = z.object({
  id: z.string().min(1).max(MAX_IDENTIFIER_LENGTH),
  label: z.string().min(1).max(MAX_IDENTIFIER_LENGTH),
  kind: QuickTriggerKindSchema,
  active: z.boolean(),
  color: StageColorSchema,
});

export type QuickTriggerSummary = z.infer<typeof QuickTriggerSummarySchema>;
