//! `eventlink-rs` — Shared EventLink v1 protocol, authentication rate-limiter,
//! mDNS discovery descriptors, and auto-hub/client WebSocket peer runtime.

pub mod auth;
pub mod discovery;
pub mod peer;
pub mod protocol;

pub use auth::{
    format_utc_iso8601, generate_local_token, is_loopback_ip, timing_safe_eq, AuditStatus,
    AuthOutcome, AuthPolicy, PinRateLimiter, SecurityAuditEvent, MAX_BACKOFF_SECS,
    MAX_PIN_FAILURES, PIN_WINDOW_SECS,
};
pub use discovery::{
    build_local_ws_url, build_ws_url, MdnsServiceDescriptor, DEFAULT_EVENTLINK_HOST,
    DEFAULT_EVENTLINK_PORT, DEFAULT_EVENTLINK_WS_PATH, EVENTLINK_MDNS_SERVICE_TYPE,
};
pub use peer::{EventLinkPeer, EventLinkPeerConfig, PeerMode};
pub use protocol::{
    decode_eventlink_frame, encode_eventlink_frame, AppRole, AudioDeckAction, DeckPlaybackStatus,
    DeckSummary, EventLinkMessage, EventLinkPeerInfo, JSendErrorPayload, JSendResponse,
    LedCueAction, LedCueSummary, LedTriggerMode, ProtocolError, QuickTriggerKind,
    QuickTriggerSummary, StageColor, EVENTLINK_PROTOCOL_VERSION, MAX_PAYLOAD_BYTES,
    MAX_SNAPSHOT_ITEMS,
};
