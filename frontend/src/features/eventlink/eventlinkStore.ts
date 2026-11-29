import { useSyncExternalStore } from "react";
import { z } from "zod";
import {
  DEFAULT_EVENTLINK_HOST,
  DEFAULT_EVENTLINK_PORT,
  DEFAULT_EVENTLINK_WS_PATH,
  type EventLinkMessage,
  type LedStageSnapshotMessage
} from "@event-suite/protocol";
import { logger } from "../../utils/logger";

const STORAGE_KEY_EVENTLINK_CONFIG = "playmusic_eventlink_config";
const SAFE_HOST_PATTERN = /^[a-zA-Z0-9.-]+$/;

export type EventLinkConnectionMode = "local" | "lan";
export type EventLinkTransportStatus =
  | "disconnected"
  | "connecting"
  | "connected"
  | "auth_failed";

export interface EventLinkConnectionConfig {
  enabled: boolean;
  mode: EventLinkConnectionMode;
  host: string;
  port: number;
  pin: string;
}

export interface EventLinkBridgeState {
  transportStatus: EventLinkTransportStatus;
  authError: string | null;
  ledStageConnected: boolean;
  ledStageSnapshot: LedStageSnapshotMessage | null;
  duckRatio: number;
  config: EventLinkConnectionConfig;
}

const PersistedEventLinkConfigSchema = z.object({
  enabled: z.boolean().default(true),
  mode: z.enum(["local", "lan"]).default("local"),
  host: z.string().min(1).max(255).default(DEFAULT_EVENTLINK_HOST),
  port: z.number().int().min(1).max(65535).default(DEFAULT_EVENTLINK_PORT)
});

export function sanitizeEventLinkHost(rawHost: string): string {
  const trimmed = rawHost
    .trim()
    .replace(/^(wss?|https?):\/\//i, "")
    .replace(/\/.*$/, "")
    .replace(/:\d+$/, "");
  if (!trimmed || !SAFE_HOST_PATTERN.test(trimmed)) {
    return DEFAULT_EVENTLINK_HOST;
  }
  return trimmed;
}

export function buildEventLinkWsUrl(config: EventLinkConnectionConfig): string {
  const targetHost =
    config.mode === "local"
      ? DEFAULT_EVENTLINK_HOST
      : sanitizeEventLinkHost(config.host);
  const targetPort =
    Number.isInteger(config.port) && config.port >= 1 && config.port <= 65535
      ? config.port
      : DEFAULT_EVENTLINK_PORT;
  return `ws://${targetHost}:${targetPort}${DEFAULT_EVENTLINK_WS_PATH}`;
}

function loadInitialConfig(): EventLinkConnectionConfig {
  try {
    if (typeof localStorage !== "undefined") {
      const raw = localStorage.getItem(STORAGE_KEY_EVENTLINK_CONFIG);
      if (raw) {
        const parsed = PersistedEventLinkConfigSchema.safeParse(JSON.parse(raw));
        if (parsed.success) {
          return {
            enabled: parsed.data.enabled,
            mode: parsed.data.mode,
            host: sanitizeEventLinkHost(parsed.data.host),
            port: parsed.data.port,
            pin: ""
          };
        }
      }
    }
  } catch {
    // Ignore storage read errors
  }
  return {
    enabled: true,
    mode: "local",
    host: DEFAULT_EVENTLINK_HOST,
    port: DEFAULT_EVENTLINK_PORT,
    pin: ""
  };
}

function persistConfig(config: EventLinkConnectionConfig): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(
        STORAGE_KEY_EVENTLINK_CONFIG,
        JSON.stringify({
          enabled: config.enabled,
          mode: config.mode,
          host: config.host,
          port: config.port
        })
      );
    }
  } catch {
    // Ignore storage write errors
  }
}

class EventLinkStore {
  private state: EventLinkBridgeState = {
    transportStatus: "disconnected",
    authError: null,
    ledStageConnected: false,
    ledStageSnapshot: null,
    duckRatio: 1.0,
    config: loadInitialConfig()
  };

  private listeners = new Set<() => void>();
  private commandSender: ((message: EventLinkMessage) => void) | null = null;

  public getState = (): EventLinkBridgeState => this.state;

  public subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  public setState(partial: Partial<EventLinkBridgeState>): void {
    this.state = { ...this.state, ...partial };
    this.listeners.forEach((listener) => listener());
  }

  public updateConfig(patch: Partial<EventLinkConnectionConfig>): void {
    const nextHost =
      patch.host !== undefined
        ? sanitizeEventLinkHost(patch.host)
        : this.state.config.host;
    const rawPort = patch.port ?? this.state.config.port;
    const nextPort =
      Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535
        ? rawPort
        : DEFAULT_EVENTLINK_PORT;
    const nextPin = (patch.pin ?? this.state.config.pin).trim().slice(0, 32);

    const nextConfig: EventLinkConnectionConfig = {
      enabled: patch.enabled ?? this.state.config.enabled,
      mode: patch.mode ?? this.state.config.mode,
      host: nextHost,
      port: nextPort,
      pin: nextPin
    };

    persistConfig(nextConfig);
    this.setState({
      config: nextConfig,
      authError: null
    });
  }

  public setCommandSender(sender: ((message: EventLinkMessage) => void) | null): void {
    this.commandSender = sender;
  }

  public sendCommand(message: EventLinkMessage): void {
    if (!this.commandSender) {
      logger.warn("EventLink command dropped because bridge is not active", {
        type: message.type
      });
      return;
    }
    this.commandSender(message);
  }

  public resetForTests(): void {
    this.commandSender = null;
    this.state = {
      transportStatus: "disconnected",
      authError: null,
      ledStageConnected: false,
      ledStageSnapshot: null,
      duckRatio: 1.0,
      config: {
        enabled: true,
        mode: "local",
        host: DEFAULT_EVENTLINK_HOST,
        port: DEFAULT_EVENTLINK_PORT,
        pin: ""
      }
    };
    this.listeners.forEach((listener) => listener());
  }
}

export const eventLinkStore = new EventLinkStore();

export function useEventLinkState(): EventLinkBridgeState {
  return useSyncExternalStore(
    eventLinkStore.subscribe,
    eventLinkStore.getState,
    eventLinkStore.getState
  );
}
