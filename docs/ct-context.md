# Creator Toolset context for external assistants

Run `scripts/ct-context.mjs` with Node 22 or newer. It uses built-in Node modules. Use the server that owns the material and the ID of the intended workspace. A full key comes from standard input or a private file (mode 0600). Supply the server's base URL, without the API path.

```sh
node scripts/ct-context.mjs --server "$server" --workspace "$workspace" list --query "camera move" < "$key_file"
node scripts/ct-context.mjs --server "$server" --workspace "$workspace" get "$item" --key-file "$key_file"
node scripts/ct-context.mjs --server "$server" --workspace "$workspace" sync "$skills_directory" < "$key_file"
node scripts/ct-context.mjs --server "$server" --workspace "$workspace" import references.json < "$key_file"
```

**Discover.** List walks all pages and returns a JSON array of summaries. Filter by `--query`, `--kind`, `--production` or `--related`. Get takes a returned ID and optionally `--revision N` for an available revision. Use these commands directly from a harness that reads context on demand.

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
