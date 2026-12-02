# AGENTS.md (`apps/editor-native`)

See the repository root [AGENTS.md](../../AGENTS.md) for repo-wide rules (public repo guard, secrets, multi-agent git hygiene, and releases).

## This repository

FilmCraft is a Rust video editor (workspace edition 2024), forked here for Creator Toolset's native timeline editor. Run standalone with `cargo run -p filmcraft -- --control 9886` (`docs/control-protocol.md`); use `ui.screenshot` for UI work.

- **Layout:** `crates/*` and `apps/*` (globbed), `xtask/`, plus `crates/creator-toolset` (draft I/O) and `apps/embed` (the embedded library loaded by `apps/mac`, header `include/filmcraft_embed.h`). Layers L0 to L5 are in `docs/architecture.md` §1; nothing below L5 depends on `egui`, `eframe`, `winit`, `rfd`, or `cpal`. New crates include `[lints] workspace = true`; production crate roots declare their lint attributes before modules.
- **Checks for the crates you changed:** `cargo fmt --check`; `cargo clippy -p <crate> --all-targets -- -D warnings`; `cargo nextest run -p <crate>` (or `cargo test -p <crate>`); `cargo xtask layers` for dependency changes; `cargo xtask assets` for asset changes; `cargo xtask wasm` for L0 to L4, `filmcraft-ui-egui`, and `filmcraft-web` (`wasm32`). `cargo xtask ci` runs all of them. Set `CRAFT_FONTS_DIR` when touching font code.
- **`unsafe`:** the workspace sets `unsafe_code = "forbid"`. `crates/platform` is the one crate that uses it (OS media FFI, and lowering background job thread priority on macOS — `docs/adr/0001-platform-ffi.md`, `docs/adr/0002-background-thread-priority.md`; `unsafe_code = "deny"` with `#[allow(unsafe_code)]` and `// SAFETY:` comments on its FFI modules only).
- **Panic net:** the hook in `crates/ui-egui/src/crash.rs` logs panics; the UI pass runs under `catch_unwind`; `panic = "unwind"`. Non-test code returns `Result` and treats external inputs as hostile rather than panicking; clean crates deny panicking lints (`clippy.toml` allows them in tests).
- **Time:** all edit math uses `filmcraft_time::Tick` (`254_016_000_000` per second).
- **Commands and automation:** commands live in `crates/engine`; UI, CLI, control channel, and MCP dispatch by command id. Interactive widgets register an automation id.
- **Attribution:** each asset `X` has a sidecar `X.attribution` and a row in `ATTRIBUTION.md`; `cargo xtask assets` checks both. Code-drawn assets live in `crates/ui-egui/src/icons.rs`, `crates/media`, and `crates/render`. The ArtCraft brand marks in `docs/brand/` use `LicenseRef-ArtCraft-Trademark`.
- **Fonts:** optional build input `CRAFT_FONTS_DIR` feeds `crates/text/build.rs`; when unset, the build uses bundled and system fonts.
- **Fixtures:** `cargo xtask fixtures` generates media fixtures with ffmpeg into `target/fixtures/` (never commit large media corpora).
- **Docs:** `docs/architecture.md`, `docs/testing.md`, `docs/agents.md`, `docs/control-protocol.md`.
