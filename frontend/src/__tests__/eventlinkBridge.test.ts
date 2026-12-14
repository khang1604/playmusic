import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { MAX_PAYLOAD_BYTES } from "@event-suite/protocol";
import { EventPresetSchema, type DeckRuntimeState, type DeckSlotConfig } from "../types";
import { AudioEngine } from "../features/audio/audioEngine";
import {
  buildPlayMusicSnapshot,
  dispatchIncomingEventLinkMessage
} from "../features/eventlink/eventlinkDispatcher";
import { eventLinkStore } from "../features/eventlink/eventlinkStore";

interface MockAudioParam {
  value: number;
  setValueAtTime: ReturnType<typeof vi.fn>;
  linearRampToValueAtTime: ReturnType<typeof vi.fn>;
  cancelScheduledValues: ReturnType<typeof vi.fn>;
}

interface MockGainNode {
  gain: MockAudioParam;
  connect: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
}

interface MockBufferSourceNode {
  buffer: AudioBuffer | null;
  loop: boolean;
  loopStart: number;
  loopEnd: number;
  onended: (() => void) | null;
  connect: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
}

function createMockAudioEnvironment() {
  const createdGains: MockGainNode[] = [];
  const createdSources: MockBufferSourceNode[] = [];
  const clock = { currentTime: 10.0 };

  class FakeAudioContext {
    public get currentTime(): number {
      return clock.currentTime;
    }
    public state = "running";
    public destination = { kind: "destination" };

    public createGain(): MockGainNode {
      const param: MockAudioParam = {
        value: 1.0,
        setValueAtTime: vi.fn((val: number) => {
          param.value = val;
        }),
        linearRampToValueAtTime: vi.fn((val: number) => {
          param.value = val;
        }),
        cancelScheduledValues: vi.fn()
      };
      const node: MockGainNode = {
        gain: param,
        connect: vi.fn(),
        disconnect: vi.fn()
      };
      createdGains.push(node);
      return node;
    }

    public createChannelSplitter() {
      return { connect: vi.fn() };
    }

    public createAnalyser() {
      return {
        fftSize: 128,
        frequencyBinCount: 64,
        getByteFrequencyData: vi.fn()
      };
    }

    public createBufferSource(): MockBufferSourceNode {
      const source: MockBufferSourceNode = {
        buffer: null,
        loop: false,
        loopStart: 0,
        loopEnd: 0,
        onended: null,
        connect: vi.fn(),
        disconnect: vi.fn(),
        start: vi.fn(),
        stop: vi.fn()
      };
      createdSources.push(source);
      return source;
    }

    public async decodeAudioData(): Promise<AudioBuffer> {
      return {
        duration: 180.0,
        length: 180000,
        numberOfChannels: 2,
        sampleRate: 44100,
        getChannelData: () => new Float32Array(0),
        copyFromChannel: () => {},
        copyToChannel: () => {}
      } as unknown as AudioBuffer;
    }

    public async resume(): Promise<void> {}
  }

  vi.stubGlobal("window", {
    AudioContext: FakeAudioContext
  });

  return { createdGains, createdSources, clock };
}

describe("PlayMusic v2.0.0 Preset Backward Compatibility & EventLink Schema", () => {
  it("parses legacy PlayMusic v2.0.0 preset JSON without linkedLedAction or isPinnedToMiniDeck", () => {
    // Arrange
    const legacyPresetJson = {
      version: "1.0.0",
      eventName: "Lễ Tổng Kết Cuối Năm 2025",
      createdAt: "2025-12-20T10:00:00.000Z",
      masterVolume: 0.85,
      fadeDurationMs: 1200,
      exclusiveMode: true,
      slots: [
        {
          id: 1,
          keymap: "1",
          label: "Nhạc Chào Đón Khách",
          fileName: "welcome.mp3",
          filePath: "/home/stage/music/welcome.mp3",
          fileUrl: null,
          durationSeconds: 185.4,
          cueInSeconds: 2.5,
          volume: 0.9,
          isMuted: false,
          isLooping: true,
          color: "emerald"
        }
      ]
    };

    // Act
    const parsed = EventPresetSchema.parse(legacyPresetJson);

    // Assert
    expect(parsed.eventName).toBe("Lễ Tổng Kết Cuối Năm 2025");
    expect(parsed.slots[0].linkedLedAction).toBeUndefined();
    expect(parsed.slots[0].isPinnedToMiniDeck).toBe(false);
  });

  it("retains backward compatibility when presets include optional linkedLedAction & isPinnedToMiniDeck", () => {
    // Arrange
    const presetWithOptionalFields = {
      eventName: "Hội Nghị Khách Hàng",
      slots: [
        {
          id: 4,
          keymap: "4",
          label: "Pháo Hoa Khai Mạc",
          isPinnedToMiniDeck: true,
          linkedLedAction: {
            target: "trigger",
            targetId: "fireworks_overlay",
            mode: "activate"
          }
        }
      ]
    };

    // Act
    const parsed = EventPresetSchema.parse(presetWithOptionalFields);

    // Assert
    expect(parsed.slots[0].isPinnedToMiniDeck).toBe(true);
    expect(parsed.slots[0].linkedLedAction?.target).toBe("trigger");
  });
});

describe("AudioEngine Ducking, Duration Summaries & Track-Ended Notification", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    eventLinkStore.resetForTests();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("ramps duckGain smoothly via linearRampToValueAtTime without mutating masterVolume", () => {
    // Arrange
    const { createdGains } = createMockAudioEnvironment();
    const engine = new AudioEngine();
    engine.getChannel(1);
    engine.setMasterVolume(0.8);

    const masterGain = createdGains[0];
    const duckGain = createdGains[1];

    // Act
    engine.setDuckRatio(0.15, 800);

    // Assert
    expect(engine.getDuckRatio()).toBe(0.15);
    expect(engine.getMasterVolume()).toBe(0.8);
    expect(masterGain.gain.value).toBe(0.8);
    expect(duckGain.gain.linearRampToValueAtTime).toHaveBeenCalledWith(0.15, 10.8);
  });

  it("exposes durationSeconds and remainingSeconds in DeckSummary[] without AudioBuffer", async () => {
    // Arrange
    const { createdSources, clock } = createMockAudioEnvironment();
    const engine = new AudioEngine();
    await engine.loadAudioBuffer(1, new ArrayBuffer(16), "song.mp3");
    engine.setCueIn(1, 5.0);

    const slots: DeckSlotConfig[] = [
      {
        id: 1,
        keymap: "1",
        label: "Bài Hát Khai Mạc",
        fileName: "song.mp3",
        filePath: null,
        fileUrl: null,
        audioBase64: null,
        durationSeconds: 180,
        cueInSeconds: 5.0,
        cueOutSeconds: 0,
        volume: 0.75,
        isMuted: false,
        isLooping: false,
        color: "blue",
        isPinnedToMiniDeck: false
      }
    ];

    // Act 1: Idle summary before playback
    const idleSummary = engine.getDeckSummaries(slots)[0];
    expect(idleSummary.durationSeconds).toBe(180);
    expect(idleSummary.remainingSeconds).toBe(175);
    expect("audioBuffer" in idleSummary).toBe(false);

    // Act 2: Start playing and advance clock by 30s
    const endedSlots: number[] = [];
    engine.subscribeTrackEnded((slotId) => endedSlots.push(slotId));
    engine.play(1, 0);
    clock.currentTime = 40.0; // started at 10.0s with 5s cueIn => currentTime = 35s, remaining = 145s

    const playingSummary = engine.getDeckSummaries(slots)[0];
    expect(playingSummary.status).toBe("playing");
    expect(playingSummary.durationSeconds).toBe(180);
    expect(playingSummary.remainingSeconds).toBe(145);

    // Act 3: Natural track end fires subscribeTrackEnded immediately
    createdSources[0].onended?.();
    expect(endedSlots).toEqual([1]);
    expect(engine.getSlotStatus(1)).toBe("idle");
  });
});

describe("Streamlined 1-Way EventLink Commands (play, restart, stop, duck, panic)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    eventLinkStore.resetForTests();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("executes audio.deck.command restart from cueInSeconds alongside play, stop, duck, and panic", async () => {
    // Arrange
    const { createdSources, clock } = createMockAudioEnvironment();
    const engine = new AudioEngine();
    await engine.loadAudioBuffer(3, new ArrayBuffer(16), "vocal_track.mp3");
    engine.setCueIn(3, 4.0);

    // Start playing slot #3 and advance clock to 50s
    dispatchIncomingEventLinkMessage(
      JSON.stringify({
        type: "audio.deck.command",
        action: "play",
        slotId: 3
      }),
      { engine, defaultFadeMs: 600 }
    );
    expect(engine.getSlotStatus(3)).toBe("playing");
    expect(createdSources[0].start).toHaveBeenCalledWith(0, 4.0);

    clock.currentTime = 50.0;

    // Act: Restart slot #3 atomically from cueInSeconds (4.0s)
    const restartResult = dispatchIncomingEventLinkMessage(
      JSON.stringify({
        type: "audio.deck.command",
        action: "restart",
        slotId: 3,
        fadeMs: 0
      }),
      { engine, defaultFadeMs: 600 }
    );

    // Assert: First source stopped immediately, second source started from cueInSeconds = 4.0s
    expect(restartResult).toEqual({
      kind: "deck_command_executed",
      action: "restart",
      slotId: 3
    });
    expect(createdSources[0].stop).toHaveBeenCalledTimes(1);
    expect(createdSources).toHaveLength(2);
    expect(createdSources[1].start).toHaveBeenCalledWith(0, 4.0);
    expect(engine.getSlotStatus(3)).toBe("playing");

    // Stop with fadeMs = 0
    dispatchIncomingEventLinkMessage(
      JSON.stringify({
        type: "audio.deck.command",
        action: "stop",
        slotId: 3,
        fadeMs: 0
      }),
      { engine, defaultFadeMs: 600 }
    );
    expect(engine.getSlotStatus(3)).toBe("idle");
  });

  it("rejects >64KB frames, includes durationSeconds in snapshot, and increments reconnectNonce", async () => {
    // Arrange
    createMockAudioEnvironment();
    const engine = new AudioEngine();
    await engine.loadAudioBuffer(2, new ArrayBuffer(16), "beat.mp3");

    const oversized = "x".repeat(MAX_PAYLOAD_BYTES + 64);
    const rejected = dispatchIncomingEventLinkMessage(oversized, {
      engine,
      defaultFadeMs: 1000
    });
    expect(rejected.kind).toBe("invalid");
    if (rejected.kind === "invalid") {
      expect(rejected.code).toBe("PAYLOAD_TOO_LARGE");
    }

    const snapshot = buildPlayMusicSnapshot({
      eventName: "Gala Âm Nhạc 2026",
      masterVolume: 0.9,
      slots: [
        {
          id: 2,
          keymap: "2",
          label: "Beat Ca Sĩ",
          fileName: "beat.mp3",
          filePath: null,
          fileUrl: null,
          audioBase64: null,
          durationSeconds: 180,
          cueInSeconds: 0,
          cueOutSeconds: 0,
          volume: 1.0,
          isMuted: false,
          isLooping: false,
          color: "purple",
          isPinnedToMiniDeck: false
        }
      ],
      engine
    });

    expect(snapshot.decks[0].durationSeconds).toBe(180);
    expect(snapshot.decks[0].remainingSeconds).toBe(180);

    expect(eventLinkStore.getState().reconnectNonce).toBe(0);
    eventLinkStore.triggerReconnect();
    expect(eventLinkStore.getState().reconnectNonce).toBe(1);
    expect(eventLinkStore.getState().transportStatus).toBe("connecting");
  });

  it("holds playback cleanly instead of advancing silently when browser suspends AudioContext, then resumes on unlock", async () => {
    // Arrange
    const { createdSources } = createMockAudioEnvironment();
    const origWin = globalThis.window as unknown as {
      AudioContext: new () => { state: string; resume(): Promise<void> };
    };
    let shouldAllowResume = false;
    class SuspendedAudioContext extends origWin.AudioContext {
      public override state = "suspended";
      public override async resume(): Promise<void> {
        if (shouldAllowResume) {
          this.state = "running";
        }
      }
    }
    vi.stubGlobal("window", { AudioContext: SuspendedAudioContext });

    const engine = new AudioEngine();
    await engine.loadAudioBuffer(1, new ArrayBuffer(16), "opening.mp3");

    // Act 1: Remote play arrives while AudioContext is suspended by browser
    engine.play(1, 0, { source: "remote" });
    await Promise.resolve();

    // Assert 1: Blocked flag raised, slot does NOT falsely run silently
    expect(engine.isAudioBlockedByBrowser()).toBe(true);
    expect(engine.getSlotStatus(1)).toBe("idle");
    expect(createdSources).toHaveLength(0);

    // Act 2: User clicks PlayMusic to unlock browser AudioContext
    shouldAllowResume = true;
    const unlocked = await engine.unlockAudio();

    // Assert 2: Unlocks cleanly and immediately plays the waiting slot
    expect(unlocked).toBe(true);
    expect(engine.isAudioBlockedByBrowser()).toBe(false);
    expect(engine.getSlotStatus(1)).toBe("playing");
    expect(createdSources).toHaveLength(1);
  });

  it("enforces hard-cut Cue Out playback duration, bounded [Cue In -> Cue Out] looping, and trackEnded emission", async () => {
    // Arrange
    const { createdSources } = createMockAudioEnvironment();
    const engine = new AudioEngine();
    await engine.loadAudioBuffer(1, new ArrayBuffer(16), "fanfare.mp3");
    engine.setCueIn(1, 5.0);
    engine.setCueOut(1, 35.0);

    const ended: number[] = [];
    engine.subscribeTrackEnded((id) => ended.push(id));

    // Act 1: One-shot hard cut stops cleanly at Cue Out (5s -> 35s => 30s play duration)
    engine.play(1, 0);
    expect(createdSources[0].start).toHaveBeenCalledWith(0, 5.0, 30.0);

    createdSources[0].onended?.();
    expect(ended).toEqual([1]);

    // Act 2: Looping mode sets hardware Web Audio loop bounds [5s -> 35s]
    engine.setLoop(1, true);
    engine.play(1, 0);
    expect(createdSources[1].loop).toBe(true);
    expect(createdSources[1].loopStart).toBe(5.0);
    expect(createdSources[1].loopEnd).toBe(35.0);
    expect(createdSources[1].start).toHaveBeenCalledWith(0, 5.0);
  });

  it("notifies active subscriber on removeChannel and preserves subscription for future loads", async () => {
    // Arrange
    createMockAudioEnvironment();
    const engine = new AudioEngine();
    const states: DeckRuntimeState[] = [];
    const unsubscribe = engine.subscribe(1, (s) => states.push(s));

    await engine.loadAudioBuffer(1, new ArrayBuffer(16), "first.mp3");
    expect(states[states.length - 1]).toMatchObject({
      hasAudio: true,
      durationSeconds: 180
    });

    // Act 1: removeChannel notifies mounted DeckCard subscriber immediately
    engine.removeChannel(1);
    expect(states[states.length - 1]).toMatchObject({
      id: 1,
      hasAudio: false,
      status: "idle",
      durationSeconds: 0,
      currentTime: 0,
      remainingTime: 0
    });

    // Act 2: Loading a new file into the same slot still notifies the preserved subscriber
    await engine.loadAudioBuffer(1, new ArrayBuffer(16), "second.mp3");
    expect(states[states.length - 1]).toMatchObject({
      id: 1,
      hasAudio: true,
      durationSeconds: 180
    });

    unsubscribe();
  });
});
