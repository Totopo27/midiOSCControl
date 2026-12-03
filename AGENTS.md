# AGENTS.md — Repository Engineering & Security Invariants

Operational guide for AI coding assistants working in `d:\DocumentosDiscoD\midiOSCControl`. Read and follow these invariants before planning or editing any file.

## 1. Frontend Single Source of Truth (CRITICAL)

- **`midiosc_monitor.html` is the ONLY editable source** for the main web and desktop monitor console.
- **`dist/index.html` is the Tauri v2 desktop mirror** referenced by `src-tauri/tauri.conf.json` (`"frontendDist": "../dist"`).
- **NEVER edit `dist/index.html` directly or independently.** Whenever you modify `midiosc_monitor.html`, immediately synchronize the mirror:
  ```bash
  npm run sync:ui
  ```
  (`npm run sync:ui` is also triggered automatically via `beforeBuildCommand` during `npm run tauri:build`.)
- Parity is mechanically enforced by `test_audit_phase4.js` (`npm test` fails if `dist/index.html` differs by even one byte from `midiosc_monitor.html`).
- **Strictly forbidden in all HTML files (`midiosc_monitor.html`, `dist/index.html`, `midi_shortcut_studio.html`):**
  - Inline HTML event attributes (`onclick=`, `onchange=`, `oninput=`, `onload=`, etc.) — always use `addEventListener`.
  - `innerHTML` with telemetry, device names, or untrusted input — always use DOM APIs and `textContent`.
  - External CDN stylesheets, fonts, or scripts (no `fonts.googleapis.com` or remote CDNs; the console must work 100% offline on stage).
  - Reintroducing `dist/mockup_shift_matrix.html` or exposing unused static mockups via `src/app.js` `allowedFiles`.
- Preserve `tauri.localhost` normalization to `127.0.0.1` (`apiBase` / WS target + optional `?token=` forwarding) and stage-safe global `keydown` guards (`INPUT|TEXTAREA|SELECT`, active modifiers, `isLearningShortcut`).

## 2. Security & Live-Stage Real-Time Invariants

- **Local-First Network Boundaries (`src/app.js`):**
  - Bind HTTP/WS to `127.0.0.1` by default; expose `0.0.0.0` only when `--lan` is explicitly passed (`npm run start:lan`).
  - Keep `verifyClient` strict host-scoped `Origin` validation (anti-CSWSH: loopback HTTP ports in local mode, plus this host's own dynamic LAN IPv4 / `.local` Bonjour HTTP origins in `--lan` mode and explicit `--allow-origin` / `ALLOWED_ORIGINS`), optional `--ws-token` / `WS_AUTH_TOKEN` (`crypto.timingSafeEqual`), `maxPayload: 4096`, `maxClients: 32`, `_safeSend`, and dashboard-only exact-origin CORS on `/api/devices` (never `*`, and never grant `_isDashboard` or `/api/devices` CORS to alternate instrument ports).
- **Routing & Prototype Pollution (`src/router.js`, `src/processor.js`):**
  - Keep routing matrix backed by `Object.create(null)` + explicit allowlist (`ALLOWED_ROUTING_TARGETS`).
  - Keep `MidiRouter.isRouteAllowed` fail-closed with asymmetric `allowIn` vs `allowOut` semantics (disabling `hardware.out` must never block hardware MIDI IN, `ShiftEngine`, or HW -> OSC).
  - Preserve `hasRouteTarget(clientId)` check so registered `SessionRegistry` client IDs pass cleanly.
- **UDP OSC Boundaries (`src/osc.js`, `src/processor.js`, `src/session_manager.js`):**
  - Restrict UDP destinations to loopback by default (`localOnly`) and allow this host's own dynamic LAN IPv4 addresses in `--lan` mode unless additional external hosts are explicitly permitted via `--allow-osc-host` / `ALLOWED_OSC_HOSTS`, enforce port bounds (`1024..65535`), 4-byte OSC padding alignment, and NUL-byte rejection (`osc.js` and `oscPrefix`).
- **Zero Stuck Notes & Watchdog (`src/router.js`, `src/virtual_proxy.js`, `src/app.js`, `src/bridge.js`, `start.js`):**
  - Preserve global PANIC support (`{ type: 'midi', event: 'panic' }` without requiring `note`, and `{ type: 'panic' }`), active-note tracking across physical/virtual/microtonal paths, CC 123/120 flushing, 14-bit PitchBend THRU, and `ShiftEngine` CC support (`controller ?? note`).
  - Preserve `_watchdogRunning` overlap lock, stale-handle pruning on unplug, and deterministic hot-plug replug recovery.
  - Keep `start.js` console hotkeys strictly `Alt`/`Option`-modified (`Alt+P`, `Alt+T`, `Alt+O`, `Alt+B`, `Alt+D`) so stray single keystrokes never disrupt a live set.

## 3. Tauri Desktop & Supply-Chain Hygiene

- Tauri v2 desktop app (`src-tauri/`) is a thin WebView2 shell connecting to the local Node.js engine (`npm start`); do not add unrequested Rust MIDI sidecars.
- Keep `src-tauri/tauri.conf.json` CSP strict (no `wss:` wildcard, explicit `http://127.0.0.1:3000`, `http://localhost:3000`, `ws://127.0.0.1:8081`, `ws://localhost:8081`, `base-uri 'self'`, `form-action 'self'`), keep `src-tauri/capabilities/default.json` least-privilege, and avoid `.unwrap()` in `src-tauri/src/lib.rs`.
- Keep `src-tauri/Cargo.toml` (`name = "app"`, `[lib] name = "app_lib"`) synchronized with `src-tauri/Cargo.lock`, and keep `package.json` / `package-lock.json` package names aligned (`midiosccontrol`).
- On Windows hosts using Visual Studio Build Tools 2022, build the desktop bundle with the MSVC Rust toolchain:
  ```powershell
  $env:RUSTUP_TOOLCHAIN = 'stable-x86_64-pc-windows-msvc'
  npm run tauri:build
  ```

## 4. Mandatory Verification Commands

- `npm test` — runs all 19 suites (core MIDI/OSC gates 1–8, multiclient/E2E, bridge, multi-input, watchdog hot-plug regression, and Audit F1–F5 including UI parity and supply-chain checks).
- `npm run sync:ui` — copies `midiosc_monitor.html` -> `dist/index.html`.
- `npm run audit:rust` — runs `cargo audit --file src-tauri/Cargo.lock`.
- `npm run tauri:build` — automatically runs `npm run sync:ui` (`beforeBuildCommand`) and builds the Windows installer under `src-tauri/target/release/bundle/msi/`.

## 5. Modern Web Design & Browser Support Policy

- **Target runtimes:** Tauri v2 WebView2 (Windows), modern Chromium/Edge, Firefox, and Safari/iPadOS. Baseline Newly Available features are allowed with lightweight CSS `@supports` or media-query fallbacks (<= 20 lines; zero external polyfills or CDN imports).
- **Follow `googlechrome/modern-web-guidance` for any HTML/CSS/client-JS work:**
  - **Zero `innerHTML`:** Never use `innerHTML` (not even `.innerHTML = ''` for clearing). Use `element.replaceChildren(...)`, DOM APIs, and `textContent` across `midiosc_monitor.html` and `midi_shortcut_studio.html` (enforced by `test_audit_phase3.js`).
  - **Color scheme & anti-FOUC:** Keep `<meta name="color-scheme">` paired with CSS `color-scheme`, `accent-color`, and minimal anti-FOUC `<head>` initialization; reflect user theme overrides in `<meta name="color-scheme">` without erasing pins on OS theme changes.
  - **Stage performance & motion:** Never put `transition` or `user-select: none` on `*`; scope transitions to interactive controls and guard ambient/pulse animations under `@media (prefers-reduced-motion: no-preference)`.
  - **Scrollbars, focus & contrast:** Style scrollbars with `scrollbar-width` + `scrollbar-color` (`>= 3:1` contrast, `@media (prefers-contrast: more)`, and `@supports not (scrollbar-color: auto)` WebKit fallback), use `:focus-visible` outlines (never bare `outline: none`) with `@media (forced-colors: active)` support, keep tabs semantic (`role="tablist"`, `role="tab"`, `aria-selected`, non-color active indicator + arrow-key navigation), associate `<label for>` + `<th scope="col">`, and use `100dvh` with `100vh` fallback plus `@media (pointer: coarse)` touch targets.
