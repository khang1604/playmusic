/**
 * Shared protocol constants and security resource bounds for EventLink v1.
 */

export const EVENTLINK_PROTOCOL_VERSION = "1.0.0";
export const DEFAULT_EVENTLINK_HOST = "127.0.0.1";
export const DEFAULT_EVENTLINK_PORT = 45720;
export const DEFAULT_EVENTLINK_WS_PATH = "/ws";
export const DEFAULT_EVENTLINK_WS_URL = `ws://${DEFAULT_EVENTLINK_HOST}:${DEFAULT_EVENTLINK_PORT}${DEFAULT_EVENTLINK_WS_PATH}`;
export const EVENTLINK_MDNS_SERVICE_TYPE = "_eventlink._tcp.local.";

/** Maximum UTF-8 byte size for a single EventLink JSON WebSocket frame (64 KiB). */
export const MAX_PAYLOAD_BYTES = 65536;

/** Bounded collection limits (AppSec resource bounds <= 100). */
export const MAX_SNAPSHOT_ITEMS = 100;
export const MAX_CAPABILITIES_COUNT = 64;
export const MAX_IDENTIFIER_LENGTH = 128;
export const MAX_TITLE_LENGTH = 256;
export const MAX_KEYMAP_LENGTH = 32;
export const MAX_TOKEN_LENGTH = 512;
export const MAX_PIN_LENGTH = 32;
export const MAX_FADE_MS = 30000;

/** Authentication & PIN rate-limiter bounds (max 5 failed attempts per 15 minutes). */
export const MAX_PIN_FAILURES = 5;
export const PIN_RATE_WINDOW_MS = 15 * 60 * 1000;
export const BASE_BACKOFF_SECONDS = 2;
export const MAX_BACKOFF_SECONDS = 900;

/** Connection & handshake timeouts. */
export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 5000;
export const DEFAULT_RECONNECT_BASE_MS = 1000;
export const DEFAULT_RECONNECT_MAX_MS = 10000;
export const MAX_PENDING_OUTBOX_MESSAGES = 32;
