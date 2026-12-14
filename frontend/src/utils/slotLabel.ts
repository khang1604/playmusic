import type { DeckSlotConfig } from "../types";

export const DEFAULT_SLOT_COUNT = 10;

const LEGACY_PLACEHOLDER_PATTERN = /^(Slot\s+\d+|Empty Slot)$/i;

/**
 * Strips the file extension from an audio file name for clean display.
 */
export function stripAudioExtension(fileName: string): string {
  return fileName.replace(/\.[^/.]+$/, "").trim();
}

/**
 * Returns true if the label is blank or matches legacy "Slot N" / "Empty Slot" placeholders.
 */
export function isLegacyPlaceholderLabel(label: string): boolean {
  const trimmed = label.trim();
  return !trimmed || LEGACY_PLACEHOLDER_PATTERN.test(trimmed);
}

/**
 * Resolves the safe display label for a deck card:
 * - Preserves valid user labels (ignoring legacy "Slot N" placeholders)
 * - Falls back to stripped fileName when audio is loaded
 * - Returns "" when the slot has no audio and no valid custom label
 */
export function resolveSlotDisplayLabel(
  slot: Pick<DeckSlotConfig, "label" | "fileName">
): string {
  const trimmedLabel = (slot.label ?? "").trim();
  if (trimmedLabel && !isLegacyPlaceholderLabel(trimmedLabel)) {
    return trimmedLabel;
  }
  if (slot.fileName) {
    return stripAudioExtension(slot.fileName);
  }
  return "";
}

/**
 * Heals legacy "Slot N" labels from older sessions/presets and compacts
 * trailing empty slots down to `defaultCount` (10) while keeping every loaded slot.
 */
export function normalizeLoadedSlots(
  slots: DeckSlotConfig[],
  defaultCount = DEFAULT_SLOT_COUNT
): DeckSlotConfig[] {
  const normalized = slots.map((slot) => {
    const safeCueIn = Math.max(0, Number.isFinite(slot.cueInSeconds) ? slot.cueInSeconds : 0);
    const safeCueOut = Math.max(0, Number.isFinite(slot.cueOutSeconds) ? slot.cueOutSeconds : 0);

    let resolvedLabel = (slot.label ?? "").trim();
    if (slot.fileName) {
      if (isLegacyPlaceholderLabel(resolvedLabel)) {
        resolvedLabel = stripAudioExtension(slot.fileName);
      }
    } else if (isLegacyPlaceholderLabel(resolvedLabel)) {
      resolvedLabel = "";
    }

    return {
      ...slot,
      label: resolvedLabel,
      cueInSeconds: safeCueIn,
      cueOutSeconds: safeCueOut
    };
  });

  if (normalized.length <= defaultCount) {
    return normalized;
  }

  let lastLoadedIndex = -1;
  for (let i = normalized.length - 1; i >= 0; i--) {
    if (normalized[i].fileName) {
      lastLoadedIndex = i;
      break;
    }
  }

  const targetLength = Math.max(defaultCount, lastLoadedIndex + 1);
  return normalized.slice(0, targetLength);
}
