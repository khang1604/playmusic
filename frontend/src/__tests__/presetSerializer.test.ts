import { describe, it, expect, vi } from "vitest";
import { EventPresetSchema, type DeckSlotConfig } from "../types";
import { buildStreamingPresetBlob } from "../utils/presetSerializer";

function makeAudioSlot(id: number): DeckSlotConfig {
  return {
    id,
    keymap: `${id}`,
    label: `Track ${id}`,
    fileName: `track_${id}.mp3`,
    filePath: null,
    fileUrl: null,
    audioBase64: null,
    durationSeconds: 180 + id,
    cueInSeconds: 0,
    cueOutSeconds: 0,
    volume: 1.0,
    isMuted: false,
    isLooping: false,
    color: "slate",
    isPinnedToMiniDeck: false
  };
}

describe("buildStreamingPresetBlob (Sequential 35-Track Browser Preset Saver)", () => {
  it("packages 35 audio tracks strictly sequentially (max concurrency = 1) and parses cleanly", async () => {
    const slots = Array.from({ length: 35 }, (_, idx) => makeAudioSlot(idx + 1));
    const progressCalls: Array<[number, number, string]> = [];
    let inFlight = 0;
    let maxInFlight = 0;

    const loadSlotAudioBase64 = vi.fn(async (slotId: number) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlight -= 1;
      return `data:audio/mp3;base64,MOCK_${slotId}`;
    });

    const blob = await buildStreamingPresetBlob({
      preset: {
        version: "2.2.1",
        eventName: "Show 35 Bài",
        createdAt: "2026-12-14T12:00:00.000Z",
        slots,
        masterVolume: 0.9,
        fadeDurationMs: 1200,
        exclusiveMode: true,
        playlistSlotIds: [1, 15, 35],
        playlistLoop: false
      },
      loadSlotAudioBase64,
      onSlotProgress: (current, total, fileName) => {
        progressCalls.push([current, total, fileName]);
      }
    });

    expect(maxInFlight).toBe(1);
    expect(loadSlotAudioBase64).toHaveBeenCalledTimes(35);
    expect(progressCalls).toHaveLength(35);
    expect(progressCalls[0]).toEqual([1, 35, "track_1.mp3"]);
    expect(progressCalls[34]).toEqual([35, 35, "track_35.mp3"]);

    const parsedJson = JSON.parse(await blob.text());
    const validated = EventPresetSchema.parse(parsedJson);
    expect(validated.eventName).toBe("Show 35 Bài");
    expect(validated.exclusiveMode).toBe(true);
    expect(validated.playlistSlotIds).toEqual([1, 15, 35]);
    expect(validated.slots).toHaveLength(35);
    expect(validated.slots[0].audioBase64).toBe("data:audio/mp3;base64,MOCK_1");
    expect(validated.slots[34].audioBase64).toBe("data:audio/mp3;base64,MOCK_35");
  });

  it("falls back to audioBase64 = null when a single slot read throws instead of aborting save", async () => {
    const slots = [makeAudioSlot(1), makeAudioSlot(2), { ...makeAudioSlot(3), fileName: null }];

    const blob = await buildStreamingPresetBlob({
      preset: {
        version: "2.2.1",
        eventName: "Partial Cache",
        slots
      },
      loadSlotAudioBase64: async (slotId) => {
        if (slotId === 1) throw new Error("IndexedDB read error");
        return `data:audio/mp3;base64,OK_${slotId}`;
      }
    });

    const parsed = EventPresetSchema.parse(JSON.parse(await blob.text()));
    expect(parsed.slots).toHaveLength(3);
    expect(parsed.slots[0].audioBase64).toBeNull();
    expect(parsed.slots[1].audioBase64).toBe("data:audio/mp3;base64,OK_2");
    expect(parsed.slots[2].audioBase64).toBeNull();
  });
});
