import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  AudioEngine,
  RustAudioBackend,
  type RustAudioTickPayload,
  type RustTrackEndedPayload,
  type TauriAudioTransport
} from "../features/audio/audioEngine";
import type { DeckRuntimeState, DeckSlotConfig } from "../types";

interface MockTransportHarness {
  transport: TauriAudioTransport;
  invokeMock: ReturnType<typeof vi.fn>;
  emitTick: (payload: RustAudioTickPayload) => void;
  emitTrackEnded: (payload: RustTrackEndedPayload) => void;
}

function createMockTransport(): MockTransportHarness {
  const listeners = new Map<string, Array<(payload: unknown) => void>>();

  const invokeMock = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === "audio_load_path") {
      return {
        slotId: args?.slotId,
        durationSeconds: 215.5,
        cachedPath: "C:/cache/audio-cache/abc123.mp3"
      };
    }
    if (cmd === "audio_load_bytes") {
      return {
        slotId: args?.slotId,
        durationSeconds: 92.25,
        cachedPath: "C:/cache/audio-cache/bytes999.wav"
      };
    }
    return undefined;
  });

  const transport: TauriAudioTransport = {
    invoke: invokeMock as TauriAudioTransport["invoke"],
    listen: async <T,>(event: string, handler: (payload: T) => void) => {
      const list = listeners.get(event) ?? [];
      list.push(handler as (payload: unknown) => void);
      listeners.set(event, list);
      return () => {
        const cur = listeners.get(event) ?? [];
        listeners.set(
          event,
          cur.filter((fn) => fn !== handler)
        );
      };
    }
  };

  return {
    transport,
    invokeMock,
    emitTick: (payload) => {
      for (const fn of listeners.get("playmusic://audio-tick") ?? []) {
        fn(payload);
      }
    },
    emitTrackEnded: (payload) => {
      for (const fn of listeners.get("playmusic://track-ended") ?? []) {
        fn(payload);
      }
    }
  };
}

describe("Dual-Backend AudioEngine & RustAudioBackend", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("loads audio via disk path with zero JS AudioBuffer and tracks cachedPath", async () => {
    // Arrange
    const { transport, invokeMock } = createMockTransport();
    const backend = new RustAudioBackend(transport);
    const engine = new AudioEngine(backend);

    const observedStates: DeckRuntimeState[] = [];
    engine.subscribe(1, (s) => observedStates.push(s));

    // Act
    const loaded = await engine.loadAudioPath(
      1,
      "D:/USB/opening.mp3",
      "opening.mp3",
      4.5
    );

    // Assert
    expect(engine.getBackendMode()).toBe("rust-native");
    expect(invokeMock).toHaveBeenCalledWith("audio_load_path", {
      slotId: 1,
      filePath: "D:/USB/opening.mp3",
      cueInSeconds: 4.5
    });
    expect(loaded.durationSeconds).toBe(215.5);
    expect(loaded.cachedPath).toBe("C:/cache/audio-cache/abc123.mp3");
    expect(loaded.audioBuffer).toBeNull();

    const latest = observedStates[observedStates.length - 1];
    expect(latest.hasAudio).toBe(true);
    expect(latest.audioBuffer).toBeNull();
    expect(latest.durationSeconds).toBe(215.5);
    expect(latest.currentTime).toBe(4.5);
    expect(latest.remainingTime).toBe(211.0);
  });

  it("dispatches transport, seek, ducking, exclusive mode, and panic commands to Rust", async () => {
    // Arrange
    const { transport, invokeMock } = createMockTransport();
    const backend = new RustAudioBackend(transport);
    const engine = new AudioEngine(backend);
    await engine.loadAudioPath(2, "D:/Music/beat.flac", "beat.flac", 3.0);

    // Act
    engine.setExclusiveMode(true);
    engine.play(2, 500, { source: "remote" });
    engine.seek(2, 60.0);
    engine.setDuckRatio(0.2, 800);
    engine.restart(2, 0, { source: "remote" });
    engine.panicMuteAll(250);
    await Promise.resolve();

    // Assert
    expect(invokeMock).toHaveBeenCalledWith("audio_set_exclusive_mode", {
      enabled: true
    });
    expect(invokeMock).toHaveBeenCalledWith("audio_play", {
      slotId: 2,
      fadeMs: 500
    });
    expect(invokeMock).toHaveBeenCalledWith("audio_seek", {
      slotId: 2,
      targetSeconds: 60.0
    });
    expect(invokeMock).toHaveBeenCalledWith("audio_set_duck_ratio", {
      ratio: 0.2,
      fadeMs: 800
    });
    expect(invokeMock).toHaveBeenCalledWith("audio_restart", {
      slotId: 2,
      fadeMs: 0
    });
    expect(invokeMock).toHaveBeenCalledWith("audio_panic_mute_all", {
      fadeMs: 250
    });
    expect(engine.getDuckRatio()).toBe(0.2);
  });

  it("isolates per-slot telemetry ticks (Zero Render Waterfall) and fires track-ended", async () => {
    // Arrange
    const { transport, emitTick, emitTrackEnded } = createMockTransport();
    const backend = new RustAudioBackend(transport);
    const engine = new AudioEngine(backend);
    await engine.loadAudioPath(1, "D:/Music/song1.mp3", "song1.mp3", 2.0);
    await engine.loadAudioPath(2, "D:/Music/song2.mp3", "song2.mp3", 0.0);

    const slot1Calls = vi.fn();
    const slot2Calls = vi.fn();
    engine.subscribe(1, slot1Calls);
    engine.subscribe(2, slot2Calls);
    slot1Calls.mockClear();
    slot2Calls.mockClear();

    const endedSlots: number[] = [];
    engine.subscribeTrackEnded((slotId) => endedSlots.push(slotId));

    // Act 1: Tick updates ONLY slot 1 while slot 2 stays idle unchanged
    emitTick({
      activeCount: 1,
      levels: { left: 0.65, right: 0.58 },
      slots: [
        {
          id: 1,
          status: "playing",
          currentTime: 42.5,
          remainingTime: 173.0,
          durationSeconds: 215.5,
          hasAudio: true
        },
        {
          id: 2,
          status: "idle",
          currentTime: 0,
          remainingTime: 215.5,
          durationSeconds: 215.5,
          hasAudio: true
        }
      ]
    });

    // Assert 1: Slot 1 updated, Slot 2 NOT re-rendered, VU meter updated
    expect(slot1Calls).toHaveBeenCalledTimes(1);
    expect(slot2Calls).toHaveBeenCalledTimes(0);
    expect(engine.getMasterLevels()).toEqual({ left: 0.65, right: 0.58 });
    expect(engine.getActivePlayingCount()).toBe(1);

    const slotsConfig: DeckSlotConfig[] = [
      {
        id: 1,
        keymap: "1",
        label: "Song 1",
        fileName: "song1.mp3",
        filePath: "C:/cache/audio-cache/abc123.mp3",
        fileUrl: null,
        audioBase64: null,
        durationSeconds: 215.5,
        cueInSeconds: 2.0,
        cueOutSeconds: 0,
        volume: 1.0,
        isMuted: false,
        isLooping: false,
        color: "emerald",
        isPinnedToMiniDeck: false
      }
    ];
    const summary = engine.getDeckSummaries(slotsConfig)[0];
    expect(summary.status).toBe("playing");
    expect(summary.durationSeconds).toBe(215.5);
    expect(summary.remainingSeconds).toBe(173);
    expect("audioBuffer" in summary).toBe(false);

    // Act 2: Track ends naturally -> triggers LEDStage HẾT NHẠC & Playlist Auto-Next
    emitTrackEnded({ slotId: 1 });

    // Assert 2
    expect(endedSlots).toEqual([1]);
    expect(engine.getSlotStatus(1)).toBe("idle");
    expect(engine.getMasterLevels()).toEqual({ left: 0, right: 0 });
  });

  it("auto-selects WebAudioBackend in standalone browser mode without Tauri internals", () => {
    vi.stubGlobal("window", {});
    const engine = new AudioEngine();
    expect(engine.getBackendMode()).toBe("web-audio");
  });

  it("dispatches audio_set_cue_out and counts remainingTime down to Cue Out accurately", async () => {
    // Arrange
    const { transport, invokeMock, emitTrackEnded } = createMockTransport();
    const backend = new RustAudioBackend(transport);
    const engine = new AudioEngine(backend);

    const states: DeckRuntimeState[] = [];
    engine.subscribe(1, (s) => states.push(s));
    await engine.loadAudioPath(1, "D:/Show/stinger.mp3", "stinger.mp3", 2.0, 22.0);

    // Assert initial countdown uses [cueIn=2s -> cueOut=22s] => 20s remaining
    const afterLoad = states[states.length - 1];
    expect(afterLoad.currentTime).toBe(2.0);
    expect(afterLoad.remainingTime).toBe(20.0);

    // Act: shrink Cue Out live to 12.0s
    engine.setCueOut(1, 12.0);
    await Promise.resolve();

    expect(invokeMock).toHaveBeenCalledWith("audio_set_cue_out", {
      slotId: 1,
      cueOutSeconds: 12.0
    });
    const afterUpdate = states[states.length - 1];
    expect(afterUpdate.remainingTime).toBe(10.0);

    const summary = engine.getDeckSummaries([
      {
        id: 1,
        keymap: "1",
        label: "Slot 1",
        fileName: "stinger.mp3",
        filePath: null,
        fileUrl: null,
        audioBase64: null,
        durationSeconds: 215.5,
        cueInSeconds: 2.0,
        cueOutSeconds: 12.0,
        volume: 1.0,
        isMuted: false,
        isLooping: false,
        color: "amber",
        isPinnedToMiniDeck: false
      }
    ])[0];
    expect(summary.label).toBe("stinger");
    expect(summary.remainingSeconds).toBe(10.0);

    // Hard cut at Cue Out emits trackEnded for Playlist Auto-Next
    const ended: number[] = [];
    engine.subscribeTrackEnded((id) => ended.push(id));
    emitTrackEnded({ slotId: 1 });
    expect(ended).toEqual([1]);
  });

  it("notifies active subscriber on removeChannel and preserves subscription for future loads", async () => {
    // Arrange
    const { transport, invokeMock } = createMockTransport();
    const backend = new RustAudioBackend(transport);
    const engine = new AudioEngine(backend);

    const states: DeckRuntimeState[] = [];
    const unsubscribe = engine.subscribe(1, (s) => states.push(s));
    await engine.loadAudioPath(1, "D:/Show/first.mp3", "first.mp3", 1.0, 20.0);
    expect(states[states.length - 1].hasAudio).toBe(true);

    // Act 1: Unload channel notifies mounted subscriber synchronously and dispatches command
    engine.removeChannel(1);
    await Promise.resolve();
    expect(invokeMock).toHaveBeenCalledWith("audio_remove_channel", { slotId: 1 });
    expect(states[states.length - 1]).toMatchObject({
      id: 1,
      hasAudio: false,
      status: "idle",
      durationSeconds: 0,
      currentTime: 0,
      remainingTime: 0
    });

    // Act 2: Reloading into the same slot still updates the existing subscriber
    await engine.loadAudioPath(1, "D:/Show/second.mp3", "second.mp3", 0, 0);
    expect(states[states.length - 1]).toMatchObject({
      id: 1,
      hasAudio: true,
      durationSeconds: 215.5
    });

    unsubscribe();
  });
});
