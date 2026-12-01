# EventLink Protocol (`eventlink-rs` & `@event-suite/protocol`)

Shared real-time synchronization protocol, security rate-limiter, and WebSocket transport SDK connecting **PlayMusic Studio** and **LEDStage Studio** over localhost (`127.0.0.1:45720`) or PIN-authenticated LAN (`_eventlink._tcp.local.`).

## Repository Layout

```text
C:\Project\eventlink-protocol\
├── Cargo.toml                  # Rust crate: eventlink-rs
├── src/
│   ├── lib.rs                  # Public crate exports
│   ├── protocol.rs             # 1:1 camelCase serde types + 64 KiB frame guard
│   ├── auth.rs                 # Local token & LAN PIN rate-limiter + UTC ISO-8601 audit logs
│   ├── discovery.rs            # Port 45720 + mDNS (_eventlink._tcp.local.) service descriptor
│   └── peer.rs                 # Auto-hub / client Tokio WebSocket peer + snapshot cache
└── ts/
    ├── package.json            # NPM package: @event-suite/protocol
    ├── src/
    │   ├── index.ts            # Main package entry
    │   ├── constants.ts        # Port 45720, MAX_PAYLOAD_BYTES (65536), rate-limit bounds
    │   ├── envelope.ts         # JSendResponse<T>, successResponse, errorResponse, byte guard
    │   ├── capabilities.ts     # StageColor, AppRole, DeckSummary, LedCueSummary, QuickTriggerSummary
    │   ├── messages.ts         # EventLinkMessageSchema discriminatedUnion + frame codecs
    │   ├── auth.ts             # PinRateLimiter (5 fails / 15m + exponential backoff)
    │   └── client.ts           # EventLinkBrowserClient (auto-reconnect WebSocket client)
    ├── scripts/
    │   └── dev-hub.mjs         # Standalone Node WebSocket relay hub on port 45720
    └── tests/                  # Vitest unit & integration test suite
```

## Integration in Sibling Repositories

### TypeScript / Vite Frontend (`package.json`)
```json
{
  "dependencies": {
    "@event-suite/protocol": "file:../../eventlink-protocol/ts"
  }
}
```

### Rust / Tauri Backend (`src-tauri/Cargo.toml`)
```toml
[dependencies]
eventlink-rs = { path = "../../eventlink-protocol" }
```

## Standalone Dev Relay Hub (Browser / Vite Testing without Tauri)

```bash
# Localhost zero-config relay on ws://127.0.0.1:45720/ws
npm --prefix ts run dev:hub

# LAN relay with PIN authentication + 5-fails/15m rate-limiter
node ts/scripts/dev-hub.mjs --lan --pin 482910
```

## Building & Testing

```bash
npm --prefix ts run build
npm --prefix ts run typecheck
npm --prefix ts test
```
