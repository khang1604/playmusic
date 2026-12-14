import { describe, it, expect } from "vitest";
import { reorderSlots, sortSlotsByKeymap } from "../utils/slotSorting";
import type { DeckSlotConfig } from "../types";

function makeSlot(id: number, keymap: string, fileName: string | null = null): DeckSlotConfig {
  return {
    id,
    keymap,
    label: "",
    fileName,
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
    isPinnedToMiniDeck: false
  };
}

describe("slotSorting & card drag-drop reordering", () => {
  it("moves source slot forward to target slot position while shifting intermediate cards", () => {
    const initial = [
      makeSlot(1, "1", "track1.mp3"),
      makeSlot(2, "2", "track2.mp3"),
      makeSlot(3, "3"),
      makeSlot(4, "4")
    ];

    const reordered = reorderSlots(initial, 1, 3);

    expect(reordered.map((s) => s.id)).toEqual([2, 3, 1, 4]);
    expect(reordered[2]).toMatchObject({ id: 1, keymap: "1", fileName: "track1.mp3" });
    // Original array remains immutable
    expect(initial.map((s) => s.id)).toEqual([1, 2, 3, 4]);
  });

  it("moves source slot backward to earlier target position", () => {
    const initial = [
      makeSlot(1, "1"),
      makeSlot(2, "2"),
      makeSlot(3, "3"),
      makeSlot(4, "4", "finale.mp3")
    ];

    const reordered = reorderSlots(initial, 4, 2);

    expect(reordered.map((s) => s.id)).toEqual([1, 4, 2, 3]);
    expect(reordered[1]).toMatchObject({ id: 4, keymap: "4", fileName: "finale.mp3" });
  });

  it("moves adjacent slots correctly in both directions", () => {
    const initial = [makeSlot(1, "1"), makeSlot(2, "2"), makeSlot(3, "3")];

    expect(reorderSlots(initial, 1, 2).map((s) => s.id)).toEqual([2, 1, 3]);
    expect(reorderSlots(initial, 3, 2).map((s) => s.id)).toEqual([1, 3, 2]);
  });

  it("returns an unchanged copy when source equals target or an ID is missing", () => {
    const initial = [makeSlot(1, "1"), makeSlot(2, "2")];

    const sameTarget = reorderSlots(initial, 1, 1);
    expect(sameTarget.map((s) => s.id)).toEqual([1, 2]);
    expect(sameTarget).not.toBe(initial);

    const missingSource = reorderSlots(initial, 99, 2);
    expect(missingSource.map((s) => s.id)).toEqual([1, 2]);

    const missingTarget = reorderSlots(initial, 1, 99);
    expect(missingTarget.map((s) => s.id)).toEqual([1, 2]);
  });

  it("sorts reordered slots back into canonical keyboard order via sortSlotsByKeymap", () => {
    const scrambled = [
      makeSlot(3, "Q"),
      makeSlot(1, "2"),
      makeSlot(2, "1"),
      makeSlot(4, "0")
    ];

    const sorted = sortSlotsByKeymap(scrambled);
    expect(sorted.map((s) => s.keymap)).toEqual(["1", "2", "0", "Q"]);
  });
});
