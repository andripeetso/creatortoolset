# AGENTS.md (`apps/designer-native`)

See the repository root [AGENTS.md](../../AGENTS.md) for repo-wide rules (public repo guard, secrets, multi-agent git hygiene, and releases).

## This folder

The Designer's native side: FigCraft's engine and interface (https://github.com/storytold/figcraft, MIT OR Apache-2.0), drawn inside the Mac app's window. FigCraft is a dependency pinned at one commit in `Cargo.toml`, never a copy: only Creator Toolset's own glue lives here.

- **`apps/embed`** builds `libdesigner_embed.dylib`, loaded by `apps/mac` (`FilmcraftEmbed.designer`). Its six C calls (`include/designer_embed.h`) and their JSON are the timeline editor's under the `dg_embed_` prefix, so the Mac app's one embedded view (`EmbeddedEditorView.swift`) drives either. `designer.rs` starts FigCraft's app with no window of its own and runs its frames; `host.rs` is what it asks of the computer (file dialogs, clipboard, preferences); `control.rs` is the loopback control server.
- **A frame as a video is ours** (`video.rs`). FigCraft's `motion.export` needs keyframes and holds a video fill on its first picture, so the control server answers two methods of its own from the saved document, on its own threads: `designer.moving {document, ids}` (which frames move, and how long: the page's timeline with keyframes, else the longest video in the frame) and `designer.video {document, id, path}` (that frame as an H.264 MP4, asked again until `done`). A movie dropped or picked is first copied by the system's converter (`/usr/bin/avconvert`: H.264, upright, at most 1080p), since the engine plays no HEVC and keeps a video whole in the document.
- **Every change goes through commands.** The control server takes FigCraft's control protocol (`engine.execute {command, params}`, `document.inspect`, `ui.render`, `ui.screenshot`): the same command ids the menus run. The Mac app opens and saves designs with them, and the assistant's design tools run them, so a person and an AI can do the same things. `figcraft-cli commands` lists them.
- **Moving to a newer FigCraft:** change the `rev` on every `figcraft-*` line of `Cargo.toml`, copy that commit's `Cargo.lock` over ours, and copy its `[patch.crates-io]` block over ours (cargo applies only the top workspace's patches, and FigCraft builds against its own egui and winit). Then build and run the tests.
- **Checks:** `cargo fmt --check`, `cargo clippy -p designer-embed --all-targets`, `cargo test -p designer-embed`. CI builds no Rust: run them here.
- **Build for the Mac app:** `apps/mac/scripts/build-app.sh` builds `-p designer-embed` for `aarch64-apple-darwin` and puts the library in `Contents/Frameworks/`. A build of your own: `CT_DESIGNER_DYLIB=<full path to the dylib>` in the Mac app's environment.
- **`unsafe`:** only the C entry points in `apps/embed/src/lib.rs` (`mod ffi`), each block with a `// SAFETY:` comment.
