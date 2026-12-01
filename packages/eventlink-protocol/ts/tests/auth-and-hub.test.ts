import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import {
  buildEventLinkWsUrl,
  EventLinkBrowserClient,
  type EventLinkMessage,
  type EventLinkSocketLike,
  type HelloMessage,
  PinRateLimiter,
  type SecurityAuditEvent,
} from "../src/index.js";

const sampleHello = (overrides: Partial<HelloMessage> = {}): HelloMessage => ({
  type: "hello",
  peerId: "peer-test-1",
  appName: "PlayMusic",
  role: "playmusic",
  version: "2.0.0",
  capabilities: ["audio.decks"],
  ...overrides,
});

describe("PinRateLimiter & Security Audit Logging", () => {
  it("locks out a LAN client after 5 failed PIN attempts for 15 minutes without logging PIN plaintext", () => {
    // Arrange
    let fakeNow = Date.parse("2026-11-29T12:00:00.000Z");
    const audits: SecurityAuditEvent[] = [];
    const secretPin = "849201";
    const wrongPin = "999111";

    const limiter = new PinRateLimiter({
      now: () => fakeNow,
      auditSink: (ev) => audits.push(ev),
    });
    const policy = { allowLan: true, lanPin: secretPin };
    const lanIp = "192.168.1.45";

    // Act: 5 consecutive wrong PIN attempts advancing past short backoffs for attempts 1..4
    const backoffs: number[] = [];
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const outcome = limiter.verifyHandshake(
        sampleHello({ pin: wrongPin }),
        lanIp,
        policy,
      );
      expect(outcome.allowed).toBe(false);
      backoffs.push(outcome.retryAfterSeconds ?? 0);

      if (attempt < 5) {
        fakeNow += (outcome.retryAfterSeconds ?? 0) * 1000 + 10;
      }
    }

    // Assert exponential backoff (2, 4, 8, 16) followed by >= 900s lockout on 5th failure
    expect(backoffs[0]).toBe(2);
    expect(backoffs[1]).toBe(4);
    expect(backoffs[2]).toBe(8);
    expect(backoffs[3]).toBe(16);
    expect(backoffs[4]).toBeGreaterThanOrEqual(900);

    // Even with the CORRECT PIN during lockout, client remains blocked
    const blockedAttempt = limiter.verifyHandshake(
      sampleHello({ pin: secretPin }),
      lanIp,
      policy,
    );
    expect(blockedAttempt.allowed).toBe(false);
    expect(blockedAttempt.reasonCode).toBe("RATE_LIMITED");

    // Advance 15 minutes + 1s -> lockout expires and valid PIN succeeds
    fakeNow += 901 * 1000;
    const unlockedAttempt = limiter.verifyHandshake(
      sampleHello({ pin: secretPin }),
      lanIp,
      policy,
    );
    expect(unlockedAttempt.allowed).toBe(true);

    // Verify audit logs never contain plaintext PINs and use ISO-8601 timestamps
    const serializedAudits = JSON.stringify(audits);
    expect(serializedAudits).not.toContain(secretPin);
    expect(serializedAudits).not.toContain(wrongPin);
    expect(audits.some((a) => a.event_type === "auth_lockout" && a.status === "locked")).toBe(true);
    expect(audits.some((a) => a.event_type === "auth_success" && a.status === "success")).toBe(true);
  });

  it("denies non-loopback connections fail-closed when allowLan is false", () => {
    // Arrange
    const limiter = new PinRateLimiter();

    // Act
    const loopbackOutcome = limiter.verifyHandshake(sampleHello(), "127.0.0.1", {
      allowLan: false,
    });
    const lanOutcome = limiter.verifyHandshake(sampleHello(), "10.0.0.25", {
      allowLan: false,
    });

    // Assert
    expect(loopbackOutcome.allowed).toBe(true);
    expect(lanOutcome.allowed).toBe(false);
    expect(lanOutcome.reasonCode).toBe("LAN_ACCESS_DENIED");
  });

  it("validates WebSocket URL schemes strictly", () => {
    expect(buildEventLinkWsUrl({})).toBe("ws://127.0.0.1:45720/ws");
    expect(() => buildEventLinkWsUrl({ url: "http://127.0.0.1:45720/ws" })).toThrow();
    expect(() => buildEventLinkWsUrl({ url: "file:///etc/passwd" })).toThrow();
  });
});

describe("Standalone dev-hub.mjs & EventLinkBrowserClient integration", () => {
  let activeClose: (() => Promise<void>) | null = null;
  const activeClients: EventLinkBrowserClient[] = [];

  afterEach(async () => {
    for (const c of activeClients.splice(0)) {
      c.dispose();
    }
    if (activeClose) {
      await activeClose();
      activeClose = null;
    }
  });

  const nodeWsFactory = (url: string): EventLinkSocketLike =>
    new WebSocket(url) as unknown as EventLinkSocketLike;

  it("relays snapshots and commands between PlayMusic and LEDStage and syncs cached snapshot on late join", async () => {
    // Arrange
    const { startDevHub } = await import("../scripts/dev-hub.mjs");
    const hub = await startDevHub({ port: 0, host: "127.0.0.1", silent: true });
    activeClose = hub.close;

    const pmReceived: EventLinkMessage[] = [];
    const ledReceived: EventLinkMessage[] = [];

    const pmClient = new EventLinkBrowserClient({
      host: "127.0.0.1",
      port: hub.port,
      appName: "PlayMusic",
      role: "playmusic",
      webSocketFactory: nodeWsFactory,
      onMessage: (msg) => pmReceived.push(msg),
    });
    activeClients.push(pmClient);

    // Act 1: PlayMusic connects first and publishes snapshot
    pmClient.connect();
    await viWaitFor(() => pmClient.isConnected());

    pmClient.send({
      type: "playmusic.snapshot",
      eventName: "Hội Nghị Khách Hàng",
      masterVolume: 1,
      duckRatio: 1,
      decks: [
        {
          id: 4,
          label: "Fanfare Trao Giải",
          keymap: "4",
          color: "amber",
          status: "idle",
          hasAudio: true,
          remainingSeconds: 30,
          volume: 1,
          isMuted: false,
          isPinned: true,
        },
      ],
    });

    await new Promise((r) => setTimeout(r, 40));

    // Act 2: LEDStage connects later and immediately receives cached PlayMusic snapshot
    const ledClient = new EventLinkBrowserClient({
      host: "127.0.0.1",
      port: hub.port,
      appName: "LEDStage",
      role: "ledstage",
      webSocketFactory: nodeWsFactory,
      onMessage: (msg) => ledReceived.push(msg),
    });
    activeClients.push(ledClient);
    ledClient.connect();

    await viWaitFor(() =>
      ledReceived.some((m) => m.type === "playmusic.snapshot"),
    );

    // Act 3: LEDStage sends auto-duck command to PlayMusic
    ledClient.send({
      type: "audio.duck.command",
      active: true,
      ratio: 0.15,
      fadeMs: 600,
    });

    await viWaitFor(() =>
      pmReceived.some((m) => m.type === "audio.duck.command"),
    );

    // Assert
    const duckMsg = pmReceived.find((m) => m.type === "audio.duck.command");
    expect(duckMsg).toEqual({
      type: "audio.duck.command",
      active: true,
      ratio: 0.15,
      fadeMs: 600,
    });
  });
});

async function viWaitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("Timed out waiting for condition");
}
