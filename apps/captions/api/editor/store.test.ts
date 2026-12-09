import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

// counts and optionally reacts to each row the rebuild writes; a pass-through everywhere else
const indexHook = vi.hoisted(() => ({ upserts: 0, onUpsert: undefined as (() => void) | undefined }));
vi.mock("./store-index", async (real) => {
  const m = await real<typeof import("./store-index")>();
  return {
    ...m,
    upsertEditIndex: (...args: Parameters<typeof m.upsertEditIndex>) => {
      indexHook.upserts++;
      indexHook.onUpsert?.();
      return m.upsertEditIndex(...args);
    },
  };
});
import type { Timeline } from "../../contracts/editor";

const dir = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "editor-store-"));
// set before the modules load: env.ts reads DATA_DIR once, at import
process.env.DATA_DIR = dir;

const { draftNames, editDir, handCut, newestDraft, plainWhy, readDraft, restoreRevision, saveDraft } = await import("./store");
const { emptyTracks } = await import("./timeline");

afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A draft whose only mark is its name, so a test can tell revisions apart. */
const draft = (name: string): Timeline => ({ name, fps: 30, width: 1080, height: 1920, sources: {}, tracks: emptyTracks(), markers: [] });

describe("AI Editor draft revisions", () => {
  it("a saved draft that is saved again keeps the one it replaces as a revision, and the new one is the draft", async () => {
    const id = "0b1f7c2e-3d4a-4b5c-8d6e-7f8091a2b3c4";
    await saveDraft(id, "v1", { timeline: draft("first"), notes: [] });
    await saveDraft(id, "v1", { timeline: draft("second"), notes: ["B-roll: note"] });
    await saveDraft(id, "v1", { timeline: draft("third"), notes: [] });

    expect(readDraft(id, "v1")!.timeline.name).toBe("third");
    expect(readDraft(id, "v1")!.notes).toEqual([]);
    // the revisions stay on disk, one per replaced draft, and are not listed as drafts
    expect(readdirSync(path.join(editDir(id), "drafts")).sort()).toEqual(["v1.json", "v1.r1.json", "v1.r2.json"]);
    expect(JSON.parse(readFileSync(path.join(editDir(id), "drafts", "v1.r1.json"), "utf8")).timeline.name).toBe("first");
    expect(draftNames(id)).toEqual(["v1"]);
  });

  it("newestDraft does not throw when a draft file is briefly absent mid-save", async () => {
    const id = "0b1f7c2e-3d4a-4b5c-8d6e-7f8091a2b3c6";
    await saveDraft(id, "v1", { timeline: draft("v1"), notes: [] });
    expect(newestDraft(id, ["v1", "v2"])).toBe("v1");
  });

  it("finds the person's newest cut by hand among the revisions once a cut not theirs replaced it, and puts it back", async () => {
    const id = "0b1f7c2e-3d4a-4b5c-8d6e-7f8091a2b3c5";
    const hand = "Cut by hand on the timeline: the whole timeline saved";
    await saveDraft(id, "v1", { timeline: draft("the run's first"), notes: [] });
    await saveDraft(id, "v1", { timeline: draft("by hand"), notes: [hand] });
    // their own cut is the draft: nothing to restore, also after a step adds its note to it
    expect(handCut(id, "v1", readDraft(id, "v1")!)).toBeNull();
    await saveDraft(id, "v1", { timeline: draft("by hand"), notes: [hand, "Post: note"] });
    expect(handCut(id, "v1", readDraft(id, "v1")!)).toBeNull();
    // the AI's revise of it, then a run: the hand cut as it last was is revision 3
    await saveDraft(id, "v1", { timeline: draft("revised"), notes: [hand, "Cut by the AI from 1 Review comment on version 2 (x)"] });
    await saveDraft(id, "v1", { timeline: draft("the run's second"), notes: [], due: 1 });
    expect(handCut(id, "v1", readDraft(id, "v1")!)).toBe(3);
    expect(await restoreRevision(id, "v1", 9)).toBe(false);
    expect(await restoreRevision(id, "v1", 3)).toBe(true);
    expect(readDraft(id, "v1")).toEqual({ timeline: draft("by hand"), notes: [hand, "Post: note"] });
    // the cut it replaced is a revision in turn
    expect(JSON.parse(readFileSync(path.join(editDir(id), "drafts", "v1.r5.json"), "utf8")).timeline.name).toBe("the run's second");
  });

  it("saveDraft numbers the next revision as max + 1 even when earlier revisions were deleted", async () => {
    const id = "0b1f7c2e-3d4a-4b5c-8d6e-7f8091a2b3c7";
    await saveDraft(id, "v1", { timeline: draft("first"), notes: [] });
    await saveDraft(id, "v1", { timeline: draft("second"), notes: [] });
    await saveDraft(id, "v1", { timeline: draft("third"), notes: [] });
    await saveDraft(id, "v1", { timeline: draft("fourth"), notes: [] });
    // Delete r1 so a gap exists (only r2 and r3 remain)
    rmSync(path.join(editDir(id), "drafts", "v1.r1.json"));
    await saveDraft(id, "v1", { timeline: draft("fifth"), notes: [] });

    expect(readdirSync(path.join(editDir(id), "drafts")).sort()).toEqual(["v1.json", "v1.r2.json", "v1.r3.json", "v1.r4.json"]);
    expect(JSON.parse(readFileSync(path.join(editDir(id), "drafts", "v1.r2.json"), "utf8")).timeline.name).toBe("second");
    expect(JSON.parse(readFileSync(path.join(editDir(id), "drafts", "v1.r3.json"), "utf8")).timeline.name).toBe("third");
    expect(JSON.parse(readFileSync(path.join(editDir(id), "drafts", "v1.r4.json"), "utf8")).timeline.name).toBe("fourth");
    expect(readDraft(id, "v1")!.timeline.name).toBe("fifth");
  });

  it("listDraftHistory caps to newest 40 revisions and 20 Review snapshots, newest first", async () => {
    const { listDraftHistory, saveFiled } = await import("./store");
    const id = "0b1f7c2e-3d4a-4b5c-8d6e-7f8091a2b3c8";
    // Create 46 saves -> 45 archived revisions (r1..r45)
    for (let i = 1; i <= 46; i++) {
      await saveDraft(id, "v1", { timeline: draft(`rev-${i}`), notes: [`Note ${i}`] });
    }
    // Create 25 filed Review snapshots for v1 (n=1..25)
    for (let n = 1; n <= 25; n++) {
      await saveFiled(id, "ast_cap", n, { variant: "v1", timeline: draft(`filed-${n}`), notes: [`Filed ${n}`] });
    }
    const history = listDraftHistory(id, "v1");
    const revs = history.filter((h) => h.kind === "revision");
    const reviews = history.filter((h) => h.kind === "review");
    expect(revs).toHaveLength(40);
    expect(revs[0]!.rev).toBe(45);
    expect(revs.at(-1)!.rev).toBe(6);
    expect(reviews).toHaveLength(20);
    expect(reviews[0]!.reviewVersion).toBe(25);
    expect(reviews.at(-1)!.reviewVersion).toBe(6);
  });

  it("a history page parses only the entries it returns, and skips unreadable ones", async () => {
    const { listDraftHistoryPage } = await import("./store");
    const id = "0b1f7c2e-3d4a-4b5c-8d6e-7f8091a2b3d0";
    for (let i = 1; i <= 120; i++) {
      await saveDraft(id, "v1", { timeline: draft(`rev-${i}`), notes: [] });
    }
    // r119 is mid-write: the page must skip it and fill from the next revisions
    writeFileSync(path.join(editDir(id), "drafts", "v1.r119.json"), "{");
    const parse = vi.spyOn(JSON, "parse");
    try {
      const page = listDraftHistoryPage(id, "v1", { limit: 5 });
      expect(page.entries.map((e) => e.rev)).toEqual([118, 117, 116, 115, 114]);
      expect(page.hasMore).toBe(true);
      expect(parse.mock.calls.length).toBeLessThan(20);
    } finally {
      parse.mockRestore();
    }
  });

  it("listRevs and listDraftHistoryPage paginate past MAX_HISTORY_REVS and MAX_HISTORY_FILED with zero duplicates or gaps", async () => {
    const { listDraftHistoryPage, listRevs, parseHistoryCursor, saveFiled } = await import("./store");
    const id = "0b1f7c2e-3d4a-4b5c-8d6e-7f8091a2b3c9";
    for (let i = 1; i <= 48; i++) {
      await saveDraft(id, "v1", { timeline: draft(`rev-${i}`), notes: [`Note ${i}`] });
    }
    for (let n = 1; n <= 26; n++) {
      await saveFiled(id, "ast_pag", n, { variant: "v1", timeline: draft(`filed-${n}`), notes: [`Filed ${n}`] });
    }
    // Also add another variant's filed snapshot to ensure variant filtering preserves accurate cursors
    await saveFiled(id, "ast_other", 1, { variant: "v2", timeline: draft("other-v2"), notes: [] });

    // Walk listRevs in pages of 15
    const seenRevs: number[] = [];
    let revCursor: number | undefined;
    for (let guard = 0; guard < 10; guard++) {
      const page = listRevs(id, "v1", { limit: 15, cursor: revCursor });
      seenRevs.push(...page.revisions);
      if (page.nextCursor === null) break;
      revCursor = page.nextCursor;
    }
    expect(seenRevs).toEqual(Array.from({ length: 47 }, (_, i) => 47 - i));

    // Walk listDraftHistoryPage using default caps (40 revs + 20 Review snapshots per page)
    const allRevs: number[] = [];
    const allFiled: number[] = [];
    let cursor: string | undefined;
    let pages = 0;
    for (; pages < 10; ) {
      const page = listDraftHistoryPage(id, "v1", { cursor });
      pages++;
      for (const e of page.entries) {
        if (e.kind === "revision") allRevs.push(e.rev!);
        else allFiled.push(e.reviewVersion!);
      }
      if (!page.hasMore) {
        expect(page.nextCursor).toBeNull();
        break;
      }
      expect(typeof page.nextCursor).toBe("string");
      expect(parseHistoryCursor(page.nextCursor!)).not.toBeNull();
      cursor = page.nextCursor!;
    }
    expect(pages).toBe(2);
    expect(allRevs).toEqual(Array.from({ length: 47 }, (_, i) => 47 - i));
    expect(allFiled).toEqual(Array.from({ length: 26 }, (_, i) => 26 - i));
    expect(parseHistoryCursor("not-a-valid-cursor")).toBeNull();
  });

  it("handCut paginates past MAX_HISTORY_REVS to find older hand cuts on disk", async () => {
    const id = "0b1f7c2e-3d4a-4b5c-8d6e-7f8091a2b3ca";
    await saveDraft(id, "v1", { timeline: draft("initial"), notes: [] });
    await saveDraft(id, "v1", { timeline: draft("hand-older"), notes: ["Cut by hand on the timeline"] });
    // Overwrite 45 times with AI runs so the hand cut sits at revision 2 (older than 40 revisions)
    for (let i = 0; i < 45; i++) {
      await saveDraft(id, "v1", { timeline: draft(`ai-${i}`), notes: ["Cut by the AI"] });
    }
    expect(handCut(id, "v1", readDraft(id, "v1")!)).toBe(2);
  });

  it("findEditByReviewAsset uses review_video_index with write-through, backfill, purge cleanup, and stale-entry repair", async () => {
    const { writeFileSync } = await import("node:fs");
    const { createEdit, findEditByReviewAsset, purgeEdit, saveStep } = await import("./store");
    const { closeEditsIndexDb, findReviewVideoIndexEntries } = await import("./store-index");

    const e1 = await createEdit("alex", { name: "Indexed review edit" }, false, undefined, "alex");
    const e2 = await createEdit("alex", { name: "Second edit" }, false, undefined, "alex");
    expect(e1 && e2).toBeTruthy();

    // Write-through via saveStep populates review_video_index
    await saveStep(e1!.id, "review", { v1: { assetId: "rev_asset_1", n: 2 } });
    await saveStep(e2!.id, "review", { v1: { assetId: "rev_asset_2", n: 1 } });
    expect(findReviewVideoIndexEntries("rev_asset_1")).toEqual([
      { assetId: "rev_asset_1", editId: e1!.id, variant: "v1", n: 2 },
    ]);

    // Indexed lookup respects owner and returns exact edit + variant + preview
    expect(findEditByReviewAsset("rev_asset_1", "alex")?.edit.id).toBe(e1!.id);
    expect(findEditByReviewAsset("rev_asset_1", "alex")?.variant).toBe("v1");
    expect(findEditByReviewAsset("rev_asset_1", "alex")?.preview).toEqual({ assetId: "rev_asset_1", n: 2 });
    expect(findEditByReviewAsset("rev_asset_1", "someone-else")).toBeNull();
    expect(findEditByReviewAsset("rev_unknown", "alex")).toBeNull();

    // Simulate upgrade/cold start: delete edits-index.db and verify one-time backfill restores mappings from disk
    closeEditsIndexDb();
    rmSync(path.join(dir, "editor", "edits-index.db"), { force: true });
    rmSync(path.join(dir, "editor", "edits-index.db-wal"), { force: true });
    rmSync(path.join(dir, "editor", "edits-index.db-shm"), { force: true });
    const backfilled = findEditByReviewAsset("rev_asset_1", "alex");
    expect(backfilled?.edit.id).toBe(e1!.id);
    expect(backfilled?.variant).toBe("v1");
    expect(findReviewVideoIndexEntries("rev_asset_2")).toHaveLength(1);

    // Simulate external review.json edit causing stale index row: lookup repairs index and finds new mapping
    writeFileSync(path.join(editDir(e1!.id), "review.json"), JSON.stringify({ v2: { assetId: "rev_asset_1", n: 3 } }));
    const repaired = findEditByReviewAsset("rev_asset_1", "alex");
    expect(repaired?.edit.id).toBe(e1!.id);
    expect(repaired?.variant).toBe("v2");
    expect(repaired?.preview.n).toBe(3);

    // Purge removes review_video_index rows
    await purgeEdit(e1!.id);
    expect(findReviewVideoIndexEntries("rev_asset_1")).toEqual([]);
    expect(findEditByReviewAsset("rev_asset_1", "alex")).toBeNull();
  });
});

describe("why a step failed, as a person reads it", () => {
  it("keeps a line a step wrote and leaves out what a program printed", () => {
    for (const line of ["Write the script first", "Needs an AI provider: Settings → Providers", "Take 1.mov is not ready yet", "Your Claude plan's 5-hour limit is reached; it resets 5pm"])
      expect(plainWhy(` ${line} `)).toBe(line);
    for (const printed of [
      "[mov,mp4,m4a,3gp,3g2,mj2 @ 0x148e0b0] moov atom not found\n/data/a.mp4: Invalid data found when processing input",
      "ENOENT: no such file or directory, open '/data/editor/x/drafts/v1.json'",
      "spawn ffmpeg ENOENT",
      "Cannot read properties of undefined (reading 'items')",
      "Unexpected token < in JSON at position 0",
      "ffmpeg exited 234",
      "Error opening output files: Invalid argument",
      "TypeError: fetch failed",
      "Unknown encoder 'libx265'",
      "No such filter: 'scale2ref'",
      "Output file #0 does not contain any stream",
      "Could not write header for output file #0",
      "Too many packets buffered for output stream 0:1.",
      "Broken pipe",
      "moov atom not found",
    ])
      expect(plainWhy(printed)).toBeNull();
    expect(plainWhy(null)).toBeNull();
  });

  it("checks structured StepError / stepErrorKind before falling back to legacy text detection", async () => {
    const { StepError, stepErrorKind } = await import("./store");
    // Explicit user error is surfaced even when it mentions a path or technical word that PRINTED would filter
    const userErr = new StepError("Reconnect /Volumes/TinyShoot before exporting");
    expect(stepErrorKind(userErr)).toBe("user");
    expect(plainWhy(userErr)).toBe("Reconnect /Volumes/TinyShoot before exporting");

    // Explicit internal error is hidden even when its text looks plain
    const internalErr = new StepError("worker scratch queue reset", "internal");
    expect(stepErrorKind(internalErr)).toBe("internal");
    expect(plainWhy(internalErr)).toBeNull();

    // Tagged object property works the same way; blank user message still yields null
    expect(plainWhy({ message: "  Check /Volumes/Drive/clip.mov  ", stepErrorKind: "user" })).toBe("Check /Volumes/Drive/clip.mov");
    expect(plainWhy({ message: "Looks clean", stepErrorKind: "internal" })).toBeNull();
    expect(plainWhy(new StepError("   ", "user"))).toBeNull();

    // Untyped Error instances and historical log strings fall back to legacy PRINTED detection
    expect(stepErrorKind(new Error("Write the script first"))).toBeNull();
    expect(plainWhy(new Error("Write the script first"))).toBe("Write the script first");
    expect(plainWhy(new TypeError("Cannot read properties of undefined"))).toBeNull();
    expect(stepErrorKind("legacy log string")).toBeNull();
  });
});

describe("chat-picked AI on edits", () => {
  it("createEdit records the active aiScope selection on the edit, and leaves it unset outside a scope", async () => {
    const { aiScope } = await import("../ai-complete");
    const { createEdit, readEdit } = await import("./store");
    const picked = { instance: "ag_alex", model: "gemini-4-neon", effort: "high" as const };
    const fromChat = await aiScope.run(picked, () => createEdit("alex", { name: "Chat cut" }, false, undefined, "alex"));
    expect(readEdit(fromChat!.id)?.ai).toEqual(picked);
    const plain = await createEdit("alex", { name: "Plain cut" }, false, undefined, "alex");
    expect(readEdit(plain!.id)?.ai).toBeUndefined();
  });
});

describe("analysisStale", () => {
  it("re-analyzes when analysis is missing, legacy (no sources), holds unversioned pairs, or sources changed, without looping on genuinely silent clips", async () => {
    const { analysisStale } = await import("./store");
    const { PAIRS_VERSION } = await import("./sync");
    const edit = { sources: ["v1", "v2"] };
    expect(analysisStale(edit, null)).toBe(true);
    // legacy analysis without `sources` re-runs once (fixes pre-fix dropped placeholders or added sources)
    expect(analysisStale(edit, { sentences: [], notes: ["“Clip 0210” has no sound: left out"] })).toBe(true);
    expect(analysisStale(edit, { sentences: [], notes: [] })).toBe(true);
    // current analysis whose sources match does NOT re-run forever just because a genuinely silent/unreadable clip was noted
    expect(analysisStale(edit, { sentences: [], notes: ["“Silent cutaway” has no sound: left out"], sources: ["v1", "v2"], pairsV: PAIRS_VERSION })).toBe(false);
    expect(analysisStale(edit, { sentences: [], notes: ["“Bad clip” could not be read by the Media Library: left out"], sources: ["v1", "v2"], pairsV: PAIRS_VERSION })).toBe(false);
    expect(analysisStale(edit, { sentences: [], notes: [], sources: ["v1", "v2"], pairs: { "v1~v2": { offset_s: 0, score: 0.2 } } })).toBe(true);
    expect(analysisStale(edit, { sentences: [], notes: [], sources: ["v1", "v2"], pairs: { "v1~v2": { offset_s: 0, score: 0.2 } }, pairsV: PAIRS_VERSION })).toBe(false);
    expect(analysisStale(edit, { sentences: [], notes: [], sources: ["v1"], pairsV: PAIRS_VERSION })).toBe(true);
  });
});

describe("EditSummary.lastCutCompletedAt", () => {
  it("reports the latest draft completion time and does not advance when the edit is renamed", async () => {
    const { createEdit, readEdit, saveEdit, summaryOf } = await import("./store");
    const edit = await createEdit("alex", { name: "Original title" }, false, undefined, "alex");
    expect(edit).not.toBeNull();
    // Before any drafts exist, lastCutCompletedAt is absent
    expect(summaryOf(edit!).lastCutCompletedAt).toBeUndefined();

    // Save a draft and record its completion timestamp
    await saveDraft(edit!.id, "v1", { timeline: draft("first cut"), notes: [] });
    const afterCut = summaryOf(edit!);
    expect(typeof afterCut.lastCutCompletedAt).toBe("number");
    const cutAt = afterCut.lastCutCompletedAt!;

    // Wait briefly and rename the edit: updatedAt advances, lastCutCompletedAt stays unchanged
    await new Promise((r) => setTimeout(r, 25));
    const current = readEdit(edit!.id)!;
    await saveEdit({ ...current, name: "Renamed title", updatedAt: Date.now() });
    const renamed = readEdit(edit!.id)!;
    const afterRename = summaryOf(renamed);
    expect(afterRename.updatedAt).toBeGreaterThan(afterCut.updatedAt);
    expect(afterRename.lastCutCompletedAt).toBe(cutAt);
  });

  it("paginates merged chronological history with single limit and recovers edits-index.db when marked dirty", async () => {
    const { utimesSync } = await import("node:fs");
    const {
      allEdits,
      createEdit,
      listDraftHistoryPage,
      markEditsIndexDirty,
      parseHistoryCursor,
      purgeEdit,
      saveFiled,
    } = await import("./store");
    const { deleteEditIndex, upsertEditIndex } = await import("./store-index");

    const id = "0b1f7c2e-3d4a-4b5c-8d6e-7f8091a2b3cb";
    // Save 5 drafts -> 4 archived revisions r1..r4, and 4 Review snapshots n=1..4 with interleaved timestamps
    for (let i = 1; i <= 5; i++) {
      await saveDraft(id, "v1", { timeline: draft(`tiny-rev-${i}`), notes: [`Rev ${i}`] });
    }
    for (let n = 1; n <= 4; n++) {
      await saveFiled(id, "ast_tiny", n, { variant: "v1", timeline: draft(`tiny-filed-${n}`), notes: [`Filed ${n}`] });
    }
    const draftsDir = path.join(editDir(id), "drafts");
    const filedDir = path.join(editDir(id), "filed");
    // Interleave timestamps (seconds): r1=100, f1=110, r2=120, f2=130, r3=140, f3=150, r4=160, f4=170
    for (let i = 1; i <= 4; i++) {
      const tRev = 100 + (i - 1) * 20;
      const tFiled = 110 + (i - 1) * 20;
      utimesSync(path.join(draftsDir, `v1.r${i}.json`), tRev, tRev);
      utimesSync(path.join(filedDir, `ast_tiny.${i}.json`), tFiled, tFiled);
    }

    const seen: string[] = [];
    let cursor: string | undefined;
    for (let guard = 0; guard < 10; guard++) {
      const page = listDraftHistoryPage(id, "v1", { limit: 3, ...(cursor ? { cursor } : {}) });
      expect(page.entries.length).toBeLessThanOrEqual(3);
      seen.push(...page.entries.map((e) => (e.kind === "revision" ? `r${e.rev}` : `f${e.reviewVersion}`)));
      if (!page.hasMore) {
        expect(page.nextCursor).toBeNull();
        break;
      }
      cursor = page.nextCursor!;
    }
    expect(seen).toEqual(["f4", "r4", "f3", "r3", "f2", "r2", "f1", "r1"]);
    // Strict cursor validation rejects invalid shapes
    expect(parseHistoryCursor(Buffer.from(JSON.stringify({ at: 100, k: "x", id: "1" })).toString("base64url"))).toBeNull();
    expect(parseHistoryCursor(Buffer.from(JSON.stringify({ at: -1, k: "r", id: "1" })).toString("base64url"))).toBeNull();

    // Dirty SQLite index recovery: simulate missed saveEdit upsert and missed purgeEdit delete
    const created = (await createEdit("tinyacrobatics", { name: "Tiny Acrobatics Vault" }, false, undefined, "tinyacrobatics"))!;
    const doomed = (await createEdit("tinyacrobatics", { name: "Tiny Acrobatics Temp" }, false, undefined, "tinyacrobatics"))!;
    deleteEditIndex(created.id); // simulate failed upsert
    await purgeEdit(doomed.id);
    upsertEditIndex(doomed as unknown as Parameters<typeof upsertEditIndex>[0]); // simulate failed delete leaving ghost row
    markEditsIndexDirty();

    const recoveredIds = allEdits().map((e) => e.id);
    expect(recoveredIds).toContain(created.id);
    expect(recoveredIds).not.toContain(doomed.id);
  });
});

describe("edits index rebuild", () => {
  it("keeps the index dirty when a mark lands while the rebuild is writing it", async () => {
    const { allEdits, createEdit, markEditsIndexDirty } = await import("./store");
    const created = (await createEdit("tinyacrobatics", { name: "Tiny Acrobatics Rebuild" }, false, undefined, "tinyacrobatics"))!;
    markEditsIndexDirty();
    // the first row the rebuild writes is after its scan: a mark there must not be cleared with the rebuild
    indexHook.onUpsert = () => {
      indexHook.onUpsert = undefined;
      markEditsIndexDirty();
    };
    expect(allEdits().map((e) => e.id)).toContain(created.id);
    expect(indexHook.onUpsert).toBeUndefined();

    indexHook.upserts = 0;
    expect(allEdits().map((e) => e.id)).toContain(created.id);
    expect(indexHook.upserts).toBeGreaterThan(0);
  });
});
