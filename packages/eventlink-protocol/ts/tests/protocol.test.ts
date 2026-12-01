import { describe, expect, it } from "vitest";
import {
  AppRoleSchema,
  assertPayloadWithinLimit,
  createJSendResponseSchema,
  DeckSummarySchema,
  encodeEventLinkFrame,
  errorResponse,
  EventLinkMessageSchema,
  LedCueSummarySchema,
  MAX_PAYLOAD_BYTES,
  parseEventLinkFrame,
  QuickTriggerSummarySchema,
  StageColorSchema,
  successResponse,
} from "../src/index.js";
import { z } from "zod";

describe("StageColorSchema & AppRoleSchema", () => {
  it("accepts all 8 valid stage colors and rejects unknown colors", () => {
    // Arrange
    const validColors = [
      "slate",
      "blue",
      "emerald",
      "amber",
      "rose",
      "purple",
      "cyan",
      "orange",
    ];

    // Act & Assert
    for (const color of validColors) {
      expect(StageColorSchema.safeParse(color).success).toBe(true);
    }
    expect(StageColorSchema.safeParse("magenta").success).toBe(false);
  });

  it("accepts all 4 ecosystem app roles and rejects unknown roles", () => {
    // Arrange
    const validRoles = ["playmusic", "ledstage", "stage_timer", "generic"];

    // Act & Assert
    for (const role of validRoles) {
      expect(AppRoleSchema.safeParse(role).success).toBe(true);
    }
    expect(AppRoleSchema.safeParse("obs_studio").success).toBe(false);
  });
});

describe("JSend envelope & 64KB payload guard", () => {
  it("builds valid JSend success and error envelopes", () => {
    // Arrange
    const schema = createJSendResponseSchema(z.object({ count: z.number() }));

    // Act
    const ok = successResponse({ count: 3 }, "Synced");
    const fail = errorResponse("AUTH_DENIED", "Invalid PIN", { attempts: 2 });

    // Assert
    expect(schema.safeParse(ok).success).toBe(true);
    expect(schema.safeParse(fail).success).toBe(true);
    expect(fail).toEqual({
      success: false,
      error: {
        code: "AUTH_DENIED",
        message: "Invalid PIN",
        details: { attempts: 2 },
      },
    });
  });

  it("rejects incoming frames exceeding MAX_PAYLOAD_BYTES (65536 bytes)", () => {
    // Arrange
    const oversizedPadding = "Á".repeat(33000); // 66,000 UTF-8 bytes (> 65,536)
    const oversizedJson = JSON.stringify({
      type: "playmusic.snapshot",
      eventName: oversizedPadding,
      masterVolume: 1,
      duckRatio: 1,
      decks: [],
    });

    // Act
    const parsed = parseEventLinkFrame(oversizedJson);

    // Assert
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.code).toBe("PAYLOAD_TOO_LARGE");
    }
    expect(() => assertPayloadWithinLimit(oversizedJson)).toThrow(RangeError);
    expect(MAX_PAYLOAD_BYTES).toBe(65536);
  });
});

describe("Summary schemas & EventLinkMessageSchema discriminatedUnion", () => {
  it("validates DeckSummarySchema, LedCueSummarySchema, and QuickTriggerSummarySchema", () => {
    // Arrange
    const deck = {
      id: 4,
      label: "Nhạc Trao Giải Vinh Danh",
      keymap: "R",
      color: "amber",
      status: "playing",
      hasAudio: true,
      remainingSeconds: 42.5,
      volume: 0.9,
      isMuted: false,
      isPinned: true,
    };
    const cue = {
      id: "cue-opening",
      index: 0,
      title: "TVC Khai Mạc — Lễ Vinh Danh",
      kind: "video",
      color: "emerald",
      hasAudio: true,
      durationSeconds: 95,
    };
    const trigger = {
      id: "trig-logo",
      label: "Logo chờ",
      kind: "logo",
      active: false,
      color: "blue",
    };

    // Act & Assert
    expect(DeckSummarySchema.safeParse(deck).success).toBe(true);
    expect(
      DeckSummarySchema.safeParse({ ...deck, durationSeconds: 180.5 }).success,
    ).toBe(true);
    expect(
      DeckSummarySchema.safeParse({ ...deck, durationSeconds: -1 }).success,
    ).toBe(false);
    expect(LedCueSummarySchema.safeParse(cue).success).toBe(true);
    expect(QuickTriggerSummarySchema.safeParse(trigger).success).toBe(true);
  });

  it("supports audio.deck.command 'restart' action and optional DeckSummary.durationSeconds", () => {
    // Arrange
    const restartMsg = {
      type: "audio.deck.command" as const,
      action: "restart" as const,
      slotId: 3,
      fadeMs: 0,
    };
    const snapshotWithDuration = {
      type: "playmusic.snapshot" as const,
      eventName: "Gala Âm Nhạc",
      masterVolume: 1,
      duckRatio: 1,
      decks: [
        {
          id: 3,
          label: "Beat Hát Đơn Ca",
          keymap: "3",
          color: "blue" as const,
          status: "playing" as const,
          hasAudio: true,
          durationSeconds: 185,
          remainingSeconds: 142.3,
          volume: 1,
          isMuted: false,
        },
      ],
    };

    // Act
    const encodedRestart = encodeEventLinkFrame(restartMsg);
    const encodedSnapshot = encodeEventLinkFrame(snapshotWithDuration);

    // Assert
    expect(encodedRestart.success).toBe(true);
    if (encodedRestart.success) {
      const decoded = parseEventLinkFrame(encodedRestart.data);
      expect(decoded.success).toBe(true);
      if (decoded.success) {
        expect(decoded.data).toEqual(restartMsg);
      }
    }

    expect(encodedSnapshot.success).toBe(true);
    if (encodedSnapshot.success) {
      const decoded = parseEventLinkFrame(encodedSnapshot.data);
      expect(decoded.success).toBe(true);
      if (decoded.success && decoded.data.type === "playmusic.snapshot") {
        expect(decoded.data.decks[0]?.durationSeconds).toBe(185);
      }
    }
  });

  it("round-trips all 10 EventLinkMessage variants cleanly", () => {
    // Arrange
    const messages = [
      {
        type: "hello" as const,
        peerId: "pm-local-1",
        appName: "PlayMusic Studio",
        role: "playmusic" as const,
        version: "2.0.0",
        capabilities: ["audio.decks", "audio.duck"],
      },
      {
        type: "auth_result" as const,
        success: true,
        peerId: "led-hub-1",
        message: "Authenticated",
      },
      {
        type: "playmusic.snapshot" as const,
        eventName: "Đêm Gala Cuối Năm",
        masterVolume: 0.85,
        duckRatio: 0.15,
        decks: [
          {
            id: 1,
            label: "Nhạc nền đón khách",
            keymap: "1",
            color: "emerald" as const,
            status: "playing" as const,
            hasAudio: true,
            remainingSeconds: 120,
            volume: 1,
            isMuted: false,
            isPinned: true,
          },
        ],
      },
      {
        type: "ledstage.snapshot" as const,
        showName: "Lễ Vinh Danh Xuất Sắc — Đặng Ngọc Ánh",
        outputActive: true,
        liveCueId: "cue-1",
        nextCueId: "cue-2",
        liveCueTitle: "Khai mạc chương trình",
        remainingSeconds: 102,
        isBlackout: false,
        isLogoActive: false,
        overlayVisible: true,
        cues: [
          {
            id: "cue-1",
            index: 0,
            title: "Khai mạc chương trình",
            kind: "video",
            color: "emerald" as const,
            hasAudio: true,
            durationSeconds: 120,
          },
        ],
        triggers: [
          {
            id: "blackout-main",
            label: "Tắt đen",
            kind: "blackout" as const,
            active: false,
            color: "rose" as const,
          },
        ],
      },
      {
        type: "audio.deck.command" as const,
        action: "play" as const,
        slotId: 4,
        fadeMs: 500,
      },
      {
        type: "audio.duck.command" as const,
        active: true,
        ratio: 0.15,
        fadeMs: 800,
      },
      {
        type: "audio.panic.command" as const,
        fadeMs: 300,
      },
      {
        type: "led.cue.command" as const,
        action: "jump" as const,
        cueId: "cue-2",
      },
      {
        type: "led.trigger.command" as const,
        triggerId: "trig-logo",
        mode: "toggle" as const,
      },
      {
        type: "led.blackout.command" as const,
        active: true,
      },
    ];

    // Act & Assert
    for (const msg of messages) {
      const encoded = encodeEventLinkFrame(msg);
      expect(encoded.success).toBe(true);
      if (encoded.success) {
        const decoded = parseEventLinkFrame(encoded.data);
        expect(decoded.success).toBe(true);
        if (decoded.success) {
          expect(decoded.data).toEqual(msg);
        }
      }
    }
  });

  it("rejects malformed commands and jump command missing cueId", () => {
    // Arrange
    const missingJumpId = JSON.stringify({
      type: "led.cue.command",
      action: "jump",
    });
    const invalidType = {
      type: "unknown.command",
      foo: "bar",
    };

    // Act
    const jumpResult = parseEventLinkFrame(missingJumpId);
    const unknownResult = EventLinkMessageSchema.safeParse(invalidType);

    // Assert
    expect(jumpResult.success).toBe(false);
    expect(unknownResult.success).toBe(false);
  });
});
