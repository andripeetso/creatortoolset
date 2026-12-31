# AGENTS.md

## Permanent Cloud deployment rule

Never connect to a game server for Creator Toolset work, through any alias or address. For the maintainers' Cloud service, read `~/.config/creator-toolset/DEPLOY.md` before connecting. Use only the private Helsinki deployment helper. It checks the SSH destination before connecting and asserts the remote hostname at the start of every command. If the policy or helper is missing or the host differs, stop. Never substitute the self-host installer or an old deployment script.

## Repository guide

Guide for coding agents and contributors working in this repository. Keep it short and true: when a rule here stops being true, update it in the same change.

## What this is

Creator Toolset: open-source tools for content creators (captions, audio enhancement, client review, story splitting, video notes, guides, an Instagram content analyzer, a writing workspace, and AI providers). Single-owner app (no sign-up or invites): one web app running locally or on a user's own server, plus a Mac app that relays AI requests to the owner's local Claude Code or Codex installation.

| Folder | What | Stack |
|---|---|---|
| `apps/captions/` | Web app and server: UI in `src/`, API in `api/`, shared types in `contracts/` | React, Vite, Hono, tRPC, TypeScript |
| `apps/mac/` | Mac app: native shell, bundled local server (`scripts/build-app.sh`), server list, local AI runner, menu bar | SwiftUI, SwiftPM, Sparkle |
| `apps/ios/` | iPhone app: Assistant, resumable Media Library uploads, Finals, filming scripts, and web app shell | SwiftUI, Xcode |
| `apps/editor-native/` | Native timeline editor (FilmCraft fork, its own `AGENTS.md`), plus `crates/creator-toolset` and `apps/embed` (`include/filmcraft_embed.h`) | Rust, egui, wgpu |
| `apps/designer-native/` | The Designer's native side (its own `AGENTS.md`): FigCraft's engine and interface, pinned at one commit, as a library the Mac app draws in its window (`include/designer_embed.h`) | Rust, egui, wgpu |
| `apps/swift-shared/` | Shared Keychain and host helpers for Mac and iPhone (`pnpm test:mac`) | SwiftPM |
| `apps/captions/public/helper/` | Linux speech-to-text helper (served at `/helper/`) | Python 3, faster-whisper, onnx-asr |
| `apps/obsidian/` | Obsidian plugin syncing vault notes with Content Workshop (own npm lockfile) | TypeScript, esbuild |
| `scripts/` & `.githooks/` | Public-repo guard (`scripts/check-public.sh`, `scripts/public/`), the `pre-commit` hook, and the `pre-push` type check of the commit being pushed | Bash |

Start with `apps/captions/README.md`, `SELF_HOSTING.md`, `apps/mac/README.md`, and `apps/ios/README.md`.

**Customizing for one person?** Changes for everyone go in the app's own code. Customizations for a single user's install should use a setting, pack, Headless access, or a plug-in before editing app files or forking — see [PLUGINS.md](PLUGINS.md) and `apps/captions/plugin-examples/hello`.

## Commands

```sh
pnpm install                                        # workspace lockfile (pnpm 10)
pnpm --filter @creator-toolset/captions dev         # dev server on http://localhost:43127 (open while APP_SECRET is unset)
pnpm test                                           # all test suites (turbo)
pnpm check                                          # TypeScript check (apps/captions)
pnpm build                                          # production web app build
pnpm build:mac                                      # Mac app bundle in apps/mac/build/ (Apple silicon)
pnpm test:mac                                       # Mac app tests (swift test)
pnpm build:ios && pnpm test:ios                     # iPhone simulator build and tests
pnpm --filter @creator-toolset/captions run doctor  # checks a running install (bare `pnpm doctor` is pnpm's own)
scripts/check-public.sh                             # public-repo guard (also run by pre-commit)
```

Enable repo hooks once per clone **only if `core.hooksPath` is not already configured** (do not overwrite custom local hooks):
`git config --get core.hooksPath || git config core.hooksPath .githooks`

## Core invariants

- **AI providers.** Providers are a person's own Claude Code or Codex on their own Mac, paired via the Mac app. They serve only the owning account's requests and background jobs; never share a subscription or route across accounts. The only other AI is an admin-configured local model (`apps/captions/api/local-model.ts`): text jobs only, refused on Creator Toolset Cloud, and the app never downloads, detects, or suggests models.
- **AI harness: give models wings, zero forced workflows.** Creator Toolset is model-agnostic. Build atomic capabilities, full raw-asset access, fast visual/deterministic feedback (`editor_look`, `render_check`), and first-class escape hatches (`editor_pack`, `render_sandbox`, `timeline_map_emit`) — never mandatory pipelines, forced producer–critic gates, or rigid templates that cage stronger models. High-level helpers stay opt-in. Read [docs/ai-harness-philosophy.md](docs/ai-harness-philosophy.md) before changing AI tools, MCP schemas, prompts, or editor pipelines.
- **Community carries no code.** Community shares packs (prompts, frameworks, caption styles, Home layouts) as plain data. Never let non-team users list, install, or update code through Community. Never inject pack text into an AI run with tools: every `packInstructions` call passes its job's AI driver, and runs with tools (or drivers outside `TOOLS_OFF_DRIVERS`) receive shipped packs only. User plug-ins stay local on the user's Mac; any code offered in Community is team-authored and reviewed like app code.
- **Whose keys pay.** Every paid service call (AI API keys, transcription, audio engines, research, Apify) gets its key from `keyFor` (`apps/captions/api/my-keys.ts`); never read paid service keys from `process.env` in features. Users enter their own keys (Apify included) in Settings → API keys. Server keys serve only the admin's non-AI work — except when the admin enables Team use (`serverKeyOf`, `teamAiKey` with team budget). AI calls with no provider and no own key fail with a clear setup message; Content Workshop has no API-key path.
- **Accounts and access.** With `APP_SECRET` unset, every request runs as local admin (single-user local machine only); production refuses to start without `APP_SECRET` (`api/users.ts`). Unauthenticated share-link visitors are `VISITOR` (all apps off). Enforce access at route mount (`api/boot.ts`), not inside handlers. Every sign-in or paired phone creates its own session (`api/lib/clients.ts`), listed and revocable in Settings → Computers; sign-in routes must use `setLoginCookie` (`sign-in-answers.test.ts`), server self-calls use `ownLogin`, and device tokens are never read from cookies. Display names come from `shownName` (`me.name`), never username; show credentials and Sign out only when `signsIn` (`src/lib/auth.ts`) is true. One account in the Mac app: servers accepting it (`accountTicketHost`, `GET /api/account/providers`) show it as the sole Settings → Account section and route Google/Apple/GitHub sign-in through it (`Shell.swift` `pageSignIn`) — never draw a separate Sign-ins list beside it.
- **The browser is for viewing.** People work in the Mac and iPhone apps; plain browsers are for viewing, sharing, downloading, and share links. Keep sign-in and viewable pages working in plain browsers (`apps/captions/src/components/AuthGate.dom.test.tsx`). On servers requiring sign-in, plain browsers are view-only (`viewOnlyIn`, `me.viewOnly`, `canChange`, `VIEWED` in `contracts/tools.ts`): Read-only for all tools (admins included), no assistant/chat/setup, and all writes refused except `VIEW_ONLY_WRITES` (`api/boot.ts`: own sign-in/account, reviewer comments/approval). Every new mutation checks `canChange`. Hide Mac-app-only controls (`thisMacBridge()`, `hasThisMac()`) with no browser stand-in. In code and commits, write "in the page" for web runtime and "a plain browser" for the browser app.
- **No secrets in code, docs, or fixtures.** Secrets come from env vars or mode `0600` per-user files, read via `process.env` at point of use (paid keys only via `keyFor`). List every new env var empty in `apps/captions/.env.example`. Never log or display secrets.
- **Public repo.** Everything here is public. Never include real people, businesses, hosts, domains, addresses, or account/app IDs. Use "Tiny Acrobatics" (`tinyacrobatics`) for fixtures/examples. Never name external products a feature was modelled on. `scripts/check-public.sh` enforces `scripts/public/`.
- **Files and work stay local.** Work runs locally unless marked for the server. The server serves reviews, Finals, team uploads, and proxies; it processes media only when Settings → Server video work is on, otherwise jobs wait for the user's computer (`mayRunHere`, `api/work/place.ts`). Local files index in place and upload only per the library Upload setting (manual uploads go through `mayReceive`, `api/library/upload-gate.ts`). Never auto-delete by age. Media Library is the single source; check Settings → Folders and place rows before saying a file is missing. Register any new server process, upload route, or age-based deletion in `api/prevention.test.ts` and `api/library/upload-gate.test.ts`.
- **Tests.** Colocate `foo.test.ts` beside `foo.ts`. Run changed tests, then `pnpm test` before a PR. Keep tests small and behavior-focused.
- **Keep changes small.** Delete dead feature code instead of leaving no-op switches. Each remaining tool must work on its own. Prefer the standard library and existing workspace dependencies.
- **Storage.** Put build outputs, renders, downloads, and scratch files on a dedicated external disk when available — never in the repo or home folder. Never commit `apps/captions/runtime/`.
- **Docker.** `apps/captions/Dockerfile`, `docker-compose.yml` (repo root context), `Caddyfile`, and `apps/captions/scripts/setup-server.sh <domain>`. Do not weaken container user, read-only root, or dropped capabilities without documenting why in the PR.

## Multi-agent git hygiene

Multiple agents often share this checkout on `main`; uncommitted changes you didn't make belong to another agent.

- **Stay on `main`.** Never run `git checkout -b` or `git switch` in this shared checkout (use a linked worktree if a branch is truly required). `git config creatortoolset.lockMain true` makes `.githooks/pre-commit` block commits off `main`.
- **Commit finished work.** Once tests for your changed files pass, commit your files (unless asked not to) and end your reply with the commit SHA(s).
- **Never touch other agents' files.** Commit by path (`git commit --only -- <your files>`, `git add` brand-new files first). Never `git add -A`, `commit -a`, `git stash`, `git checkout -- .`, or `git reset` files you didn't edit. In a shared file, stage only your lines via a scratch `GIT_INDEX_FILE` (`git read-tree HEAD`, `git apply --cached <patch>`, `git commit`, then `unset GIT_INDEX_FILE` and `git reset -q -- <file>`).
- **Scoped tests.** Run tests for files you changed; report unrelated failures without modifying another agent's files.
- **Push safely.** Never `git pull --rebase` or `--autostash` while other uncommitted files exist; if push is rejected, stop and report local SHAs. A push to `main` that changes `apps/captions` first type-checks the pushed commit itself (`.githooks/pre-push`, 10 to 45 s): a refusal means that commit does not compile, whatever the working tree does, so repair the commit. After pushing, check CI (`gh run list --commit "$(git rev-parse HEAD)"`); it runs on `main` and on pull requests, and on a side branch only when asked (`gh workflow run ci.yml --ref <branch>`). Servers deploying from `main` take pushes live immediately.
- **Releases.** Never release unless explicitly asked; follow `.claude/skills/ship/SKILL.md`.

## Releases

The Mac app ships on GitHub Releases and updates installed copies via Sparkle (`appcast.xml`). Only release when asked.

- **Never overwrite `/Applications/Creator Toolset.app` (or `/Applications/Creator Toolset/`)** with an ad-hoc `build-app.sh` build or invent a fake `VERSION=` ahead of GitHub Releases — that breaks Sparkle update checks because the installed version/build diverges from `appcast.xml`.
- **Local test builds** must use `apps/mac/scripts/fresh-user.sh` (`--rebuild`) or stay inside `apps/mac/build/` without touching `/Applications`.
- **Shipping a Mac app update** always goes through `apps/mac/scripts/release.sh <version>` (see `apps/mac/README.md`). It builds from a clean checkout of a pushed, CI-green `main` commit and creates a **draft** with the DMG, `appcast.xml`, and GPL FFmpeg source (never drop any of the three). Test the DMG, then publish with `gh release edit v<version> --draft=false`.
- **Versioning.** `0.<minor>.0` for features, `0.<minor>.<patch>` for fixes only; never reuse or move tags. The build number is the commit count, so release from `main` only. Use `CRITICAL=1` only for unskippable fixes (data loss, broken server link). When web changes require a newer Mac app, raise `MIN_MAC_APP` (`apps/captions/src/components/MacAppUpdateBanner.tsx`) in the same commit.

## Terminology: where work lives & where work runs

Keep these terms consistent across screens, docs, notices, and prompts:

- **Server**: where data lives (Settings → Servers).
- **Workspace**: one brand (audience, voice, CTA, context, social accounts). In code: Workshop `Project` (`api/lib/workshop/types.ts`), `projectId`, `ProjectSwitcher`, `useWorkspace`.
- **Project**: one video, reel, carousel, or ad (`SessionMeta`, Caption Studio / Review project; AI Editor uses **edit**). A **piece** is one written document (`Document`). **Team** is the people sharing a server (`contracts/workspaces.ts`), not a level above workspaces. Never show "project" for brand-level or "session" for project.
- **Places** (`contracts/places.ts`): **Here** (player shows `Original`), **Away** (`Proxy`, disk "isn't connected"), **Gone** ("Missing here"), **Reconnect** ("Find missing files"). Code uses `rootKey`, `root_rel`, `version_places`; on screen never say "root", "place", "relink", "offline media", or "device".
- **Server kinds**: read `CT_SERVER` only via `api/lib/env.ts` (`serverKind()`, `hasTeam()`, `isCloud()`) — **This Mac** (`mac`, `CT_LOCAL=1`), **A Server** (`server`), **Creator Toolset Cloud** (`cloud`). Never inspect `CT_SERVER`, `CT_MODE`, or `CT_LOCAL` elsewhere.
- **Computer**: a Mac/PC signed in via the app, or a Linux helper (code: `device`, `relay`, `helper`). On screen and in prose say "computer" or "their Mac", never "paired Mac" or "device".
- **Work vs. AI**: **Work** is media processing (indexing, proxies, transcripts, editor steps, exports); **AI** is LLM calls (`aiFor`, `api/ai-complete.ts`). Check the code (`api/editor/engine.ts`, `api/library/worker.ts`, `contracts/devices.ts`) rather than guessing which machine runs a job.

## Working in the code

- **Routing & types**: `api/*.ts` exports Hono apps mounted with account gates in `api/boot.ts`; client routes live in `src/App.tsx`; per-account tools in `api/users.ts` (`TOOLS`); shared types in `contracts/`.
- **UI, Settings, and wording**: Follow [docs/ui-guidelines.md](docs/ui-guidelines.md) for layout, Settings structure, controls/saving, and copy. Enforced by `apps/captions/src/components/settings/section-titles.test.ts`, `apps/captions/src/components/settings/settings-wording.test.ts`, and `apps/captions/src/app-wording.test.ts`.
- **Plug-ins**: Compiled via `scripts/plugins.mjs`, or loaded from folders on This Mac via `scripts/plugin-build.mjs`, `api/lib/folder-plugins.ts`, `src/lib/folder-plugins.tsx`, and `apps/mac` `Plugins.swift`. Read the plug-in list at render time, never module load; failing folder plug-ins are skipped and reported without crashing the app.
- **Undo**: Reversible mutations (status, place, trash, pin) call `undoable(what, back, count)` (`src/lib/undo.ts`) after server confirmation; irreversible deletes get none.
- **Background queues**: Preserve env-configured concurrency limits on long-running work (exports, enhancement, Mac relay).
- **Status transitions**: Define each status union once (`contracts/` or an `as const` array imported by the client) next to its `Moves` table (`contracts/transition.ts`, `api/lib/transition.ts`). Write via `move()` / `canMove()` (routes answer 409; checked by `transition.test.ts`). Reads never write — reconcile stale `running`/`processing`/`thinking` once at startup.
- **Async stale checks**: Verify work is still wanted before writing:
  - SQLite: conditional updates (`WHERE id = ? AND state = 'running'`, e.g. `api/library/jobs.ts`).
  - UI: track in-flight state in React state so buttons disable while running (a ref alone is not enough), and drop stale or cancelled responses.
  - Mac/iPhone apps: after an `await`, verify the server, token, or run still matches before assigning.
