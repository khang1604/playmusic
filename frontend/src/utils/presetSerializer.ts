import { z } from "zod";
import { EventPresetSchema } from "../types";

export interface BuildStreamingPresetBlobOptions {
  preset: z.input<typeof EventPresetSchema>;
  loadSlotAudioBase64: (slotId: number) => Promise<string | null>;
  onSlotProgress?: (current: number, total: number, fileName: string) => void;
}

/**
 * Serializes a show preset into an `application/json` Blob by reading and encoding
 * each slot's audio payload one at a time instead of buffering every Base64 string
 * in memory concurrently and concatenating them in a single monolithic JSON.stringify call.
 */
export async function buildStreamingPresetBlob({
  preset,
  loadSlotAudioBase64,
  onSlotProgress
}: BuildStreamingPresetBlobOptions): Promise<Blob> {
  const validated = EventPresetSchema.parse({
    ...preset,
    slots: preset.slots.map((s) => ({ ...s, audioBase64: null }))
  });

  const headerJson = JSON.stringify(
    {
      version: validated.version,
      eventName: validated.eventName,
      createdAt: validated.createdAt,
      masterVolume: validated.masterVolume,
      fadeDurationMs: validated.fadeDurationMs,
      exclusiveMode: validated.exclusiveMode,
      playlistSlotIds: validated.playlistSlotIds,
      playlistLoop: validated.playlistLoop
    },
    null,
    2
  );

  const parts: BlobPart[] = [`${headerJson.slice(0, -1).trimEnd()},\n  "slots": [\n`];
  const totalAudioSlots = validated.slots.filter((s) => Boolean(s.fileName)).length;
  let audioIndex = 0;

  for (let i = 0; i < validated.slots.length; i++) {
    const slot = validated.slots[i];
    let audioBase64: string | null = null;

    if (slot.fileName) {
      audioIndex += 1;
      onSlotProgress?.(audioIndex, totalAudioSlots, slot.fileName);
      try {
        audioBase64 = await loadSlotAudioBase64(slot.id);
      } catch {
        audioBase64 = null;
      }
    }

    const slotJson = JSON.stringify({ ...slot, audioBase64 });
    parts.push(new Blob([i > 0 ? ",\n" : "", slotJson]));
  }

  parts.push("\n  ]\n}\n");
  return new Blob(parts, { type: "application/json" });
}
