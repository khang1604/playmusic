# PLAYMUSIC - PROJECT PROGRESS & MILESTONES

### Session Status [2026-12-02 — UX & Audio Guard Fixes]
- **Task:** Browser Remote Audio Autoplay Lock Guard (Web Audio Fallback) | **State:** Completed & Verified (`23/23` tests + build + live Browser QA)
- **Deliverables:**
  - Added `subscribeAudioBlocked`, `isAudioBlockedByBrowser`, and `unlockAudio` to `IAudioBackend` (`frontend/src/features/audio/types.ts`, `audioEngine.ts`, `rustAudioBackend.ts`).
  - Hardened `WebAudioBackend` (`frontend/src/features/audio/webAudioBackend.ts`) with capture-phase first-gesture auto-unlock (`pointerdown`/`keydown`), `ctx.onstatechange` listener, and `pendingPlay` hold queue when Chromium keeps `AudioContext` suspended (prevents silent fake timeline drift and auto-resumes playback immediately upon user unlock).
  - Added interactive amber warning banner with `"Mở khóa loa"` CTA in `frontend/src/App.tsx`.
  - Added unit test in `frontend/src/__tests__/eventlinkBridge.test.ts`; verified `12/12` protocol + `11/11` frontend tests and `tsc -b && vite build` green.

### Session Status [2026-12-02]
- **Task:** v2.2.0 Rust Native Streaming Audio Engine (`symphonia` + `cpal` + `ringbuf`) & `.pmshow` Portable Bundle (`feat/rust-audio-engine`) | **State:** Implemented & Frontend/Protocol Verified (Rust CI pending push)
- **Active Directory:** `C:\Project\playmusic`
- **Target OS:** Ubuntu 24.04 / 26.04 LTS & Windows 10/11 (Tauri v2, 8 GB RAM dual-app with LEDStage)

### v2.2.0 Deliverables (`feat/rust-audio-engine`)
- [x] **Rust Native Streaming Audio Engine (`src-tauri/src/audio/`):**
  - `cache.rs`: Content-addressed SHA-256 disk cache (`app_cache_dir/audio-cache/`) via 64 KB streaming copy, strict 6-format allowlist (`mp3`, `wav`, `ogg`, `flac`, `m4a`, `aac`), 250 MB per-file cap, and USB-unplug resilience.
  - `decoder.rs`: Pure-Rust `symphonia 0.5` probing + 1.5s stereo `f32` PCM prebuffer at `cueInSeconds` (~576 KB/slot -> ~17 MB for 30 slots) + on-demand background streaming decoder feeding a lock-free `ringbuf 0.4` (`HeapRb`) allocated only while actively playing, with stateful linear stereo resampler.
  - `mixer.rs` & `mod.rs`: Dedicated OS audio-host thread owning `!Send` `cpal::Stream` (`F32`/`I16`/`U16`/`I32`), polyphonic mixing, per-slot fade-out ramps, master volume + smooth `duck_ratio` ramp, exclusive mode, panic mute, atomic Stereo L/R RMS metering, and idle-sleeping `playmusic://audio-tick` + immediate `playmusic://track-ended` telemetry events.
- [x] **`.pmshow` Portable Show Bundle & Legacy `.json` Compatibility (`src-tauri/src/preset_bundle.rs`):**
  - Streams single-file `.pmshow` ZIP archives (`CompressionMethod::Stored`) on disk in 64 KB chunks (~0 MB JS RAM, ~33% smaller than Base64 JSON) with anti-ZIP-Slip (`enclosed_name()`, symlink rejection) and anti-ZIP-Bomb (`MAX_ZIP_ENTRY_BYTES = 250 MB`, `MAX_ZIP_TOTAL_BYTES = 2 GB`) guards.
  - Automatically opens legacy `.json` presets (`v1.0`/`v2.0`/`v2.1`), decoding embedded `audioBase64` directly to disk cache in Rust and stripping `audioBase64: null` before returning lightweight JSON to React.
  - Added native `pick_audio_files` dialog so desktop loading passes file paths directly to Rust without transferring bytes through WebView.
- [x] **Dual-Backend Frontend Adapter & UI (`frontend/src/features/audio/`, `DeckCard.tsx`, `MasterConsole.tsx`, `App.tsx`):**
  - Auto-selects `RustAudioBackend` in Tauri desktop (zero `AudioBuffer` in JS heap, zero Base64 in React state/`localStorage`, one-time migration from v2.1.0 IndexedDB to Rust disk cache) and falls back to `WebAudioBackend` in standalone browser dev mode.
  - Updated `DeckRuntimeState` (`hasAudio`, `durationSeconds`) and `DeckCard.tsx` to decouple seeking/progress/triggers from `runtime.audioBuffer`.
- [x] **Automated Tests & Cross-Platform CI (`.github/workflows/ci.yml`):**
  - Added `frontend/src/__tests__/rustAudioBackend.test.ts` (4 tests) + Rust unit tests across `cache.rs`, `decoder.rs`, `mixer.rs`, `preset_bundle.rs`.
  - Verified locally: 12/12 protocol tests + 10/10 frontend tests (22/22 total) and `tsc -b && vite build` green.
  - Added `.github/workflows/ci.yml` running Node/Vitest + `cargo test` + `cargo check --release` on `ubuntu-24.04` and `windows-latest`.

### Next Steps
1. Push `feat/rust-audio-engine` (with user authorization) to run GitHub Actions Rust CI (`ubuntu-24.04` & `windows-latest`) since `cargo` is not installed on this Windows host.
2. Merge to `main` and tag `v2.2.0` once CI passes to publish cross-platform installers.

### Session Status [2026-12-01]
- **Task:** Release v2.1.0 — Standalone EventLink Bridge (`EcosystemStatusCard` in `MasterConsole`) | **State:** Released
- **Active Directory:** `C:\Project\playmusic`
- **Target OS:** Ubuntu 24.04 / 26.04 LTS & Windows 10/11 (Tauri v2)

### Release v2.1.0 Deliverables
- [x] Vendored `packages/eventlink-protocol` inside repository and updated `frontend/package.json`, `src-tauri/Cargo.toml`, `package.json`, and `.github/workflows/release.yml` for 100% standalone cross-platform CI/CD builds.
- [x] Bumped version to `2.1.0` across `package.json`, `frontend/package.json`, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml`, and `README.md`.
- [x] Merged `feat/eventlink-bridge` into `main` and pushed git tag `v2.1.0` to trigger GitHub Actions release workflow.

### Session Status [2026-11-30]
- **Task:** Minimalist EventLink v1 Bridge & `EcosystemStatusCard` Refinement (`feat/eventlink-bridge`) | **State:** Completed & Verified
- **Active Directory:** `C:\Project\playmusic`
- **Target OS:** Ubuntu 24.04 / 26.04 LTS & Windows 10/11 (Tauri v2)

### EventLink Ecosystem Deliverables (`feat/eventlink-bridge`)
- [x] **Backward-Compatible Schema Extensions (`frontend/src/types/schemas.ts`, `types/index.ts`):**
  - Preserved optional `linkedLedAction` and `isPinnedToMiniDeck` (`default(false)`) in `DeckSlotSchema` for 100% compatibility with existing `.json` presets, and added `durationSeconds` to `DeckSummary`.
- [x] **AudioEngine Auto-Ducking, Atomic Restart & Master Clock Summaries (`frontend/src/features/audio/audioEngine.ts`):**
  - Dedicated `duckGain: GainNode` (`setDuckRatio` via `linearRampToValueAtTime` without mutating `masterVolume`), atomic `restart(slotId, fadeMs)` from `cueInSeconds`, and `getDeckSummaries(slots)` exposing `durationSeconds` + `remainingSeconds` (zero `AudioBuffer` references).
- [x] **Streamlined 1-Way Localhost EventLink Bridge (`frontend/src/features/eventlink/`):**
  - Auto-connects to `ws://127.0.0.1:45720/ws` (`EventLinkBrowserClient`) or Tauri IPC (`configure_eventlink`, `send_eventlink_message`, `eventlink://message`), publishes `playmusic.snapshot` throttled `~120ms` during playback AND immediately on `subscribeSlotStarted` / `subscribeTrackEnded` (for instant `HẾT NHẠC` detection in `LEDStage`), and executes `audio.deck.command` (`play/pause/stop/toggle/restart`), `audio.duck.command`, and `audio.panic.command`.
- [x] **Clean PlayMusic v2.0.0 UI + Single `EcosystemStatusCard` (`MasterConsole.tsx`, `EcosystemStatusCard.tsx`):**
  - Removed top `LedMiniDeck` & `LedConnectionModal`; restored `DeckCard.tsx` and `EditSlotModal.tsx` 100% to clean PlayMusic v2.0.0 UI.
  - Added compact `EcosystemStatusCard` right under `TRẠNG THÁI` in `MasterConsole` (`LEDStage: Kết nối` / `Chưa kết nối`, loaded audio count, and `↻` reconnect button, compact-safe at `max-height: 740px`).
- [x] **Tauri Rust Desktop Runtime & Automated Tests:**
  - Integrated `eventlink-rs` in `src-tauri/src/eventlink_bridge.rs` & `main.rs`, 6/6 Vitest tests passing (`npm test`), `tsc -b && vite build` green, and `graphify-out` updated.

### Session Status [2026-11-27]
- **Task:** Release v2.0.0 - Playlist Auto-Next Queue & Keypress Slot Sorting | **State:** Released
- **Active Directory:** `C:\Project\playmusic`
- **Target OS:** Ubuntu 24.04 / 26.04 LTS & Windows 10/11 (Tauri v2)

### Milestones & Deliverables
- [x] **Release v2.0.0 Published:**
  - Bumped version to `2.0.0` across `package.json`, `frontend/package.json`, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml`, and `README.md`.
  - Pushed git tag `v2.0.0` to trigger GitHub Actions CI/CD release workflow (`.github/workflows/release.yml`).
- [x] **Sort Slots by Keypress (`slotSorting.ts`):**
  - Added non-destructive slot sorting following physical keyboard sequence (`1-9 -> 0 -> Q-P -> A-L -> Z-M`), custom keys alphabetically, empty keys last, preserving internal `slot.id` and loaded `AudioBuffer`s.
  - Added dedicated `"Sắp xếp theo phím tắt"` trigger button in `MasterConsole`.
- [x] **Playlist Auto-Next Player (`usePlaylistController.ts` & `PlaylistPanel.tsx`):**
  - Added per-card Playlist toggle button (`ListPlus` / `ListChecks`) and `PL#n` queue order badge in `DeckCard.tsx`.
  - Added compact `PlaylistPanel` card in `MasterConsole.tsx` with transport (`Prev`, `Play/Pause`, `Next`, `Stop`), `Loop Playlist` toggle, `"Thêm tất cả"`, `"Theo phím"`, `"Xóa"`, and reorderable queue items (`↑`/`↓`/`×`).
  - Hardened `audioEngine.ts` with `subscribeTrackEnded` and `activeSource` identity guards so fade-out/manual stops never falsely emit track-end events.
  - Added stage safety: Exclusive mode external cue triggers or Panic Stop automatically disarm Auto-Next; persisted `playlistSlotIds` and `playlistLoop` in `EventPresetSchema` and `localStorage`.
- [x] **Release v1.0.18 Published:**
  - Bumped version to `1.0.18` across `package.json`, `frontend/package.json`, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml`, and `README.md`.
  - Pushed git tag `v1.0.18` to trigger GitHub Actions CI/CD release workflow (`.github/workflows/release.yml`).
- [x] **Master Console Responsive Layout for Laptops (<= 740px):**
  - Preserved 100% original spacious hardware dimensions on large desktop displays (> 740px).
  - Compacted bottom button strip (36px, stop 40px) and padding on screens <= 740px to fit laptop screens without clipping.
  - Kept Fader and VU Meters fixed at 144px to eliminate canvas/dB mark desynchronization.
- [x] **Master Volume & Sidebar Mouse Wheel Isolation:**
  - Expanded wheel sensitivity to the full Master instrument cluster (`[dB] + [VU L] + [Fader] + [VU R] + [dB]`) with dual native and synthetic event handling.
  - Isolated wheel volume adjustment so placing mouse cursor anywhere outside the fader cluster allows free, natural scrolling of the sidebar and page.
- [x] **Deck Card Slot Swapping Retired:**
  - Removed `draggable`, grip handles (`::: #id`), and internal slot swapping to preserve muscle memory during live shows.
- [x] **Audio File Drag-and-Drop Retained & Enhanced:**
  - Dragging audio files onto any individual `DeckCard` loads audio directly into that slot.
  - Dragging audio files into the main window triggers the `UploadCloud` drop overlay and batch-loads/expands slots seamlessly.
  - Native Tauri OS file drop listener (`onDragDropEvent` & `handleNativeDropPaths`) retained and active.
- [x] **UI Polish & Concise Wording:**
  - Single professional signature line: `"Developed by Khangdev"`.
  - Concise button labels: `"STOP"`, `"Nạp nhiều file nhạc..."`, `"Tạo Show mới"`, `"Click để tạm dừng"`, `"Dừng bài"`.
- [x] **Responsive Container Query Layout (Option A):**
  - Launchpad automatically displays up to 5 columns with fluid card widths (215px–320px).

### Milestones & Deliverables
- [x] **Grill-me Requirements Alignment:**
  - 30 polyphonic slots, 5x6 Launchpad Grid layout.
  - Direct hotkeys (`1-0`, `Q-P`, `A-L`), Panic Mute All (`Space`/`Esc`).
  - Preloaded zero-latency AudioBuffer (<5ms).
  - Dedicated per-slot controls: Individual Mute, Loop/One-Shot toggle, numerical Cue-In point, Volume slider, Custom Label & 8 Stage Color coding.
  - Master Console with Master Volume, Panic Stop, and Fade-out slider (0.5s - 5s).
- [x] **Project Repository Protection:**
  - Automated `.gitignore` with `.local/`, secrets, dependencies, build caches, and agent artifacts.
  - Initialized `.local/scratch/` and `.local/docs/`.
  - Scaffolding of `AGENTS.md` and `.local/AGENTS.md`.
- [x] **Architecture Specification:**
  - Complete `docs/architecture/ARCHITECTURE.md` with Mermaid diagram.
  - Initialized `.env.example`.
- [/] **Core Engine & UI Scaffolding:**
  - Setting up `frontend/` (React 19 + TypeScript + Vite + Tailwind CSS).
  - Zod runtime validation schemas & JSend envelope contract.
  - 4-level structured logger.
  - Web Audio 30-slot polyphonic audio engine.
  - Tauri v2 Rust desktop bridge (`src-tauri/`).
- [ ] **Dependencies Installation & Code-Only Graphify Extraction:**
  - `npm install` in `frontend/`.
  - Run zero-token `graphify.exe extract . --code-only`.
  - Save architectural memory to `claude-mem_claude-mem-search`.

### Next Actions
1. Write frontend configuration files (`package.json`, `tsconfig.json`, `vite.config.ts`, `tailwind.config.js`).
2. Implement Zod schemas, JSend utility, logger, and audio engine.
3. Implement `src-tauri` Linux desktop shell configuration.
4. Run `npm install` and verify builds.
5. Extract code graph with `graphify.exe`.
