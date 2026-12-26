# Creator Toolset context for external assistants

Run `scripts/ct-context.mjs` with Node 22 or newer. It uses built-in Node modules. Use the server that owns the material and the ID of the intended workspace. A full key comes from standard input or a private file (mode 0600). Supply the server's base URL, without the API path.

```sh
node scripts/ct-context.mjs --server "$server" --workspace "$workspace" list --query "camera move" < "$key_file"
node scripts/ct-context.mjs --server "$server" --workspace "$workspace" get "$item" --key-file "$key_file"
node scripts/ct-context.mjs --server "$server" --workspace "$workspace" sync "$skills_directory" < "$key_file"
node scripts/ct-context.mjs --server "$server" --workspace "$workspace" import references.json < "$key_file"
```

**Discover.** List walks all pages and returns a JSON array of summaries. Filter by `--query`, `--kind`, `--production`, `--related` or an exact `--source`. Use `--from 12.2 --to 13` to find overlapping ranges and point notes in seconds, excluding the end. Get takes a returned ID and optionally `--revision N` for an available revision. Use these commands directly from a harness that reads context on demand.

**Mirror skills.** For a harness that discovers local skills, run sync at startup or whenever the workspace changes. Choose a separate directory per account, server and workspace. Each enabled skill gets a folder with a stable ID suffix, a `SKILL.md` file and a revision entry in the directory's private `.ct-context.json` manifest. Only text is mirrored. Keep the manifest alongside the files. Sync updates unchanged copies, removes unchanged copies of disabled or renamed skills, and leaves local modifications and other files alone. The JSON report lists conflicts and returns exit code 2 if any remain. A modified copy remains available to the harness until you move or edit it yourself. Changes in this directory never overwrite the server's skills.

**Save references.** Import takes a JSON array and creates new records each time. Store the original locator, why you kept it and any relevant time range in seconds. The command sends the listed fields only. It does not upload media or fetch links.

```json
[
  {
    "kind": "reference",
    "title": "Tiny Acrobatics opening",
    "source": "archive/opening.mov",
    "reason": "Watch the camera continue through the cut.",
    "start_s": 3.2,
    "end_s": 6.7,
    "tags": ["camera", "match cut"]
  }
]
```

## Capture and recall

In Settings → Memory → Creative references, use **Import older chats** to recover material from retained Assistant chats in the selected workspace. Messages already indexed are skipped. **Import JSON** accepts the same array as the CLI. **Add reference** can record a correction, a decision, an example or a new question. Open a record to see the original words, timing, outcome and earlier revisions. Editing a record creates a revision. Deleting it removes all its revisions and any saved picture. Skills, rules and Workshop files open read-only here and stay editable in their original settings.

New Assistant messages automatically keep supplied links, file and Media Library pointers, tagged items, pictures and pasted text with a chat and message ID. Pictures and pasted text are saved separately from the chat, so deleting the chat leaves those references intact. URLs, folders and media pointers still need the original and appropriate access. A file path alone never uploads a file. The index is personal within the workspace, even when several people use it. Workspace skills and documents follow their existing visibility.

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
- `production_attach` connects an existing Review upload to any subset of shot groups, music, effects, responses and output dependencies. Send arrays or CSV text. Include `version_id` and `revision` from `production_history` to detect reorderings and concurrent edits. Supplied sections replace earlier ones unless appending responses. Recording a response leaves the comment and approval unchanged.
- `feedback_trace` finds original comments, possible matches and logged responses. `production_history` with `version`, `compare_to` and `handles_s` compares declared inputs and timing and gives ranges to inspect. Files outside the declared dependencies may still need checking.
- `scene_inspect` samples one or two ranges, each with `start_s`, `end_s` and either `version_id` for media, `review` and `n` for Review, or `edit` and `version` for an edit. Choose different regions for a moving subject and background. Movement estimates and frame deltas help locate changes. Inspect the actual frames before drawing a conclusion.
- `voice_check` with `audition: true`, ordered `version_ids` and corresponding `ranges` of `in_s` and `out_s` returns existing audio to clients that support MCP audio. Follow `audition_offset_s` for longer comparisons. This does not generate another take. Supported narration voices can save clone strength separately from stability.
- `editor_render` can preview a local draft with `range: {in_s, out_s, handles_s}`. It reports the file, actual frame coverage and reuse. Planned edits require a matching full preview. The range stays out of Review. Inspect it with file-relative times.

## HTTP

Use the same full key and workspace header as the CLI. `GET /api/context` accepts `q`, `kind`, `production`, `related`, `source`, `from_s`, `to_s`, `limit` and `offset`. Follow `next_offset` when present. Use `GET /api/context/:id` for a record and `GET /api/context/:id/image` for a saved picture. `POST /api/context` takes a record or array. `PUT /api/context/:id` takes a replacement with the current revision. `DELETE /api/context/:id?revision=N` removes a saved record at that revision. `POST /api/context/from-chats` indexes retained messages on demand.
