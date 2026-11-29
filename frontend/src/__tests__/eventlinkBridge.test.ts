import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { MAX_PAYLOAD_BYTES } from "@event-suite/protocol";
import { EventPresetSchema, type DeckSlotConfig } from "../types";
import { AudioEngine } from "../features/audio/audioEngine";
import {
  buildLinkedLedCommand,
  buildPlayMusicSnapshot,
  dispatchIncomingEventLinkMessage
} from "../features/eventlink/eventlinkDispatcher";
import { sanitizeEventLinkHost } from "../features/eventlink/eventlinkStore";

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
  onended: (() => void) | null;
  connect: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
}

function createMockAudioEnvironment() {
  const createdGains: MockGainNode[] = [];
  const createdSources: MockBufferSourceNode[] = [];

  class FakeAudioContext {
    public currentTime = 10.0;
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
        duration: 42.5,
        length: 42500,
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

  return { createdGains, createdSources };
}

describe("PlayMusic v2.0.0 Preset Backward Compatibility & EventLink Schema", () => {
  it("parses legacy PlayMusic v2.0.0 preset JSON without linkedLedAction or isPinnedToMiniDeck", () => {
    // Arrange: Exact legacy preset shape exported from PlayMusic v2.0.0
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
        },
        {
          id: 2,
          keymap: "2",
          label: "Nhạc Trao Giải",
          fileName: "fanfare.wav",
          filePath: null,
          fileUrl: null,
          durationSeconds: 34.0,
          cueInSeconds: 0,
          volume: 1.0,
          isMuted: false,
          isLooping: false,
          color: "amber"
        }
      ]
    };

    // Act
    const parsed = EventPresetSchema.parse(legacyPresetJson);

    // Assert
    expect(parsed.eventName).toBe("Lễ Tổng Kết Cuối Năm 2025");
    expect(parsed.masterVolume).toBe(0.85);
    expect(parsed.playlistSlotIds).toEqual([]);
    expect(parsed.playlistLoop).toBe(true);
    expect(parsed.slots).toHaveLength(2);
    expect(parsed.slots[0].linkedLedAction).toBeUndefined();
    expect(parsed.slots[0].isPinnedToMiniDeck).toBe(false);
    expect(parsed.slots[1].color).toBe("amber");
  });

  it("parses extended EventLink slot fields (linkedLedAction & isPinnedToMiniDeck)", () => {
    // Arrange
    const modernPresetJson = {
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
    const parsed = EventPresetSchema.parse(modernPresetJson);

    // Assert
    expect(parsed.slots[0].isPinnedToMiniDeck).toBe(true);
    expect(parsed.slots[0].linkedLedAction).toEqual({
      target: "trigger",
      targetId: "fireworks_overlay",
      mode: "activate"
    });
  });
});

describe("AudioEngine Ducking & Lightweight Deck Summaries", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("ramps duckGain smoothly via linearRampToValueAtTime without mutating masterVolume", () => {
    // Arrange
    const { createdGains } = createMockAudioEnvironment();
    const engine = new AudioEngine();
    engine.getChannel(1); // Initializes AudioContext: createdGains[0]=masterGain, createdGains[1]=duckGain
    engine.setMasterVolume(0.8);

    const masterGain = createdGains[0];
    const duckGain = createdGains[1];

    // Act
    engine.setDuckRatio(0.15, 800);

    // Assert
    expect(engine.getDuckRatio()).toBe(0.15);
    expect(engine.getMasterVolume()).toBe(0.8);
    expect(masterGain.gain.value).toBe(0.8);
    expect(duckGain.gain.cancelScheduledValues).toHaveBeenCalledWith(10.0);
    expect(duckGain.gain.linearRampToValueAtTime).toHaveBeenCalledWith(0.15, 10.8);
    expect(masterGain.connect).toHaveBeenCalledWith(duckGain);
  });

  it("clamps out-of-range duck ratios and returns lightweight DeckSummary[] without AudioBuffer", async () => {
    // Arrange
    createMockAudioEnvironment();
    const engine = new AudioEngine();
    await engine.loadAudioBuffer(1, new ArrayBuffer(16), "intro.mp3");
    engine.setCueIn(1, 2.5);
    engine.setDuckRatio(-0.5, 0);
    expect(engine.getDuckRatio()).toBe(0);
    engine.setDuckRatio(2.5, 0);
    expect(engine.getDuckRatio()).toBe(1);

    const slots: DeckSlotConfig[] = [
      {
        id: 1,
        keymap: "1",
        label: "Nhạc Nền Khai Mạc",
        fileName: "intro.mp3",
        filePath: null,
        fileUrl: null,
        audioBase64: null,
        durationSeconds: 42.5,
        cueInSeconds: 2.5,
        volume: 0.75,
        isMuted: false,
        isLooping: false,
        color: "blue",
        isPinnedToMiniDeck: true
      }
    ];

    // Act
    const summaries = engine.getDeckSummaries(slots);

    // Assert
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toEqual({
      id: 1,
      label: "Nhạc Nền Khai Mạc",
      keymap: "1",
      color: "blue",
      status: "idle",
      hasAudio: true,
      remainingSeconds: 40,
      volume: 0.75,
      isMuted: false,
      isPinned: true
    });
    expect("audioBuffer" in summaries[0]).toBe(false);
  });
});

describe("EventLink Command Handling & Outgoing Linked LED Actions", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("executes audio.deck.command, audio.duck.command, and audio.panic.command safely", async () => {
    // Arrange
    createMockAudioEnvironment();
    const engine = new AudioEngine();
    await engine.loadAudioBuffer(4, new ArrayBuffer(16), "tvc.mp3");

    const startedSources: Array<{ slotId: number; source: string }> = [];
    engine.subscribeSlotStarted((slotId, source) => {
      startedSources.push({ slotId, source });
    });

    const onRemotePanic = vi.fn();

    // Act 1: Remote play deck #4
    const playOutcome = dispatchIncomingEventLinkMessage(
      JSON.stringify({
        type: "audio.deck.command",
        action: "play",
        slotId: 4,
        fadeMs: 500
      }),
      { engine, defaultFadeMs: 1000, onRemotePanic }
    );

    // Assert 1: Plays as remote source (preventing outgoing LED feedback loop)
    expect(playOutcome).toEqual({
      kind: "deck_command_executed",
      action: "play",
      slotId: 4
    });
    expect(engine.getSlotStatus(4)).toBe("playing");
    expect(startedSources).toEqual([{ slotId: 4, source: "remote" }]);

    // Act 2: Auto-duck active & release
    const duckOutcome = dispatchIncomingEventLinkMessage(
      JSON.stringify({
        type: "audio.duck.command",
        active: true,
        ratio: 0.2,
        fadeMs: 600
      }),
      { engine, defaultFadeMs: 1000 }
    );
    expect(duckOutcome).toEqual({
      kind: "duck_updated",
      duckRatio: 0.2,
      fadeMs: 600
    });

    const releaseOutcome = dispatchIncomingEventLinkMessage(
      JSON.stringify({
        type: "audio.duck.command",
        active: false,
        ratio: 0.2,
        fadeMs: 500
      }),
      { engine, defaultFadeMs: 1000 }
    );
    expect(releaseOutcome).toEqual({
      kind: "duck_updated",
      duckRatio: 1.0,
      fadeMs: 500
    });

    // Act 3: Panic command stops active playback and disarms playlist
    const panicOutcome = dispatchIncomingEventLinkMessage(
      JSON.stringify({
        type: "audio.panic.command",
        fadeMs: 0
      }),
      { engine, defaultFadeMs: 1000, onRemotePanic }
    );
    expect(panicOutcome).toEqual({ kind: "panic_executed", fadeMs: 0 });
    expect(onRemotePanic).toHaveBeenCalledTimes(1);
    expect(engine.getSlotStatus(4)).toBe("idle");
  });

  it("rejects oversized (>64KB) frames and builds outgoing LED commands accurately", () => {
    // Arrange
    const engine = new AudioEngine();
    const oversizedPayload = "x".repeat(MAX_PAYLOAD_BYTES + 128);

    // Act & Assert: 64KB frame rejection
    const rejected = dispatchIncomingEventLinkMessage(oversizedPayload, {
      engine,
      defaultFadeMs: 1000
    });
    expect(rejected.kind).toBe("invalid");
    if (rejected.kind === "invalid") {
      expect(rejected.code).toBe("PAYLOAD_TOO_LARGE");
    }

    // Outgoing linked LED commands
    expect(
      buildLinkedLedCommand(
        { target: "cue", targetId: null, mode: "activate" },
        null
      )
    ).toEqual({ type: "led.cue.command", action: "go" });

    expect(
      buildLinkedLedCommand(
        { target: "cue", targetId: "cue-award-1", mode: "activate" },
        null
      )
    ).toEqual({
      type: "led.cue.command",
      action: "jump",
      cueId: "cue-award-1"
    });

    expect(
      buildLinkedLedCommand(
        { target: "trigger", targetId: "logo", mode: "toggle" },
        null
      )
    ).toEqual({
      type: "led.trigger.command",
      triggerId: "logo",
      mode: "toggle"
    });

    expect(
      buildLinkedLedCommand(
        { target: "blackout", targetId: null, mode: "activate" },
        null
      )
    ).toEqual({
      type: "led.blackout.command",
      active: true
    });

    // Snapshot builder & host sanitizer
    const snapshot = buildPlayMusicSnapshot({
      eventName: "Đêm Gala Vinh Danh",
      masterVolume: 0.9,
      slots: [],
      engine
    });
    expect(snapshot.type).toBe("playmusic.snapshot");
    expect(snapshot.eventName).toBe("Đêm Gala Vinh Danh");
    expect(sanitizeEventLinkHost("ws://192.168.1.99:45720/ws")).toBe(
      "192.168.1.99"
    );
    expect(sanitizeEventLinkHost("file:///etc/hosts")).toBe("127.0.0.1");
  });
});
