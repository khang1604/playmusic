import { useEffect, useRef } from "react";
import {
  DEFAULT_EVENTLINK_HOST,
  EVENTLINK_PROTOCOL_VERSION,
  EventLinkBrowserClient,
  encodeEventLinkFrame,
  type EventLinkMessage
} from "@event-suite/protocol";
import { audioEngine } from "../audio/audioEngine";
import type { DeckSlotConfig } from "../../types";
import { logger } from "../../utils/logger";
import { eventLinkStore, useEventLinkState } from "./eventlinkStore";
import {
  buildLinkedLedCommand,
  buildPlayMusicSnapshot,
  dispatchIncomingEventLinkMessage
} from "./eventlinkDispatcher";

const SNAPSHOT_THROTTLE_MS = 120;
const SNAPSHOT_HEARTBEAT_MS = 3000;
const PLAYMUSIC_CAPABILITIES = ["audio.decks", "audio.duck", "audio.panic"];

function createPeerId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `playmusic-${crypto.randomUUID().slice(0, 8)}`;
  }
  return `playmusic-${Math.random().toString(36).slice(2, 10)}`;
}

function isTauriRuntime(): boolean {
  return (
    typeof window !== "undefined" &&
    Boolean(
      (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__
    )
  );
}

export interface UseEventLinkBridgeParams {
  eventName: string;
  masterVolume: number;
  fadeDurationMs: number;
  slots: readonly DeckSlotConfig[];
  onRemotePlayTrigger?: (slotId: number) => void;
  onRemoteStopTrigger?: (slotId: number) => void;
  onRemotePanic?: () => void;
}

export function useEventLinkBridge({
  eventName,
  masterVolume,
  fadeDurationMs,
  slots,
  onRemotePlayTrigger,
  onRemoteStopTrigger,
  onRemotePanic
}: UseEventLinkBridgeParams): void {
  const { config } = useEventLinkState();
  const peerIdRef = useRef<string>(createPeerId());
  const eventNameRef = useRef(eventName);
  eventNameRef.current = eventName;
  const masterVolumeRef = useRef(masterVolume);
  masterVolumeRef.current = masterVolume;
  const fadeDurationRef = useRef(fadeDurationMs);
  fadeDurationRef.current = fadeDurationMs;
  const slotsRef = useRef(slots);
  slotsRef.current = slots;

  const callbacksRef = useRef({
    onRemotePlayTrigger,
    onRemoteStopTrigger,
    onRemotePanic
  });
  callbacksRef.current = {
    onRemotePlayTrigger,
    onRemoteStopTrigger,
    onRemotePanic
  };

  const publishNowRef = useRef<() => void>(() => {});
  const lastPublishAtRef = useRef<number>(0);
  const throttleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const scheduleSnapshotPublish = (immediate = false) => {
    if (immediate) {
      if (throttleTimerRef.current) {
        clearTimeout(throttleTimerRef.current);
        throttleTimerRef.current = null;
      }
      lastPublishAtRef.current = Date.now();
      publishNowRef.current();
      return;
    }

    const elapsed = Date.now() - lastPublishAtRef.current;
    if (elapsed >= SNAPSHOT_THROTTLE_MS && !throttleTimerRef.current) {
      lastPublishAtRef.current = Date.now();
      publishNowRef.current();
      return;
    }

    if (!throttleTimerRef.current) {
      const waitMs = Math.max(20, SNAPSHOT_THROTTLE_MS - elapsed);
      throttleTimerRef.current = setTimeout(() => {
        throttleTimerRef.current = null;
        lastPublishAtRef.current = Date.now();
        publishNowRef.current();
      }, waitMs);
    }
  };

  useEffect(() => {
    scheduleSnapshotPublish(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slots, eventName, masterVolume]);

  useEffect(() => {
    const unsubEngine = audioEngine.subscribeEngineChange(() => {
      const nextDuck = audioEngine.getDuckRatio();
      if (Math.abs(eventLinkStore.getState().duckRatio - nextDuck) > 0.001) {
        eventLinkStore.setState({ duckRatio: nextDuck });
      }
      scheduleSnapshotPublish(false);
    });

    const unsubSlotStarted = audioEngine.subscribeSlotStarted((slotId, source) => {
      scheduleSnapshotPublish(true);
      if (source !== "local") return;

      const slot = slotsRef.current.find((item) => item.id === slotId);
      if (!slot?.linkedLedAction) return;

      const command = buildLinkedLedCommand(
        slot.linkedLedAction,
        eventLinkStore.getState().ledStageSnapshot
      );
      if (command) {
        eventLinkStore.sendCommand(command);
        logger.info(`Sent linked LED command for slot #${slotId}`, {
          type: command.type
        });
      }
    });

    return () => {
      unsubEngine();
      unsubSlotStarted();
      if (throttleTimerRef.current) {
        clearTimeout(throttleTimerRef.current);
        throttleTimerRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!config.enabled) {
      eventLinkStore.setCommandSender(null);
      eventLinkStore.setState({
        transportStatus: "disconnected",
        ledStageConnected: false,
        ledStageSnapshot: null
      });
      return;
    }

    let disposed = false;
    let browserClient: EventLinkBrowserClient | null = null;
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    let tauriUnlisten: (() => void) | null = null;
    let hadLedStageSnapshot = false;

    const handleIncomingPayload = (rawFrame: unknown) => {
      if (disposed) return;
      const result = dispatchIncomingEventLinkMessage(rawFrame, {
        engine: audioEngine,
        defaultFadeMs: fadeDurationRef.current,
        selfPeerId: peerIdRef.current,
        onRemotePlayTrigger: callbacksRef.current.onRemotePlayTrigger,
        onRemoteStopTrigger: callbacksRef.current.onRemoteStopTrigger,
        onRemotePanic: callbacksRef.current.onRemotePanic
      });

      if (result.kind === "auth_result") {
        if (result.success) {
          eventLinkStore.setState({
            transportStatus: "connected",
            authError: null
          });
          scheduleSnapshotPublish(true);
        } else {
          eventLinkStore.setState({
            transportStatus: "auth_failed",
            authError: result.message || "Sai mã PIN kết nối mạng LAN",
            ledStageConnected: false,
            ledStageSnapshot: null
          });
        }
        return;
      }

      if (result.kind === "peer_hello" && result.role === "ledstage") {
        eventLinkStore.setState({ ledStageConnected: true });
        scheduleSnapshotPublish(true);
        return;
      }

      if (result.kind === "ledstage_snapshot") {
        const isFirstSnapshot = !hadLedStageSnapshot;
        hadLedStageSnapshot = true;
        eventLinkStore.setState({
          transportStatus: "connected",
          authError: null,
          ledStageConnected: true,
          ledStageSnapshot: result.snapshot
        });
        if (isFirstSnapshot) {
          scheduleSnapshotPublish(true);
        }
        return;
      }

      if (result.kind === "duck_updated") {
        eventLinkStore.setState({ duckRatio: result.duckRatio });
        scheduleSnapshotPublish(true);
        return;
      }

      if (
        result.kind === "deck_command_executed" ||
        result.kind === "panic_executed"
      ) {
        scheduleSnapshotPublish(true);
      }
    };

    const startWebSocketClient = () => {
      const targetHost =
        config.mode === "local" ? DEFAULT_EVENTLINK_HOST : config.host;
      browserClient = new EventLinkBrowserClient({
        peerId: peerIdRef.current,
        appName: "PlayMusic Studio",
        role: "playmusic",
        version: EVENTLINK_PROTOCOL_VERSION,
        capabilities: PLAYMUSIC_CAPABILITIES,
        host: targetHost,
        port: config.port,
        pin: config.mode === "lan" && config.pin ? config.pin : undefined,
        autoReconnect: true,
        onMessage: (message) => handleIncomingPayload(message),
        onStateChange: (connState, detail) => {
          if (disposed) return;
          if (connState === "connected") {
            eventLinkStore.setState({
              transportStatus: "connected",
              authError: null
            });
            scheduleSnapshotPublish(true);
          } else if (connState === "locked") {
            hadLedStageSnapshot = false;
            eventLinkStore.setState({
              transportStatus: "auth_failed",
              authError: detail || "Đã khóa tạm thời do nhập sai mã PIN quá số lần quy định",
              ledStageConnected: false,
              ledStageSnapshot: null
            });
          } else if (connState === "connecting" || connState === "authenticating") {
            eventLinkStore.setState({ transportStatus: "connecting" });
          } else if (connState === "disconnected") {
            hadLedStageSnapshot = false;
            const prevStatus = eventLinkStore.getState().transportStatus;
            eventLinkStore.setState({
              transportStatus:
                prevStatus === "auth_failed" ? "auth_failed" : "disconnected",
              ledStageConnected: false,
              ledStageSnapshot: null
            });
          }
        }
      });

      const sendViaClient = (message: EventLinkMessage) => {
        browserClient?.send(message);
      };

      eventLinkStore.setCommandSender(sendViaClient);
      publishNowRef.current = () => {
        if (!browserClient?.isConnected()) return;
        const snapshot = buildPlayMusicSnapshot({
          eventName: eventNameRef.current,
          masterVolume: masterVolumeRef.current,
          slots: slotsRef.current,
          engine: audioEngine
        });
        browserClient.send(snapshot);
      };

      browserClient.connect();
      heartbeatTimer = setInterval(() => {
        if (!disposed && browserClient?.isConnected()) {
          publishNowRef.current();
        }
      }, SNAPSHOT_HEARTBEAT_MS);
    };

    const startTauriOrFallback = async () => {
      if (!isTauriRuntime()) {
        startWebSocketClient();
        return;
      }

      try {
        const [{ invoke }, { listen }] = await Promise.all([
          import("@tauri-apps/api/core"),
          import("@tauri-apps/api/event")
        ]);

        if (disposed) return;

        tauriUnlisten = await listen<unknown>("eventlink://message", (event) => {
          handleIncomingPayload(event.payload);
        });

        await invoke("configure_eventlink", {
          config: {
            enabled: config.enabled,
            mode: config.mode,
            host: config.mode === "local" ? DEFAULT_EVENTLINK_HOST : config.host,
            port: config.port,
            pin: config.mode === "lan" && config.pin ? config.pin : null
          }
        });

        const sendOverTauri = (message: EventLinkMessage) => {
          const encoded = encodeEventLinkFrame(message);
          if (!encoded.success) {
            logger.warn("Blocked outgoing Tauri EventLink message", encoded.error);
            return;
          }
          void invoke("send_eventlink_message", { message }).catch((err) => {
            logger.debug("send_eventlink_message invoke error", err);
          });
        };

        eventLinkStore.setCommandSender(sendOverTauri);
        publishNowRef.current = () => {
          const snapshot = buildPlayMusicSnapshot({
            eventName: eventNameRef.current,
            masterVolume: masterVolumeRef.current,
            slots: slotsRef.current,
            engine: audioEngine
          });
          sendOverTauri(snapshot);
        };

        eventLinkStore.setState({
          transportStatus: "connected",
          authError: null
        });
        scheduleSnapshotPublish(true);

        heartbeatTimer = setInterval(() => {
          if (!disposed) {
            publishNowRef.current();
          }
        }, SNAPSHOT_HEARTBEAT_MS);
      } catch (err) {
        logger.warn(
          "Tauri EventLink bridge unavailable, falling back to WebSocket client",
          err
        );
        tauriUnlisten?.();
        tauriUnlisten = null;
        if (!disposed) {
          startWebSocketClient();
        }
      }
    };

    void startTauriOrFallback();

    return () => {
      disposed = true;
      eventLinkStore.setCommandSender(null);
      publishNowRef.current = () => {};
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      tauriUnlisten?.();
      browserClient?.dispose();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [config.enabled, config.mode, config.host, config.port, config.pin]);
}
