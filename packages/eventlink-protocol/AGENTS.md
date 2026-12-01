# AGENTS.md — `eventlink-protocol` Domain Rules & Conventions

## 1. Purpose & Scope
`C:\Project\eventlink-protocol` is the shared protocol and real-time synchronization SDK for the Event Software Ecosystem (`PlayMusic`, `LEDStage`, `StageTimer`, and future stage utilities).

It provides two 1:1 wire-compatible packages:
- **TypeScript + Zod SDK (`./ts`, `@event-suite/protocol`)**: ESM + TypeScript declarations (`dist/index.js`, `dist/index.d.ts`), Zod schemas, PIN rate-limiter, `EventLinkBrowserClient`, and standalone Node relay hub (`ts/scripts/dev-hub.mjs`).
- **Rust Crate (`./Cargo.toml`, `eventlink-rs`)**: `serde` `camelCase` protocol structs/enums, constant-time PIN/token verification with rate-limiting, mDNS `_eventlink._tcp.local.` service descriptor, and Tokio + `tokio-tungstenite` auto-hub/client WebSocket peer.

## 2. Hard Protocol & AppSec Invariants
1. **1:1 Wire Parity (`camelCase`)**: Every field added or modified in `ts/src/messages.ts` or `ts/src/capabilities.ts` MUST match `src/protocol.rs` (`#[serde(rename_all = "camelCase")]`) identically.
2. **Frame Size Cap (`MAX_PAYLOAD_BYTES = 65536`)**: Reject all incoming/outgoing WebSocket frames larger than 64 KiB before unbounded parsing. Snapshot collections (`decks`, `cues`, `triggers`) are bounded to `<= 100` items.
3. **Fail-Closed LAN Security & Rate-Limiting**:
   - Default endpoint: `ws://127.0.0.1:45720/ws` (mDNS service `_eventlink._tcp.local.`).
   - Non-loopback connections MUST be denied unless `allowLan` is explicitly enabled with a configured PIN.
   - Enforce `max 5 failed attempts / 15 minutes` per IP with exponential backoff (`2s, 4s, 8s, 16s`, then `>= 900s` lockout).
   - Emit structured UTC ISO-8601 JSON audit logs (`timestamp`, `event_type`, `user_id`, `client_ip`, `status`) and NEVER log plaintext PINs or tokens.
4. **Browser Bundle Purity**: `ts/src/**` MUST NOT import Node-only built-ins (`node:fs`, `node:http`, `ws`) so Vite frontends (`playmusic/frontend`, `ledstage/frontend`) bundle `@event-suite/protocol` without polyfills. Keep Node server tooling isolated in `ts/scripts/`.

## 3. Verification Commands
```powershell
cd C:\Project\eventlink-protocol\ts
npm run build
npm run typecheck
npm test
```
When Rust (`cargo`) is available in the environment:
```powershell
cd C:\Project\eventlink-protocol
cargo test
cargo clippy --all-targets -- -D warnings
```
