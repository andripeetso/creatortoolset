# Creator Toolset context for external assistants

Run `scripts/ct-context.mjs` with Node 22 or newer. It uses built-in Node modules. Use the server that owns the material and the ID of the intended workspace. A full key comes from standard input or a private file (mode 0600). Supply the server's base URL, without the API path.

```sh
node scripts/ct-context.mjs --server "$server" --workspace "$workspace" list --query "camera move" < "$key_file"
node scripts/ct-context.mjs --server "$server" --workspace "$workspace" get "$item" --key-file "$key_file"
node scripts/ct-context.mjs --server "$server" --workspace "$workspace" sync "$skills_directory" < "$key_file"
node scripts/ct-context.mjs --server "$server" --workspace "$workspace" import references.json < "$key_file"
```

## Connect a project

A project connection is optional. The local Headless setup can give you the command for an installed app. Or run the helper directly from this checkout. Give each client, workspace and project a separate private connection directory outside the project.

```sh
node scripts/ct-context.mjs connect "$profile" --client claude --root "$project" \
  --server "$server" --workspace "$workspace" --key-file "$key_file" \
  --production "Tiny Acrobatics" --production-id "tiny-opening" --capture links
node scripts/ct-context.mjs doctor "$profile"
node scripts/ct-context.mjs launch "$profile" -- --help
node scripts/ct-context.mjs launch "$profile"
node scripts/ct-context.mjs flush "$profile"
node scripts/ct-context.mjs disconnect "$profile"
```

- Choose `claude` or `codex`. Arguments following `--` go to the installed client. Launch provides MCP configuration for this invocation. Each host decides which hooks to run. Its own trust settings still apply.
- Capture defaults to `off`. Choose `links` for URLs or `prompts` to keep the user’s words including feedback without a link. Submitted events are queued in the private profile before delivery. A stable host event ID enables deduplication. A host without one gets a fresh observation per submission. No hook can recover a prompt it never received.
- Doctor shows the live connection, a test of write support using an import preview, tools offered by the server, observed hooks and pending deliveries. A listed capability says nothing about whether the host used it. Flush retries queued events. The profile records the first capture time before delivery. A deleted record stays deleted on retry and does not stop other deliveries. If two different payloads share an event ID, CT keeps the conflicting copy in the outbox and continues delivering other events. Disconnect leaves credentials, unsent records and changed local files alone. A credential change requires reconnecting to the same account.
- Clients that negotiate native skills can list and open them over MCP. A client without native skills, including a print or SDK run, can always use the context tools on an enabled server. Add `--mirror "$skills_directory"` to connect if the host discovers skills from that folder. Initial hints can be shorter than the full catalog. Enabled skills remain readable by ID. Nothing requires using a particular skill.

## Search and import

**Discover.** List walks all pages and returns a JSON array of summaries. Filter by `--query`, `--kind`, `--production`, `--related` or an exact `--source`. Use `--from 12.2 --to 13` to find overlapping ranges and point notes in seconds, excluding the end. Get takes a returned ID and optionally `--revision N` for an available revision. Use `--all-revisions` with list to include earlier saved versions, and `--history` with get for linked material. History pages use `--history-offset` and `--history-limit`. Filter on `--tag`, `--production-id`, `--edit-id`, `--workshop-id`, `--review-id`, `--version-id`, `--sha256` or `--relation`. Use `--mode literal` for a phrase, `--mode lexical` for substring matching, or `--order oldest` or `newest` for chronology. The default ranks the authorized snapshot using SQLite full-text search where available. A missing original date falls back to the stored update time. Use these commands directly from a harness that reads context on demand.

**Mirror skills.** For a harness that discovers local skills, run sync at startup or whenever the workspace changes. Choose a separate directory per account, server and workspace. Each enabled skill gets a folder with a stable ID suffix, a `SKILL.md` file and a revision entry in the directory's private `.ct-context.json` manifest. Only text is mirrored. Keep the manifest alongside the files. Sync updates unchanged copies, removes unchanged copies of disabled or renamed skills, and leaves local modifications and other files alone. The JSON report lists conflicts and returns exit code 2 if any remain. A modified copy remains available to the harness until you move or edit it yourself. Changes in this directory never overwrite the server's skills.

**Save references.** Import takes a JSON array. Rows with their own event IDs keep them in mixed batches. The remaining rows use the identity of the whole file. An explicit batch key covers every row. Use `import references.json --dry-run` to inspect receipts. A new, ambiguous, existing, conflicting or deleted entry is identified per row. Ambiguous means similar material has no matching receipt. It will be saved separately on import. An unchanged batch can be replayed after an interruption. Use a new `--event-id` for a distinct observation, even of the same URL. Reusing that ID with changed content returns a conflict. Store the original locator, why you kept it and any relevant time range in seconds. The command sends the listed fields only. It does not upload media or fetch links.

```json
[
  {
    "part_id": "take",
    "kind": "reference",
    "title": "Tiny Acrobatics opening",
    "source": "archive/opening.mov",
    "reason": "Watch the camera continue through the cut.",
    "start_s": 3.2,
    "end_s": 6.7,
    "tags": ["camera", "match cut"]
  },
  {
    "kind": "decision",
    "title": "Keep the landing visible",
    "text": "Use this move only when both feet stay in frame.",
    "relations": [{ "type": "derived_from", "id": "@take", "actor": "Editor" }]
  }
]
```

Use `@part_id` for links inside one batch, including forward links. Elsewhere use a saved record ID. A typed relation can pin a revision and identify the person or process that interpreted it. Relations include `supports`, `contradicts`, `supersedes`, `illustrates`, `responds_to` and `derived_from`. Preserve exact words separately in `quote`. Times are on the identified source. A shared production name alone never joins two records.

## Capture and recall

In Settings → Memory → Creative references, use **Import older chats** to recover material from retained Assistant chats in the selected workspace. Messages already indexed are skipped. **Import JSON** accepts the same array as the CLI. **Add reference** can record a correction, a decision, an example or a new question. Open a record to see the original words, timing, outcome and earlier revisions. **Show related records** lets you inspect a linked source without losing your edits. Editing a record creates a revision. Deleting it removes all its revisions and any saved picture. Skills, rules and Workshop files open read-only here and stay editable in their original settings.

Select records to export a JSON array with source details and links. Exporting one saved revision uses the same format. Skills download as SKILL.md and other live documents as Markdown. Media stays in the library. Exports carry the media version ID and fingerprint when known. CT checks availability again in the destination. Links within the export can resolve in a fresh import. Links to omitted items or omitted revisions retain their original IDs. Keep the original store for complete revision history.

Retained chat text is searchable as observations. Removing the chat removes those live observations. Saving an independent reference keeps it available separately. New Assistant messages automatically keep supplied links, file and Media Library pointers, tagged items, pictures and pasted text with a chat and message ID. Pictures and pasted text are saved separately from the chat, so deleting the chat leaves those references intact. Eligible personal uploads are preserved in the Media Library. Shared and plug-in libraries keep a pointer unless the person adds the media. Check the attachment status on read for a pending upload, original, proxy, disconnected disk or unavailable material. URLs and folders still need the original and appropriate access. A file path alone never uploads a file. The index is personal within the workspace, even when several people use it. Workspace skills and documents follow their existing visibility.

For an external harness, connect the server's MCP endpoint or use the CLI. The server cannot see a local conversation on its own. A prompt submission hook can pipe a JSON event with a string `prompt` into this command. Run it from the checkout or use the script's absolute path.

```sh
node scripts/ct-context.mjs --server "$server" --workspace "$workspace" --key-file "$key_file" capture --production "Tiny Acrobatics"
```

Capture saves distinct HTTP and HTTPS links in that prompt. It sends no chat history, makes no request when there are no links, and prints nothing on success. Include `--quote` to keep the full supplied prompt with the links. For non-link material or a particular interpretation, use the structured import or `reference_add`. Each submission is a new observation, so a repeated example can carry a different reason.

## Tools a model can choose

When a client asks for a compact tool list, `tools_enable` with `domain: "assistant"` exposes the context tools. Use `editor_admin` for production and scene tools. Ordinary full clients can call them directly.

- `context_search` searches enabled personal, workspace and configured video skills, memory rules, Workshop instructions, documents and saved material. Filter by `production`, `kind` or a related ID. Search returns excerpts. `context_get` opens complete records with optional `revision`, character `offset` and `length`. Live items reflect current settings. A mirror can be refreshed with `sync`.
- `reference_add` saves one record or an array in `entries`. Types include `reference`, `example`, `truth`, `hypothesis`, `preference`, `decision`, `production` and `result`. Keep source words in `quote`, interpretation in `reason` and subsequent evidence in `outcome`. Put context IDs in `related` for backlinks. To update, supply the full record with its ID and current revision. Concurrent edits return a conflict. The type represents the writer's classification.
- `reference_inspect` also returns an attached picture where available. `reference_compare` takes `id` and `other` with optional `revision` and `other_revision`. Use the same ID twice to see how a decision evolved.
- `production_attach` connects an existing Review upload to any subset of shot groups, music, effects, responses and output dependencies. Send arrays or CSV text. Include `version_id` and `revision` from `production_history` to detect reorderings and concurrent edits. Supplied sections replace earlier ones unless appending responses. Recording a response leaves the comment and approval unchanged. `production_history` with a version lists known map revisions. Add `map_revision` to open a prior one. History starts at the first retained snapshot. The current approval identifies the upload it covers.
- `feedback_trace` finds original comments, possible matches and logged responses. `production_history` with `version`, `compare_to` and `handles_s` compares declared inputs and timing and gives ranges to inspect. Files outside the declared dependencies may still need checking.
- `scene_inspect` samples one or two ranges, each with `start_s`, `end_s` and either `version_id` for media, `review` and `n` for Review, or `edit` and `version` for an edit. Choose different regions for a moving subject and background. Movement estimates and frame deltas help locate changes. Inspect the actual frames before drawing a conclusion. To compare a join, give the original source range and a range around `join_frame / fps` in the rendered edit. Add `audition: true` for matching audio clips. The result identifies each audio source or reports it unavailable. Continue longer ranges with `next_audition_offset_s` as `audition_offset_s`.
- `voice_check` with `motion: true` returns picture measurements for pauses without changing the edit. Timing comes from waveform peaks when available, otherwise from words or transcript segments. A gap between words alone cannot establish silence. New picture scans keep the mean grey change between successive frames. `peak_delta` is the largest change in the interval on a 0–255 scale. Older scans can supply only `motion`, the highest relative shot average overlapping the interval. Missing values are unknown. Movement can come from a gesture, a camera move or a cut.
- For raw movement in arbitrary intervals, give `voice_check` ordered `version_ids`, matching `ranges` of `in_s` and `out_s`, and `motion_samples: true`. No speech is required. In `range_motion.samples`, grey delta i compares the sample at `(first_frame + i) / fps` seconds with its predecessor. Partial data ends at `measured_until_s`. Check `motion_basis` and `timing_evidence` separately. Measured quiet means the waveform stayed below the detection threshold. Unknown means insufficient evidence.
- `timeline_compose` accepts `{"short":{"version_id":"take","in_s":2,"out_s":24,"pauses":"still","keep_at_s":[9.5]}}` for an editable portrait cut. A supplied `edit` targets an existing draft and replaces its tracks. Omit it to create an edit. Set `short.plan_only` for tracks and measurements without saving, or top-level `render: false` to save without rendering. Existing word timings supply preview captions unless `short.captions` is false. The result reports missing captions. Compare `requested_s` with frame-aligned `source_s`, and each `requested_removal_s` with `removed_s`. The report flags words crossing the chosen edges and identifies inferred frame rates. A queued response gives planned timing. The filed Review version carries actual render measurements in `editor_view`.
- Pass top-level `caption_style` with a short, or use it independently on an existing edit. For example, `{"edit":"cut","caption_style":{"font":"Inter-Bold.ttf","size":0.05,"y":0.75,"emphasis":["jump"],"emphasis_color":"#FFD700","offset_s":0.1},"render":false}` updates the draft without recutting or rendering. Size is relative to picture height. Coordinates locate the center. Emphasis colors matching cues. Use `max_chars`, `max_duration_s`, `color`, `outline` and `visible` as needed, or adjust each voice clip’s `captionStyle` directly. The timeline ZIP includes editable SRT text and timing for visible word captions. The draft export also accepts `format=srt`. Styling stays in the draft.
- Pause removal is optional. `keep` preserves all gaps by default. `quiet` shortens detected gaps. `still` keeps gaps with movement or missing picture coverage. Each removed gap includes a `restore_pause` object. Pass it with `edit` and `version` to `timeline_compose` to restore just that join. This linked ripple trim also works on ordinary cuts between two ranges of one source.
- In the app's chat, `offer_choices` accepts `openings` in answer order. Each can be a library range (`version_id`, `in_s`, `out_s`) or an existing range preview (`edit`, `version`, `artifact`). Playing one sends no answer. A choice sends its label and keeps the selected range in conversation history. Edited choices retain the draft revision, artifact, requested timeline range, rendered coverage and playback-relative times. Additional plain answers and free text remain available.
- `voice_check` with `audition: true`, ordered `version_ids` and corresponding `ranges` of `in_s` and `out_s` returns existing audio to clients that support MCP audio. Follow `audition_offset_s` for longer comparisons. This does not generate another take. Supported narration voices can save clone strength separately from stability.
- `editor_render` takes `edit`, `version` and `range: {in_s, out_s, handles_s}` for ordinary and planned cuts. It reports coverage, reuse and an artifact ID, or queues work on an eligible computer. Poll with the same edit, version and artifact. Add `cancel: true` to cancel. Open the authenticated playback URL, or use the local file when returned. Inspect the artifact with `render_check` or `scene_inspect` using file-relative times. Repeat a queued check to read its result. A short mix can have different normalization from a full master. No range creates a Review upload.

## HTTP

Use the same full key and workspace header as the CLI. `GET /api/context` accepts `q`, `kind`, `production`, `related`, `source`, `from_s`, `to_s`, `limit` and `offset`. Follow `next_offset` when present. Use `GET /api/context/:id` for a record and `GET /api/context/:id/image` for a saved picture. `POST /api/context` takes a record or array. `PUT /api/context/:id` takes a replacement with the current revision. `DELETE /api/context/:id?revision=N` removes a saved record at that revision. `POST /api/context/from-chats` indexes retained messages on demand.

For advanced search pass `mode`, `order`, `all_revisions=true`, `tag`, `relation` or the identifier filters above with underscores. A record read with `history=true` includes direct links, shared identifiers and available live feedback. Follow each section's `next_offset` with `history_offset`. Use `history=related` for linked records alone. Missing targets, unavailable revisions and inaccessible live links appear under `unavailable`. `GET /api/context/export` takes repeated `id` parameters or a `production_id`. For large selections use the read-only `POST /api/context/export` with a JSON array of IDs. Add `?revision=N` for a single historic record. Use `GET /api/context/:id?format=markdown` for the canonical skill Markdown. `GET /api/context/catalog` returns scoped skill bodies, digests and a snapshot revision. Use the ETag with `If-None-Match` to skip unchanged snapshots. POST supports `dry_run=true` and an `Idempotency-Key` header or `event_id` query parameter. Retain the receipt. To undo an import, delete only records marked created with the exact returned revision. Leave later edits intact.
