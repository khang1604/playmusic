# EventLink Protocol — Progress & Handoff Log

## Completed Deliverables
- `ts/` (`@event-suite/protocol` v1.0.0):
  - `src/constants.ts`: Default port `45720`, `DEFAULT_EVENTLINK_WS_URL` (`ws://127.0.0.1:45720/ws`), `MAX_PAYLOAD_BYTES = 65536`, `EVENTLINK_MDNS_SERVICE_TYPE = "_eventlink._tcp.local."`, and rate-limit constants.
  - `src/envelope.ts`: `JSendResponse<T>`, `successResponse`, `errorResponse`, `createJSendResponseSchema`, and UTF-8 64 KiB frame size guards.
  - `src/capabilities.ts`: `StageColorSchema`, `AppRoleSchema`, `EventLinkPeerInfoSchema`, `DeckSummarySchema`, `LedCueSummarySchema`, `QuickTriggerSummarySchema`.
  - `src/messages.ts`: `EventLinkMessageSchema` (`z.discriminatedUnion("type", [...])` across all 10 protocol messages) + `parseEventLinkFrame` and `encodeEventLinkFrame`.
  - `src/auth.ts`: `PinRateLimiter` enforcing max 5 failed attempts / 15 minutes per IP, exponential backoff (`2s, 4s, 8s, 16s, >=900s`), constant-time string comparison, and UTC ISO-8601 JSON security audit events without logging plaintext secrets.
  - `src/client.ts`: Browser/Node `EventLinkBrowserClient` with `ws://`/`wss://` validation, automatic `hello` handshake, `auth_result` backoff handling, and explicit subscription cleanup functions.
  - `scripts/dev-hub.mjs` (+ `dev-hub.d.mts`): Standalone Node WebSocket relay server on port `45720` with 64 KiB cap, PIN rate-limiter, and late-join snapshot caching.
  - `tests/`: 11 Vitest unit & live WebSocket hub integration tests (`100% pass`).
- Rust Crate (`Cargo.toml`, `eventlink-rs` v1.0.0):
  - `src/protocol.rs`, `src/auth.rs`, `src/discovery.rs`, `src/peer.rs`, `src/lib.rs` + `#[cfg(test)]` unit and async integration tests.

## Verification Status
- `npm --prefix ts run build`: Passed (`tsc -p tsconfig.build.json`, emitted ESM `.js` + `.d.ts` in `ts/dist/`).
- `npm --prefix ts run typecheck`: Passed (`tsc --noEmit`, 0 errors).
- `npm --prefix ts test`: Passed (2 test files, 12/12 tests green — includes backward-compatible `DeckSummary.durationSeconds` and `audio.deck.command` `"restart"` action).
- `cargo test`: Rust toolchain (`cargo`/`rustc`) is not installed on this Windows host or WSL; Rust code verified by manual contract/borrow/serde audit.

## UI Refinement Protocol Update (Audio Master Clock & Atomic Restart)
- Added backward-compatible optional `durationSeconds?: number` (`#[serde(default, skip_serializing_if = "Option::is_none")] pub duration_seconds: Option<f64>`) to `DeckSummarySchema` / `DeckSummary`.
- Added `"restart"` (`AudioDeckAction::Restart`) to `AudioDeckActionSchema` / `AudioDeckAction` (`"play" | "pause" | "stop" | "toggle" | "restart"`).
