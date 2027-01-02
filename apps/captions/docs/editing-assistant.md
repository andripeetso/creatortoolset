# Editing context and review

Open a saved timeline and choose **Edit details**. The panel describes the saved version. Unsaved timeline changes remain separate. Each feature can be used independently.

- **Mark a point** pauses a matching filed video. Select a point, optionally choose a layer active at that frame, then choose **Ask about this**. Type the change in chat. The quote includes the edit, version, revision, frame, time and normalized image coordinates. A point by itself does not identify a layer. Layer keys identify occurrences within a revision and can change after a trim.
- **Compare versions** opens the existing comparison viewer near the chosen moment when earlier Review versions are available. After a ripple edit the same time may be a different shot. For correspondence use `feedback_trace` or `production_history`.
- **Check render** runs the existing full technical check. Findings with timestamps can seek to the corresponding moment in a matching video. The latest full report per draft is advisory. If saving fails, the panel shows the new findings with a warning. Reopening it shows the last saved report. A changed revision, missing preview or replaced file marks the previous evidence out of date. Frame extraction alone says nothing about creative quality. Local path checks and range checks do not replace the full report.
- **My editing preferences** applies to your account across versions of one edit. Save a note to carry it into later turns, or clear it and save. Long notes appear as an excerpt in chat context. The full note stays available through `editor_guide`. Permanently deleting the edit removes its notes. Notes are suggestions. Review comments do not silently become preferences.

The assistant receives a compact summary on an edit chat or an editor page. An automated edit request uses its target version first. For interactive work, an explicit version on the matching page wins. Otherwise the most recently saved draft is labeled as a fallback. To inspect a particular draft through MCP, call `editor_guide` with the brief, edit and version.

## Reference analysis

Set `reference_profile: true` on `media_inspect` for a library reference. It uses existing analysis to summarize the opening, speech cadence, stretch lengths and camera labels. Unanalyzed sections remain unknown. Set the same option on `scene_inspect` for a sampled palette, luminance, frame changes and movement. Give two ranges to compare a reference with a cut. Use comparable sample intervals and crops. Each profile describes one page of samples. Narrow a range around a change for more detail.

Typography, transitions, narrative intent, music and effects need interpretation. The frame sheets, timed transcript and optional audio excerpts are available to the model. A large colour change alone cannot confirm a cut.

## Private paired benchmark

Run from the captions app folder with Node, FFmpeg and FFprobe. Use an external working directory for the manifest, footage, exports, ballot and report. No provider calls are made. Prepare two MP4 exports per case with the same footage and brief. Vary one thing at a time, such as the editing instructions, model or tools. Keep the candidates' identities out of the brief and visible video.

Example manifest with illustrative values

```json
[
  {
    "id": "revision",
    "brief": "Move the second title up. Preserve the first title and speech timing.",
    "runs": [
      { "variant": "baseline", "file": "one.mp4", "seconds": 92, "cost": 0.18, "corrections": 2, "firstCutApproved": false, "unintendedChanges": 1 },
      { "variant": "candidate", "file": "two.mp4", "seconds": 74, "cost": 0.16, "corrections": 0, "firstCutApproved": true, "unintendedChanges": 0 }
    ]
  }
]
```

Paths are relative to the manifest. Use the same currency and time basis throughout. Omit unknown measurements. The report counts how many runs supplied each measure.

```sh
node scripts/edit-benchmark.mjs prepare "$WORK/cases.json" "$WORK/pair"
node scripts/edit-benchmark.mjs score "$WORK/pair" "$WORK/ballot.json" > "$WORK/results.json"
```

Between commands, open the generated review page, watch both sides with sound, choose left, right or tie, and save the text from **Show ballot** as the ballot file. The tool randomizes sides per case and writes neutral file names. Keep the key separate from the reviewer. Copies preserve embedded metadata. The report combines preferences, per-case findings, wins, ties, approval rate and mean operating measures. Technical flags are prompts to inspect the video, never automatic votes.

Suggested cases for repeated comparisons

| Footage | Brief | What to inspect |
| --- | --- | --- |
| Interview | Shorten an answer while preserving meaning | Speech joins, pacing |
| Demonstration | Keep the full movement visible | Framing, occlusion |
| Documentary | Support a claim with the supplied evidence | Source accuracy, structure |
| Product launch | Introduce a feature through the interface | Legibility, rhythm, sound |
| Two cameras | Follow the active speaker | Continuity, sync |
| Captioned short | Make speech readable on a phone | Line breaks, timing, placement |
| Revision | Change one repeated title | Correct occurrence, unaffected material |
| Style reference | Match pacing and visual hierarchy | Similarity without losing the brief |
