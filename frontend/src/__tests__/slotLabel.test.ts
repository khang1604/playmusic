import { describe, it, expect } from "vitest";
import { DeckSlotSchema } from "../types";
import {
  DEFAULT_SLOT_COUNT,
  isLegacyPlaceholderLabel,
  normalizeLoadedSlots,
  resolveSlotDisplayLabel,
  stripAudioExtension
} from "../utils/slotLabel";
import type { DeckSlotConfig } from "../types";

function makeSlot(overrides: Partial<DeckSlotConfig> = {}): DeckSlotConfig {
  return {
    id: 1,
    keymap: "1",
    label: "",
    fileName: null,
    filePath: null,
    fileUrl: null,
    audioBase64: null,
    durationSeconds: 0,
    cueInSeconds: 0,
    cueOutSeconds: 0,
    volume: 1.0,
    isMuted: false,
    isLooping: false,
    color: "slate",
    isPinnedToMiniDeck: false,
    ...overrides
  };
}

describe("Slot Label Hygiene & 10-Card Normalization (Anti-'Slot 1' Regression)", () => {
  it("strips extensions cleanly and detects legacy 'Slot N' placeholders", () => {
    expect(stripAudioExtension("Nhạc Khai Mạc.mp3")).toBe("Nhạc Khai Mạc");
    expect(stripAudioExtension("Intro.v2.final.wav")).toBe("Intro.v2.final");

    expect(isLegacyPlaceholderLabel("")).toBe(true);
    expect(isLegacyPlaceholderLabel("Slot 1")).toBe(true);
    expect(isLegacyPlaceholderLabel("slot 20")).toBe(true);
    expect(isLegacyPlaceholderLabel("Empty Slot")).toBe(true);
    expect(isLegacyPlaceholderLabel("Đại biểu lên SK")).toBe(false);
  });

  it("never falls back to 'Slot 1' when resolving loaded or empty slot labels", () => {
    // Loaded file whose label was corrupted into "Slot 1" recovers the real audio filename
    expect(
      resolveSlotDisplayLabel(
        makeSlot({ id: 1, label: "Slot 1", fileName: "Dạo đầu sự kiện.mp3" })
      )
    ).toBe("Dạo đầu sự kiện");

    // Empty slot resolves to "" instead of "Slot 1"
    expect(resolveSlotDisplayLabel(makeSlot({ id: 1, label: "Slot 1", fileName: null }))).toBe("");

    // Custom renamed slot preserves the user's custom label
    expect(
      resolveSlotDisplayLabel(
        makeSlot({ id: 1, label: "Nhạc Trao Giải", fileName: "track05.wav" })
      )
    ).toBe("Nhạc Trao Giải");
  });

  it("compacts 20 legacy empty slots to 10 while keeping loaded slots above #10 intact", () => {
    const legacy20 = Array.from({ length: 20 }, (_, i) =>
      makeSlot({ id: i + 1, label: `Slot ${i + 1}`, fileName: null })
    );
    const compacted = normalizeLoadedSlots(legacy20, DEFAULT_SLOT_COUNT);
    expect(compacted).toHaveLength(10);
    expect(compacted.every((s) => s.label === "")).toBe(true);

    // If slot #15 has an audio file, keep up to slot #15 and heal its broken "Slot 15" label
    legacy20[14] = makeSlot({
      id: 15,
      keymap: "T",
      label: "Slot 15",
      fileName: "Tặng quà.flac"
    });
    const preserved = normalizeLoadedSlots(legacy20, DEFAULT_SLOT_COUNT);
    expect(preserved).toHaveLength(15);
    expect(preserved[14].label).toBe("Tặng quà");
  });

  it("parses legacy DeckSlotSchema JSON without cueOutSeconds and defaults label to empty string", () => {
    const parsed = DeckSlotSchema.parse({ id: 1, keymap: "1" });
    expect(parsed.label).toBe("");
    expect(parsed.cueInSeconds).toBe(0);
    expect(parsed.cueOutSeconds).toBe(0);
  });
});
