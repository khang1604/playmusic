import type { AppRole } from "./capabilities.js";
import {
  DEFAULT_EVENTLINK_HOST,
  DEFAULT_EVENTLINK_PORT,
  DEFAULT_EVENTLINK_WS_PATH,
  DEFAULT_RECONNECT_BASE_MS,
  DEFAULT_RECONNECT_MAX_MS,
  EVENTLINK_PROTOCOL_VERSION,
  MAX_PENDING_OUTBOX_MESSAGES,
} from "./constants.js";
import {
  type AuthResultMessage,
  encodeEventLinkFrame,
  type EventLinkMessage,
  parseEventLinkFrame,
} from "./messages.js";

export type EventLinkConnectionState =
  | "disconnected"
  | "connecting"
  | "authenticating"
  | "connected"
  | "locked";

export interface EventLinkSocketLike {
  readonly readyState: number;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export type EventLinkSocketFactory = (url: string) => EventLinkSocketLike;
export type EventLinkMessageListener = (message: EventLinkMessage) => void;
export type EventLinkStateListener = (state: EventLinkConnectionState, detail?: string) => void;
export type EventLinkErrorListener = (code: string, message: string) => void;

export interface EventLinkBrowserClientOptions {
  url?: string;
  host?: string;
  port?: number;
  path?: string;
  secure?: boolean;
  peerId?: string;
  appName: string;
  role: AppRole;
  version?: string;
  capabilities?: string[];
  pin?: string;
  token?: string;
  autoReconnect?: boolean;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  webSocketFactory?: EventLinkSocketFactory;
  onMessage?: EventLinkMessageListener;
  onStateChange?: EventLinkStateListener;
  onError?: EventLinkErrorListener;
}

const WS_OPEN_READY_STATE = 1;

function createPeerId(role: AppRole): string {
  const randomPart =
    typeof globalThis.crypto?.randomUUID === "function"
      ? globalThis.crypto.randomUUID().slice(0, 8)
      : Math.random().toString(36).slice(2, 10);
  return `${role}-${randomPart}`;
}

/**
 * Builds and validates a safe ws:// or wss:// EventLink endpoint URL.
 */
export function buildEventLinkWsUrl(options: {
  url?: string;
  host?: string;
  port?: number;
  path?: string;
  secure?: boolean;
}): string {
  if (options.url) {
    const parsed = new URL(options.url);
    if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
      throw new Error(`Unsupported EventLink WebSocket scheme: ${parsed.protocol}`);
    }
    return parsed.toString();
  }

  const scheme = options.secure ? "wss" : "ws";
  const host = (options.host ?? DEFAULT_EVENTLINK_HOST).trim();
  const port = options.port ?? DEFAULT_EVENTLINK_PORT;
  if (!host || host.includes("/") || host.includes(" ")) {
    throw new Error("Invalid EventLink host");
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid EventLink port: ${port}`);
  }
  const rawPath = options.path ?? DEFAULT_EVENTLINK_WS_PATH;
  const normalizedPath = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
  return `${scheme}://${host}:${port}${normalizedPath}`;
}

/**
 * Lightweight auto-reconnecting EventLink WebSocket client for Browser & Node.
 */
export class EventLinkBrowserClient {
  private url: string;
  private readonly peerId: string;
  private readonly appName: string;
  private readonly role: AppRole;
  private readonly version: string;
  private readonly capabilities: string[];
  private pin?: string;
  private token?: string;
  private readonly autoReconnect: boolean;
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;
  private readonly socketFactory: EventLinkSocketFactory;

  private socket: EventLinkSocketLike | null = null;
  private state: EventLinkConnectionState = "disconnected";
  private manualClose = false;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly outbox: string[] = [];

  private readonly messageListeners = new Set<EventLinkMessageListener>();
  private readonly stateListeners = new Set<EventLinkStateListener>();
  private readonly errorListeners = new Set<EventLinkErrorListener>();

  public constructor(options: EventLinkBrowserClientOptions) {
    this.url = buildEventLinkWsUrl(options);
    this.peerId = options.peerId ?? createPeerId(options.role);
    this.appName = options.appName;
    this.role = options.role;
    this.version = options.version ?? EVENTLINK_PROTOCOL_VERSION;
    this.capabilities = [...(options.capabilities ?? [])];
    this.pin = options.pin;
    this.token = options.token;
    this.autoReconnect = options.autoReconnect ?? true;
    this.reconnectBaseMs = options.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS;
    this.reconnectMaxMs = options.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS;
    this.socketFactory =
      options.webSocketFactory ??
      ((targetUrl: string) => {
        if (typeof globalThis.WebSocket !== "function") {
          throw new Error("Global WebSocket constructor is not available in this runtime.");
        }
        return new globalThis.WebSocket(targetUrl) as unknown as EventLinkSocketLike;
      });

    if (options.onMessage) {
      this.messageListeners.add(options.onMessage);
    }
    if (options.onStateChange) {
      this.stateListeners.add(options.onStateChange);
    }
    if (options.onError) {
      this.errorListeners.add(options.onError);
    }
  }

  public getPeerId(): string {
    return this.peerId;
  }

  public getUrl(): string {
    return this.url;
  }

  public getState(): EventLinkConnectionState {
    return this.state;
  }

  public isConnected(): boolean {
    return this.state === "connected";
  }

  public subscribe(listener: EventLinkMessageListener): () => void {
    this.messageListeners.add(listener);
    return () => {
      this.messageListeners.delete(listener);
    };
  }

  public onConnectionStateChange(listener: EventLinkStateListener): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  public onProtocolError(listener: EventLinkErrorListener): () => void {
    this.errorListeners.add(listener);
    return () => {
      this.errorListeners.delete(listener);
    };
  }

  public connect(): void {
    if (this.socket && (this.state === "connecting" || this.state === "authenticating" || this.state === "connected")) {
      return;
    }
    this.manualClose = false;
    this.clearReconnectTimer();
    this.openSocket();
  }

  public disconnect(): void {
    this.manualClose = true;
    this.clearReconnectTimer();
    this.outbox.length = 0;
    if (this.socket) {
      const active = this.socket;
      this.socket = null;
      active.onopen = null;
      active.onmessage = null;
      active.onclose = null;
      active.onerror = null;
      try {
        active.close(1000, "Client disconnected");
      } catch {
        // Ignore close errors on already closing sockets
      }
    }
    this.setState("disconnected");
  }

  public dispose(): void {
    this.disconnect();
    this.messageListeners.clear();
    this.stateListeners.clear();
    this.errorListeners.clear();
  }

  public updateConfig(config: {
    url?: string;
    host?: string;
    port?: number;
    path?: string;
    secure?: boolean;
    pin?: string;
    token?: string;
  }): void {
    if (config.url !== undefined || config.host !== undefined || config.port !== undefined) {
      this.url = buildEventLinkWsUrl(config);
    }
    if (config.pin !== undefined) {
      this.pin = config.pin || undefined;
    }
    if (config.token !== undefined) {
      this.token = config.token || undefined;
    }
    this.reconnectAttempts = 0;
    this.disconnect();
    this.connect();
  }

  public send(message: EventLinkMessage): boolean {
    const encoded = encodeEventLinkFrame(message);
    if (!encoded.success) {
      this.emitError(encoded.error.code, encoded.error.message);
      return false;
    }

    if (this.state === "connected" && this.socket?.readyState === WS_OPEN_READY_STATE) {
      try {
        this.socket.send(encoded.data);
        return true;
      } catch {
        this.enqueueFrame(encoded.data);
        return false;
      }
    }

    this.enqueueFrame(encoded.data);
    return false;
  }

  private openSocket(): void {
    this.setState("connecting");
    let ws: EventLinkSocketLike;
    try {
      ws = this.socketFactory(this.url);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to construct WebSocket";
      this.emitError("SOCKET_INIT_ERROR", msg);
      this.scheduleReconnect();
      return;
    }

    this.socket = ws;

    ws.onopen = () => {
      if (this.socket !== ws) {
        return;
      }
      this.setState("authenticating");
      const helloFrame = encodeEventLinkFrame({
        type: "hello",
        peerId: this.peerId,
        appName: this.appName,
        role: this.role,
        version: this.version,
        pin: this.pin,
        token: this.token,
        capabilities: this.capabilities,
      });
      if (helloFrame.success) {
        ws.send(helloFrame.data);
      }
    };

    ws.onmessage = (event) => {
      if (this.socket !== ws) {
        return;
      }
      this.handleRawIncoming(event.data);
    };

    ws.onerror = () => {
      if (this.socket !== ws) {
        return;
      }
      this.emitError("SOCKET_ERROR", "EventLink WebSocket transport error");
    };

    ws.onclose = () => {
      if (this.socket !== ws) {
        return;
      }
      this.socket = null;
      if (this.manualClose) {
        this.setState("disconnected");
        return;
      }
      if (this.state !== "locked") {
        this.setState("disconnected");
      }
      this.scheduleReconnect();
    };
  }

  private handleRawIncoming(data: unknown): void {
    let rawPayload: string | Uint8Array;
    if (typeof data === "string" || data instanceof Uint8Array) {
      rawPayload = data;
    } else if (data instanceof ArrayBuffer) {
      rawPayload = new Uint8Array(data);
    } else {
      this.emitError("UNSUPPORTED_FRAME", "Unsupported WebSocket frame type");
      return;
    }

    const parsed = parseEventLinkFrame(rawPayload);
    if (!parsed.success) {
      this.emitError(parsed.error.code, parsed.error.message);
      return;
    }

    const message = parsed.data;
    if (message.type === "auth_result") {
      this.handleAuthResult(message);
    }

    for (const listener of this.messageListeners) {
      listener(message);
    }
  }

  private handleAuthResult(auth: AuthResultMessage): void {
    if (auth.success) {
      this.reconnectAttempts = 0;
      this.setState("connected", auth.message);
      this.flushOutbox();
      return;
    }

    const retryAfterSec = auth.retryAfterSeconds ?? 0;
    this.emitError("AUTH_FAILED", auth.message ?? "EventLink authentication failed");
    if (retryAfterSec > 0) {
      this.setState("locked", auth.message);
      this.scheduleReconnect(retryAfterSec * 1000);
    } else {
      this.setState("disconnected", auth.message);
    }
  }

  private enqueueFrame(serialized: string): void {
    if (this.outbox.length >= MAX_PENDING_OUTBOX_MESSAGES) {
      this.outbox.shift();
    }
    this.outbox.push(serialized);
  }

  private flushOutbox(): void {
    if (!this.socket || this.socket.readyState !== WS_OPEN_READY_STATE) {
      return;
    }
    while (this.outbox.length > 0) {
      const nextFrame = this.outbox.shift();
      if (nextFrame !== undefined) {
        this.socket.send(nextFrame);
      }
    }
  }

  private scheduleReconnect(overrideDelayMs?: number): void {
    if (!this.autoReconnect || this.manualClose) {
      return;
    }
    this.clearReconnectTimer();
    const computedDelay =
      overrideDelayMs ??
      Math.min(this.reconnectMaxMs, this.reconnectBaseMs * 2 ** this.reconnectAttempts);
    this.reconnectAttempts = Math.min(this.reconnectAttempts + 1, 10);

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.manualClose) {
        this.openSocket();
      }
    }, computedDelay);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private setState(nextState: EventLinkConnectionState, detail?: string): void {
    if (this.state === nextState && detail === undefined) {
      return;
    }
    this.state = nextState;
    for (const listener of this.stateListeners) {
      listener(nextState, detail);
    }
  }

  private emitError(code: string, message: string): void {
    for (const listener of this.errorListeners) {
      listener(code, message);
    }
  }
}
