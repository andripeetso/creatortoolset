# Creator Toolset: the web app

The web app and server behind [Creator Toolset](../../README.md). One React single-page app and one Hono
server, so every tool shares a sign-in and a data folder. Each tool has its own route and its own API module.

| Route | Tool | API module |
|---|---|---|
| `/captions` | Caption Studio | `api/projects.ts`, `api/exports.ts`, `api/transcribe.ts`, `api/caption-layout.ts` |
| `/enhance` | Audio Enhancer | `api/enhance.ts` |
| `/review` | Review | `api/review.ts` |
| `/stories` | Story Splitter | `api/stories.ts` |
| `/design` | Designer | `api/designs.ts` (the check on every value: `api/lib/design-check.ts`) |
| `/video-notes` | Video Notes | `api/clips.ts` |
| `/guides` | Guide Builder | `api/documents.ts` |
| `/analyzer` | Content Analyzer | `api/instagram.ts` |
| `/workshop` | Content Workshop | `api/workshop.ts` |
| `/editor` | AI Editor | `api/editor/` |
| Settings → Providers | AI providers | `api/providers.ts`, `api/devices.ts` |

`api/boot.ts` mounts the routes, applies the sign-in gate and the per-account tool switches, and serves the
built app. Feature notes are in `docs/features/`; the design notes for each tool are in `docs/`.

## Built-in video skills

Describe the intended video in Assistant, or type `/` and choose a skill. The ten built-in video skills
are on by default. In **Settings → Skills**, edit their instructions, switch individual skills off or reset one
or all to the current defaults. Changes apply to this account across workspaces. Reset leaves personal skills
and downloaded packs intact. Find packs with more skills in **Community → Skills**.

For example, choose **Online documentary** to plan a film from interviews, a script
or archival footage. To cut a reel from that film, choose **Talking short**. The process follows the output.
Give any style choices in the brief or use an editing style. A new opening can have its own treatment while
retaining the approved narration.

The built-in processes in `contracts/video-skills.ts` are available without an import. They use no personal
skill slots. The Assistant opens the matching process through `editor_guide`. The Editor uses the cut guidance
when choosing takes and shots, and the review criteria when checking a first cut. Personal skills still apply.

### Continuing an edit on another computer

Use the same server, account and workspace on both computers. Save reusable guidance in **Settings → Skills**.
The Assistant and connected editors with Full access can read the enabled Assistant references from that server.
The server does not install files on another computer or import private instructions from an unrelated folder.

- Connected editors receive reference names and usage hints at connection time. Call `editor_guide` with the original brief and matching `skills` to get current text and revisions. Use `edit` to bring back saved direction and feedback, and `history: true` to find earlier Review cards. Pass the workspace id or send `X-CT-Workspace` to keep a particular workspace selected.
- For media stored on several computers, `media_get`, `media_inspect` and `editor_pack` list the account’s indexed originals. Assistant uses the computer running the reply. Outside clients can send its id in `X-CT-Computer`. Without that header, check which computer holds the suggested path.
- Use `editor_coverage` with `previous` and `voice` to compare original ranges. Include input times for moving graphics. Supply `captions`, `labels` and `fps` to check intersections over the supplied intervals. For app edits, `editor_delivery` reports reuse against filed cuts and `editor_pack` and `render_check` flag speech trims against available source words.
- Use `get_review` with `frame_offset` to continue through timed comments. Its optional `checks` list counts unique comment ids per output and names missing ones. These are reported checks. Listen across joins and inspect the actual exported transitions.

## Sound effects in connected editors

Assistant and external MCP clients can ask Codex on the account owner's computer to generate a custom effect and place it on a draft. Use a signed-in Codex installation with ChatGPT Sound enabled. A remote server needs an online computer running a version of Creator Toolset that supports Sound. The server never uses a teammate's subscription.

For example, call `sfx_add` with this request to stage a sound at 4.2 seconds.

```json
{
  "edit": "<edit id>",
  "version": "v1",
  "sounds": [
    { "at": 4.2, "provider": "chatgpt", "prompt": "One brass coin landing on wood, close and dry", "seconds": 1.8 }
  ],
  "render": false
}
```

The WAV goes into the workspace's Sound effects folder. Identical prompts and durations reuse the same take for that account and library. Repeat only the cues returned in `pending` to finish placing them. Short effects align to their measured onset by default. For ambience use `align: "start"`. Check the mix before calling `editor_render`.

A client with its own ChatGPT Sound tool can also generate the WAV itself. Import it with `use_file` using `to: "library"` and `sound: "effect"`. For a remote server, outside clients send the file with `upload_file` first. Pass the returned audio `version_id` and `at` in a sound entry to place that exact recording. Neither this path nor an explicit ChatGPT request calls ElevenLabs. A prompt without a provider keeps the existing library, free catalog and ElevenLabs lookup order.

## Personal skills in Assistant

Ask Assistant to save a reusable method, for example “Save this as a skill for how I open a film.”
If your intent is unclear, Assistant can offer **Draft a personal skill**. Choosing it requests a draft.
Open **Review skill** to see your message, the reason, scope and full draft. Edit the text, then choose **Save skill**
or **Dismiss**. New skills belong to you and apply in the chat's workspace. With no workspace they apply
everywhere. An update keeps the existing scope, which can include other workspaces. Use **Undo** after a save
or open **Version history** from a personal skill's menu in **Settings → Skills** to restore earlier text.
Personal skills supplement the built-in guidance. They stay separate from shared skills and Community.

When importing a skill in **Settings → Skills**, the file’s `description` header fills **When to use it**.
Describe the request that should open the skill, for example “Use when editing a recorded interview.”
For files without a description, the form keeps an existing usage line or suggests one from the file’s
usage notes, a matching built-in skill or the skill name. You can edit it before saving.

**Skill suggestions** starts off in each workspace. Turn it on to let Assistant look for repeated feedback in
your approved edits with an editing style during video work. You can exclude individual skills from suggestions.
Each suggestion shows your words from two different edits and needs the same review. Dismissed suggestions
stay dismissed until there is new feedback. Asking directly for a draft works with suggestions off.
A short standing preference can still go in Memory.

## Documentary projects

In Assistant, describe the moment you need, including the era, action and duration. Choose the Media folder and computer in Settings → Folders. The Assistant can use a selected top-level Media Library folder for project membership. If it is the old A-roll group, verify the folder before binding it. Binding keeps the children and gives A-roll a separate home. Undo is available. Project membership and source category are independent.

The `documentary_sources` tool starts with `destinations`. It lists the current library, folders, available skills and guidance opened during this turn. Choose the group with `bind` and the project with `project`. Save a numbered script and separate performance plan with `script`. Approval of the wording, starting production and spending voice credits each have their own step.

Use `local` first. For gaps use `search`, `inspect` and `acquire` with original times in seconds. The selected computer needs FFmpeg and FFprobe. YouTube search and transfer use yt-dlp. Page capture uses Chromium. An acquisition goes into Imports under the selected Media folder. Keep the job ID to check `status`, `retry` or `cancel`. Reusing the same verified range adds a project membership. Existing originals stay where they are.

Use `media_look` for exact frames and `moment` for the evidence and decision. The Media Library shows project shots and outstanding gaps. Use `credits` with an edit for the current draft, or include the Review ID and version number to read a filed shot list. The list includes speech-timed captions when narration has word times. Earlier Review versions retain their own lists.

## Run it locally

Requirements: Node.js 22 or newer, pnpm 10 (from the repository root, `corepack enable`), and `ffmpeg` (6.1 or newer) and `zip`
on your PATH.

```sh
pnpm install                                   # from the repository root
pnpm --filter @creator-toolset/captions dev    # http://localhost:43127
```

No `.env` is needed. With `APP_SECRET` unset, sign-in is off and everything runs as the local admin. Projects
are kept in `~/.caption-studio` (override with `DATA_DIR`).

On a fresh install, **Try a sample** opens a video with editable captions. Drop one of your videos to
caption it locally with Whisper. The first download is about 300 MB. **Continue without captions** lets
you work on the video immediately. Open **Try captions** to retry later. Manual editing and writing
work without AI. Add your own service keys under **Settings → API keys** as needed.

## Run it on a server

[SELF_HOSTING.md](../../SELF_HOSTING.md) covers the whole process: the domain, the environment, the Docker kit
([`Dockerfile`](Dockerfile), [`docker-compose.yml`](docker-compose.yml) and [`Caddyfile`](Caddyfile), which serves
HTTPS), the first admin account, backups and updates. Once it is running:

```sh
docker compose exec app node scripts/doctor.mjs     # checks the install and says what is missing
```

Outside Docker, the same check is `pnpm run doctor -- --url https://your.site` from this folder. (Plain
`pnpm doctor` runs pnpm's own command of that name, so use `pnpm run doctor`.)

## Accounts

With `APP_SECRET` set, the server creates the owner account (`admin`, or `ADMIN_USERNAME`) at first
start. Sign in with `APP_SECRET` as the initial password and change it in **Settings → Account**.
Production requires `APP_SECRET`. On a team server, use **Settings → Team** to invite other people.

A plain browser on a server with sign-in can view and download work. On a Mac, **Open in Creator Toolset**
opens that server in the app for editing. Joining in a browser still leaves the first-run picker available
in the app for an account with no workspace and unfinished setup.

Accounts are kept in `users.json` under `DATA_DIR`. There is no database to run.

## Scripts

```sh
pnpm dev          # dev server with hot reload (port 43127)
pnpm build        # production build: dist/public (the app) and dist/boot.js (the server)
pnpm start        # run the production build (needs APP_SECRET set for a public server)
pnpm check        # TypeScript
pnpm test         # vitest: the unit and API tests
pnpm lint         # eslint
pnpm run doctor   # check a running install (--url to choose the address)
```

`scripts/` also holds the install scripts for the native tools that the Docker image does not build
(video fingerprints, see `docs/video-fingerprints.md`), and the evaluation and benchmark scripts for the
caption and Workshop writing.

## Layout

- `src/`: the React app. `src/App.tsx` lists the routes.
- `api/`: the Hono server. `api/lib/` holds the logic shared by the routes.
- `contracts/`: types shared by the client and the server.
- `public/`: static files (fonts, icons, the web app manifest, the service worker).
