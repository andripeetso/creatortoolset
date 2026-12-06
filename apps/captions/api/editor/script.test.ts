import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Sentence, Timeline } from "../../contracts/editor";

vi.mock("../ai-complete", async (real) => {
  const m = await real<typeof import("../ai-complete")>();
  return { ...m, aiFor: vi.fn(m.aiFor), completeWithFallback: vi.fn(m.completeWithFallback) };
});

const scratch = process.env.CT_SCRATCH_DIR ?? tmpdir();
mkdirSync(scratch, { recursive: true });
const dir = mkdtempSync(path.join(scratch, "editor-script-"));
process.env.DATA_DIR = dir;
process.env.APP_SECRET = "editor-script-test-secret";
delete process.env.ANTHROPIC_API_KEY;

const { aiFor, completeWithFallback } = await import("../ai-complete");
const { libraryDb } = await import("../library/db");
const { enqueueJob } = await import("../library/jobs");
const { whoFor } = await import("../library/describe");
const { gazeFile } = await import("./lookaway");
const { createEdit, readEdit, saveEdit, saveStep, viewOf } = await import("./store");
const { allocate, deliveryCues, heardOf, lastVersions, parseScript, scriptPrompt, takeMap } = await import("./script");
const { tick } = await import("./worker");

/** Sentences 1-3 in file A, 4-6 in file B: two takes of the same two lines. */
const sentences: Sentence[] = [1, 2, 3, 4, 5, 6].map((n) => ({ n, src: n <= 3 ? "ver_a" : "ver_b", text: `sentence ${n}`, s: n, e: n + 0.5, w0: 0, w1: 0 }));
const answer = {
  lines: [
    { id: "L1", text: "We teach rolls", takes: [{ first: 1, last: 1, score: 0.9 }, { first: 4, last: 4, score: 0.8 }] },
    { id: "L2", text: "Join the class", takes: [{ first: 2, last: 3, score: 0.7 }, { first: 5, last: 6, score: 0.6 }, { first: 3, last: 4, score: 1 }] },
    { id: "L3", text: "Out of range", takes: [{ first: 9, last: 9, score: 1 }] },
  ],
  versions: [
    { name: "Short", lines: ["L1", "L2", "L9"] },
    { name: "Reversed", lines: ["L2", "L1"] },
    { name: "Extra", lines: ["L1"] },
  ],
};

let editId = "";
const scriptJob = () => libraryDb().prepare("SELECT state, error FROM edit_jobs WHERE edit_id = ? AND kind = 'script'").get(editId) as { state: string; error: string | null };
async function runScript() {
  enqueueJob(libraryDb(), "mem-a", `${editId}:`, "script", "mem-a", true, "edit_jobs");
  await tick();
  return scriptJob();
}

beforeAll(async () => {
  libraryDb().exec(`
    INSERT INTO libraries (id, workspace_id, name, storage_kind, created_at) VALUES ('lib_a', 'mem-a', 'A', 'local', 0);
    INSERT INTO assets (id, library_id, kind, title, created_by, created_at) VALUES ('ast_a', 'lib_a', 'video', 'Take A', 'mem-a', 0), ('ast_b', 'lib_a', 'video', 'Take B', 'mem-a', 0);
    INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at) VALUES
      ('ver_a', 'ast_a', 1, 'k1', 1, 'x1', 'ready', 'mem-a', 0), ('ver_b', 'ast_b', 1, 'k2', 1, 'x2', 'ready', 'mem-a', 0);
  `);
  const e = (await createEdit("mem-a", { sources: ["ver_a", "ver_b"], brief: "A reel for parents of crawlers.", versions: 2 }))!;
  editId = e.id;
  await saveStep(editId, "analysis", { sentences, notes: [] });
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("AI Editor script: takes", () => {
  it("drops takes outside the footage or across two files with a note, and the versions past the count", () => {
    const m = takeMap(parseScript(JSON.stringify(answer)), sentences, 2);
    expect(m.lines.map((l) => [l.id, l.takes.map((t) => `${t.first}-${t.last}`)])).toEqual([
      ["L1", ["1-1", "4-4"]],
      ["L2", ["2-3", "5-6"]],
    ]);
    expect(m.versions).toEqual([
      { name: "v1", title: "Short", lines: ["L1", "L2"] },
      { name: "v2", title: "Reversed", lines: ["L2", "L1"] },
    ]);
    expect(m.notes).toEqual([
      "Line L2: take 3-4 runs across two files: left out",
      "Line L3: take 9-9 is not in sentences 1-6: left out",
      "Line L3 has no take in the footage: left out",
      "Short names lines that are not there (L9): skipped them",
    ]);
  });

  it("versions share no take while a line has a spare one; then one is reused, with a note", () => {
    const m = takeMap(parseScript(JSON.stringify(answer)), sentences, 3);
    const { plans, notes } = allocate(m.lines, m.versions);
    const takes = (i: number) => plans[i]!.lines.map((l) => `${l.line}:${l.take.first}-${l.take.last}`);
    expect(takes(0)).toEqual(["L1:1-1", "L2:2-3"]);
    expect(takes(1)).toEqual(["L2:5-6", "L1:4-4"]);
    expect(takes(2)).toEqual(["L1:1-1"]);
    expect(notes).toEqual(["Extra reuses line L1's take 1-1: it has no other"]);
  });

  it("a revise keeps the take each unchanged line had, whatever the AI scored; a changed line gets a new pick", () => {
    const m = takeMap(parseScript(JSON.stringify(answer)), sentences, 2);
    const text = (id: string) => m.lines.find((l) => l.id === id)!.text;
    // v1 had L1 on its second-best take and L2 with other words: L1 stays on 4-4, L2 is picked afresh
    const last = [{ name: "v1", title: "Short", lines: [{ id: "L1", text: text("L1"), take: { first: 4, last: 4, score: 0.5 } }, { id: "L2", text: "Older words", take: { first: 5, last: 6, score: 0.5 } }] }];
    const { plans } = allocate(m.lines, m.versions, last);
    const takes = (i: number) => plans[i]!.lines.map((l) => `${l.line}:${l.take.first}-${l.take.last}`);
    expect(takes(0)).toEqual(["L1:4-4", "L2:2-3"]);
    // v2 doesn't take the voice v1 kept
    expect(takes(1)).toEqual(["L2:5-6", "L1:1-1"]);
  });

  it("a revise finds a version by its title: one dropped moves the others up a name, never onto its takes", () => {
    const m = takeMap(parseScript(JSON.stringify({ ...answer, versions: [{ name: "Reversed", lines: ["L2", "L1"] }] })), sentences, 2);
    const text = (id: string) => m.lines.find((l) => l.id === id)!.text;
    const last = [
      { name: "v1", title: "Short", lines: [{ id: "L1", text: text("L1"), take: { first: 1, last: 1, score: 0.9 } }] },
      { name: "v2", title: "Reversed", lines: [{ id: "L1", text: text("L1"), take: { first: 4, last: 4, score: 0.8 } }] },
    ];
    const { plans } = allocate(m.lines, m.versions, last);
    expect(plans[0]!.name).toBe("v1");
    expect(plans[0]!.lines.find((l) => l.line === "L1")!.take).toMatchObject({ first: 4, last: 4 });
  });

  it("a revise keeps no take of sentences analyzed again, nor one the sentences don't hold; lines sit where the cut's markers put them", () => {
    const plan = {
      lines: [{ id: "L1", text: "We teach rolls", takes: [] }, { id: "L2", text: "Join the class", takes: [] }],
      plans: [{ name: "v1", title: "Short", lines: [{ line: "L1", take: { first: 1, last: 1, score: 1 } }, { line: "L2", take: { first: 3, last: 4, score: 1 } }] }],
      notes: [],
      heard: heardOf(sentences),
    };
    const cut = { fps: 25, markers: [{ rec: 0, name: "Intro", color: "YELLOW", note: "" }, { rec: 650, name: "L2", color: "BLUE", note: "" }] } as unknown as Timeline;
    const now = lastVersions(plan, sentences, () => cut);
    // L1 has no marker: its takes end to end; L2 at its marker, 650 frames at 25 fps
    expect(now.last[0]!.lines.map((l) => l.at)).toEqual([0, 26]);
    // take 3-4 runs across two files: not kept
    expect(now.kept[0]!.lines.map((l) => l.id)).toEqual(["L1"]);
    const again = sentences.map((x) => ({ ...x, n: x.n + 1 }));
    expect(lastVersions(plan, again, () => null).kept).toEqual([]);
    expect(lastVersions(plan, again, () => null).last[0]!.lines).toHaveLength(2);
  });

  it("refuses an answer with no lines", () => {
    expect(() => parseScript('{"versions": []}')).toThrow(/no lines/);
  });

  it("reconstructs omitted text from score-sorted top take across gapped/multi-source sentences and preserves explicit trims", () => {
    const gapped: Sentence[] = [
      { n: 10, src: "ver_a", text: "Warmup false start.", s: 0, e: 1, w0: 0, w1: 3 },
      { n: 12, src: "ver_a", text: "Clean opening.", s: 2, e: 3, w0: 3, w1: 5 },
      { n: 13, src: "ver_b", text: "Other source bleed.", s: 0, e: 1, w0: 0, w1: 3 },
      { n: 15, src: "ver_a", text: "Clean finish.", s: 4, e: 5, w0: 5, w1: 7 },
      { n: 20, src: "ver_b", text: "Second clip take.", s: 2, e: 3, w0: 3, w1: 6 },
      { n: 25, src: "ver_b", text: "   ", s: 4, e: 5, w0: 6, w1: 6 },
    ];
    const parsed = parseScript(
      JSON.stringify({
        lines: [
          // text omitted; takes deliberately unsorted so top take (12..15) is second in input
          { id: "L1", takes: [{ first: 10, last: 10, score: 0.4 }, { first: 12, last: 15, score: 0.95 }] },
          // whitespace-only text treated as omitted
          { id: "L2", text: "   ", takes: [{ first: 20, last: 20, score: 0.8 }] },
          // explicit trimmed text preserved intact for sub-sentence trimming in cut.ts
          { id: "L3", text: "Clean finish.", takes: [{ first: 12, last: 15, score: 0.9 }] },
          // non-string text treated as omitted; empty sentence text still never produces ""
          { id: "L4", text: null, takes: [{ first: 25, last: 25, score: 0.7 }] },
        ],
        versions: [{ name: "Main", lines: ["L1", "L2", "L3", "L4"] }],
      }),
    );
    expect(parsed.lines.map((l) => [l.id, l.textOmitted])).toEqual([
      ["L1", true],
      ["L2", true],
      ["L3", false],
      ["L4", true],
    ]);

    const m = takeMap(parsed, gapped, 1);
    expect(m.lines.map((l) => [l.id, l.text, l.takes.map((t) => `${t.first}-${t.last}`)])).toEqual([
      ["L1", "Clean opening. Clean finish.", ["12-15", "10-10"]],
      ["L2", "Second clip take.", ["20-20"]],
      ["L3", "Clean finish.", ["12-15"]],
      ["L4", "L4", ["25-25"]],
    ]);
    expect(m.lines.every((l) => l.text.trim().length > 0)).toBe(true);
  });

  it("revise with omitted text carries forward prior trimmed text and pins takes even when prevTake is not takes[0]", () => {
    const raw = parseScript(
      JSON.stringify({
        lines: [
          // L1 omits text: takes[0] is 1-1 (0.95), takes[1] is 4-4 (0.7) — v1 previously won on 4-4!
          { id: "L1", takes: [{ first: 4, last: 4, score: 0.7 }, { first: 1, last: 1, score: 0.95 }] },
          // L2 omits text: only v2's previous take (5-6) is present, and it is takes[1] (not takes[0])
          { id: "L2", takes: [{ first: 2, last: 3, score: 0.95 }, { first: 5, last: 6, score: 0.6 }] },
          // L3 omits text, but previous take (2-2) is NOT among the new takes -> reconstructs from top take instead of stale text
          { id: "L3", takes: [{ first: 6, last: 6, score: 0.9 }] },
        ],
        versions: [
          { name: "Short", lines: ["L1", "L2", "L3"] },
          { name: "Reversed", lines: ["L2", "L1"] },
        ],
      }),
    );
    const last = [
      {
        name: "v1",
        title: "Short",
        lines: [
          { id: "L1", text: "Trimmed rolls", take: { first: 4, last: 4, score: 0.5 } },
          { id: "L3", text: "Stale trimmed words", take: { first: 2, last: 2, score: 0.5 } },
        ],
      },
      {
        name: "v2",
        title: "Reversed",
        lines: [
          { id: "L2", text: "Trimmed class", take: { first: 5, last: 6, score: 0.5 } },
          { id: "L1", text: "Trimmed rolls", take: { first: 1, last: 1, score: 0.5 } },
        ],
      },
    ];

    const m = takeMap(raw, sentences, 2, last);
    expect(m.lines.map((l) => [l.id, l.text])).toEqual([
      ["L1", "Trimmed rolls"],
      ["L2", "Trimmed class"],
      ["L3", "sentence 6"],
    ]);

    const { plans } = allocate(m.lines, m.versions, last);
    const takes = (i: number) => plans[i]!.lines.map((l) => `${l.line}:${l.take.first}-${l.take.last}`);
    // v1 keeps L1 pinned on 4-4 (its prior take, despite 1-1 scoring higher), picks fresh 2-3 for L2, and 6-6 for L3
    expect(takes(0)).toEqual(["L1:4-4", "L2:2-3", "L3:6-6"]);
    // v2 keeps L2 pinned on 5-6 (matching takes[1]) and L1 pinned on 1-1
    expect(takes(1)).toEqual(["L2:5-6", "L1:1-1"]);
  });
});

describe("AI Editor script: the prompt", () => {
  it("carries the user's brief and script verbatim, and no built-in style rules", () => {
    const brief = "Warm and slow. Open on the question parents ask most.";
    const script = "Do puppies need tummy time?\nYes, a little every day.";
    const { system, user } = scriptPrompt({ sentences, titles: { ver_a: "Take A", ver_b: "Take B" }, brief, script, versions: 2, targetS: 45 });
    expect(user).toContain(brief);
    expect(user).toContain(script);
    expect(user).toContain("4 S2 4.0-4.5 sentence 4");
    expect(system).toContain("cover every line of it that has a take in the footage");
    expect(system).toContain("phone or notes");
    expect(system).not.toMatch(/hook|punch|tone|style|energy|viral|engag|retention|call to action|\bcta\b|emotion|story|pacing/i);
  });

  it("adds pack instructions after the app's own system prompt; an empty text changes nothing", () => {
    const input = { sentences, titles: { ver_a: "Take A", ver_b: "Take B" }, brief: "", script: "", versions: 1, targetS: 30 };
    const plain = scriptPrompt(input);
    expect(scriptPrompt({ ...input, packText: "" })).toEqual(plain);
    expect(scriptPrompt({ ...input, notes: [] })).toEqual(plain);
    // the last version is read only with notes
    expect(scriptPrompt({ ...input, last: [{ name: "v1", title: "Short", lines: [{ id: "L1", text: "We teach rolls", take: { first: 1, last: 1 } }] }] })).toEqual(plain);
    expect(scriptPrompt({ ...input, packText: "PACK-SCRIPT-ZQ" }).system).toBe(`${plain.system}\n\nPACK-SCRIPT-ZQ`);
  });
});

describe("AI Editor script: the step", () => {
  it("runs on the creator's AI and saves lines and plans", async () => {
    vi.mocked(aiFor).mockReturnValueOnce({ only: ["anthropic"], apiKey: "test", mac: { label: "AI Editor script" } });
    vi.mocked(completeWithFallback).mockImplementationOnce(async (_s, user, _c, parse) => {
      expect(user).toContain("A reel for parents of crawlers.");
      return parse(JSON.stringify(answer));
    });
    expect(await runScript()).toEqual({ state: "done", error: null });
    expect(vi.mocked(aiFor)).toHaveBeenLastCalledWith(expect.objectContaining({ username: "mem-a" }), "editor", "Editor script");
    const view = viewOf(readEdit(editId)!);
    expect(view.lines.map((l) => l.id)).toEqual(["L1", "L2"]);
    expect(view.plans.map((p) => p.name)).toEqual(["v1", "v2"]);
    expect(view.notes).toContain("Line L3 has no take in the footage: left out");
    // nobody named the edit: it is named after the first line of its first version
    expect(view.name).toBe(view.lines.find((l) => l.id === view.plans[0]!.lines[0]!.line)!.text);
    expect(readEdit(editId)!.byTool).toContain("name"); // the line's text is the AI's: not kept as the person's own words
    // a name the person gave stays through the next run
    await saveEdit({ ...readEdit(editId)!, name: "Crawlers" });
    vi.mocked(aiFor).mockReturnValueOnce({ only: ["anthropic"], apiKey: "test", mac: { label: "AI Editor script" } });
    vi.mocked(completeWithFallback).mockImplementationOnce(async (_s, _u, _c, parse) => parse(JSON.stringify(answer)));
    expect(await runScript()).toEqual({ state: "done", error: null });
    expect(readEdit(editId)!.name).toBe("Crawlers");
  });

  it("reads the person's notes on its versions word for word, oldest first, as the shot-list revise does", async () => {
    await saveEdit({
      ...readEdit(editId)!,
      feedback: [
        { at: 1, from: "chat", variant: "v1", text: "Too slow at the start.\nOpen on the question.", by: "mem-a" },
        { at: 2, from: "review", variant: "v1", t: 4, text: 'Cut the "um" here', by: "mem-a" },
      ],
    });
    let user = "";
    vi.mocked(aiFor).mockReturnValueOnce({ only: ["anthropic"], apiKey: "test", mac: { label: "AI Editor script" } });
    vi.mocked(completeWithFallback).mockImplementationOnce(async (_s, u, _c, parse) => ((user = u), parse(JSON.stringify(answer))));
    expect(await runScript()).toEqual({ state: "done", error: null });
    expect(user).toContain(
      'What the person said about the versions so far, oldest first, in their own words (the newest says what they want now):\n- In chat about v1: "Too slow at the start.\\nOpen on the question."\n- In Review on v1 at 4.0 s: "Cut the \\"um\\" here"\n\nSources:',
    );
    await saveEdit({ ...readEdit(editId)!, feedback: [] });
  });

  it("with notes, starts from the last version: its lines with the takes they have, and what the notes don't speak to stays", async () => {
    const ask = async (feedback: { at: number; from: "chat"; variant: string; text: string; by: string }[]) => {
      await saveEdit({ ...readEdit(editId)!, feedback });
      let user = "";
      vi.mocked(aiFor).mockReturnValueOnce({ only: ["anthropic"], apiKey: "test", mac: { label: "AI Editor script" } });
      vi.mocked(completeWithFallback).mockImplementationOnce(async (_s, u, _c, parse) => ((user = u), parse(JSON.stringify(answer))));
      expect(await runScript()).toEqual({ state: "done", error: null });
      return user;
    };
    const user = await ask([{ at: 1, from: "chat", variant: "v1", text: "Open on the question.", by: "mem-a" }]);
    // both versions as they are now, each line with the take it was cut from, after the sentences
    expect(user).toContain(
      'sentence 6\n\nThe last versions, line by line (each with the take it has, first..last):\nv1 "Short":\n  L1, at 0:00, take 1..1: We teach rolls\n  L2, at 0:00, take 2..3: Join the class\nv2 "Reversed":\n  L2, at 0:00, take 5..6: Join the class\n  L1, at 0:01, take 4..4: We teach rolls\n\nMake the next version from the last one and change what the notes speak to, nothing else: a line the notes don\'t speak to stays as it is',
    );
    expect(user.endsWith("write all of its lines new.")).toBe(true);
    // no notes: every take is picked from the sentences alone, as a first script is
    const first = await ask([]);
    expect(first).not.toContain("The last version");
    expect(first.endsWith("sentence 6")).toBe(true);
  });

  it("revise step carries forward prior trimmed text and pinned takes when the AI omits text", async () => {
    // Seed a prior multi-version plan where L1 has trimmed text ("We teach rolls") and v1 won on take 4-4 while v2 won on take 1-1
    await saveStep(editId, "plan", {
      lines: [
        { id: "L1", text: "We teach rolls", takes: [{ first: 4, last: 4, score: 0.9 }, { first: 1, last: 1, score: 0.8 }] },
        { id: "L2", text: "Join the class", takes: [{ first: 2, last: 3, score: 0.9 }, { first: 5, last: 6, score: 0.8 }] },
      ],
      plans: [
        { name: "v1", title: "Short", lines: [{ line: "L1", take: { first: 4, last: 4, score: 0.9 } }, { line: "L2", take: { first: 2, last: 3, score: 0.9 } }] },
        { name: "v2", title: "Reversed", lines: [{ line: "L2", take: { first: 5, last: 6, score: 0.8 } }, { line: "L1", take: { first: 1, last: 1, score: 0.8 } }] },
      ],
      notes: [],
      heard: heardOf(sentences),
    });
    await saveEdit({ ...readEdit(editId)!, feedback: [{ at: 1, from: "chat", variant: "v1", text: "Keep L1, tighten L2", by: "mem-a" }] });
    let capturedSystem = "";
    let capturedUser = "";
    vi.mocked(aiFor).mockReturnValueOnce({ only: ["anthropic"], apiKey: "test", mac: { label: "AI Editor script" } });
    vi.mocked(completeWithFallback).mockImplementationOnce(async (s, u, _c, parse) => {
      capturedSystem = s;
      capturedUser = u;
      return parse(
        JSON.stringify({
          lines: [
            // Omitted text, and 1-1 now scores higher than v1's prior take 4-4
            { id: "L1", takes: [{ first: 1, last: 1, score: 0.95 }, { first: 4, last: 4, score: 0.7 }] },
            // New line with omitted text -> reconstructed from top take sentences
            { id: "L2b", takes: [{ first: 2, last: 3, score: 0.9 }, { first: 5, last: 6, score: 0.8 }] },
          ],
          versions: [
            { name: "Short", lines: ["L1", "L2b"] },
            { name: "Reversed", lines: ["L2b", "L1"] },
          ],
        }),
      );
    });
    expect(await runScript()).toEqual({ state: "done", error: null });
    expect(capturedSystem).toContain("Omit `text` when the top take's sentence(s) are already clean end-to-end");
    expect(capturedUser).toContain('Unchanged kept lines may also omit "text"');
    const view = viewOf(readEdit(editId)!);
    expect(view.lines.map((l) => [l.id, l.text])).toEqual([
      ["L1", "We teach rolls"],
      ["L2b", "sentence 2 sentence 3"],
    ]);
    expect(view.plans[0]!.lines.map((l) => `${l.line}:${l.take.first}-${l.take.last}`)).toEqual(["L1:4-4", "L2b:2-3"]);
    expect(view.plans[1]!.lines.map((l) => `${l.line}:${l.take.first}-${l.take.last}`)).toEqual(["L2b:5-6", "L1:1-1"]);
    await saveEdit({ ...readEdit(editId)!, feedback: [] });
  });

  it("with no AI route parks as needs_key with aiFor's own message", async () => {
    const off = aiFor(whoFor("mem-a"), "editor", "check").off;
    expect(off).toBeTruthy();
    expect(await runScript()).toEqual({ state: "needs_key", error: off });
  });

  it("a Mac that never picks the request up parks as needs_key, not failed", async () => {
    vi.mocked(aiFor).mockReturnValueOnce({ only: ["mac"], mac: { label: "AI Editor script" } }); // no device: the relay answers unclaimed
    const r = await runScript();
    expect(r.state).toBe("needs_key");
    expect(r.error).toMatch(/No Mac runs this provider/);
  });

  it("a failed AI run fails the step", async () => {
    vi.mocked(aiFor).mockReturnValueOnce({ only: ["anthropic"], apiKey: "test", mac: { label: "AI Editor script" } });
    vi.mocked(completeWithFallback).mockRejectedValueOnce(new Error("The model returned an empty answer"));
    expect((await runScript()).state).toBe("queued"); // a failure retries after a backoff, as every job does
    expect(scriptJob().error).toBe("The model returned an empty answer");
  });

  it("surfaces cached gaze look-aways and measured visual flaws in scriptPrompt and prioritizes clean on-camera takes", () => {
    // Source ver_phone: 4s @ 20fps (step 5 = 4 samples/s), all samples pitched down reading a phone
    const gf = gazeFile("ver_phone");
    mkdirSync(path.dirname(gf), { recursive: true });
    writeFileSync(
      gf,
      JSON.stringify({
        fps: 20,
        step: 5,
        samples: Array.from({ length: 16 }, () => [0, -30, 0.5]),
      }),
    );
    // Source ver_cam: blurry stretch on 2..4s in stretches table
    libraryDb().exec(`
      INSERT INTO assets (id, library_id, kind, title, created_by, created_at) VALUES
        ('ast_phone', 'lib_a', 'video', 'Phone read', 'mem-a', 0),
        ('ast_cam', 'lib_a', 'video', 'Camera take', 'mem-a', 0);
      INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at) VALUES
        ('ver_phone', 'ast_phone', 1, 'kp', 1, 'xp', 'ready', 'mem-a', 0),
        ('ver_cam', 'ast_cam', 1, 'kc', 1, 'xc', 'ready', 'mem-a', 0);
      INSERT INTO stretches (version_id, seg, source, a, b, motion, text, action, quality, flaws, created_at) VALUES
        ('ver_cam', 0, 'ai', 2, 4, 0.5, 'speaker talks', 1, 0.3, '["blurry"]', 0);
    `);

    const sents: Sentence[] = [
      { n: 1, src: "ver_phone", text: "Read exact script off phone.", s: 0.5, e: 2.5, w0: 0, w1: 4 },
      { n: 2, src: "ver_cam", text: "Clean eye contact take.", s: 0.2, e: 1.8, w0: 0, w1: 3 },
      { n: 3, src: "ver_cam", text: "Blurry second half.", s: 2.2, e: 3.8, w0: 4, w1: 6 },
    ];
    const { sourceCues, cues } = deliveryCues(sents);
    expect(sourceCues.ver_phone).toMatch(/looking away ~\d+% \(reading off-camera\)/);
    expect(sourceCues.ver_cam).toBeUndefined();
    expect(cues[1]).toBe("looking away");
    expect(cues[2]).toBeUndefined();
    expect(cues[3]).toBe("blurry");

    const prompt = scriptPrompt({
      sentences: sents,
      titles: { ver_phone: "Phone read", ver_cam: "Camera take" },
      brief: "Tiny Acrobatics promo",
      script: "Read exact script off phone.",
      versions: 1,
      targetS: 30,
      sourceCues,
      cues,
    });
    expect(prompt.system).toMatch(/direct eye contact/i);
    expect(prompt.system).toMatch(/\[looking away\]/);
    expect(prompt.user).toContain('S1 = "Phone read" [looking away');
    expect(prompt.user).toContain("1 S1 0.5-2.5 [looking away] Read exact script off phone.");
    expect(prompt.user).toContain("2 S2 0.2-1.8 Clean eye contact take.");
    expect(prompt.user).toContain("3 S2 2.2-3.8 [blurry] Blurry second half.");
  });
});

describe("long-form 2-stage Map-Reduce script planning & chronology", () => {
  it("triggers 2-stage Map-Reduce on long transcripts (>120 sentences or >360s), bounds chapter concurrency, stitches chapters, and honors chronology === 'preserve'", async () => {
    const {
      CHAPTER_CONCURRENCY,
      LONG_FORM_SENTENCES,
      buildClipUnits,
      isLongFormTranscript,
      normalizeOutline,
      outlinePrompt,
      parseOutline,
      planLongFormScript,
    } = await import("./script");

    // 180 sentences spanning 18 minutes across 3 sources (60 sentences / 6 min each)
    const longSentences: Sentence[] = Array.from({ length: 180 }, (_, k) => {
      const clip = Math.floor(k / 60);
      const local = k % 60;
      const src = `ver_long_${clip + 1}`;
      return {
        n: k + 1,
        src,
        text: `long sentence ${k + 1} in clip ${clip + 1}`,
        s: local * 6,
        e: local * 6 + 5,
        w0: local * 5,
        w1: local * 5 + 4,
      };
    });
    expect(longSentences.length).toBeGreaterThan(LONG_FORM_SENTENCES);
    expect(isLongFormTranscript(longSentences)).toBe(true);
    expect(isLongFormTranscript(sentences)).toBe(false);

    // Chronology preservation in scriptPrompt: included ONLY when chronology === "preserve"
    const preservePrompt = scriptPrompt({
      sentences,
      titles: { ver_a: "Take A", ver_b: "Take B" },
      brief: "Chronological vlog",
      script: "",
      versions: 1,
      targetS: 60,
      chronology: "preserve",
    });
    expect(preservePrompt.system).toMatch(/chronological order/i);
    const reorderPrompt = scriptPrompt({
      sentences,
      titles: { ver_a: "Take A", ver_b: "Take B" },
      brief: "Chronological vlog",
      script: "",
      versions: 1,
      targetS: 60,
      chronology: "reorder_script",
    });
    expect(reorderPrompt.system).not.toMatch(/chronological order/i);

    const units = buildClipUnits(longSentences, { ver_long_1: "Intro", ver_long_2: "Middle", ver_long_3: "Outro" });
    expect(units.length).toBeGreaterThanOrEqual(4);

    // normalizeOutline enforces chronological order when chronology === "preserve" even if AI proposes reversed units
    const reversedRaw = parseOutline(
      JSON.stringify({
        chapters: [
          { id: "C1", title: "Late", units: [units.at(-1)!.index] },
          { id: "C2", title: "Early", units: [1] },
        ],
      }),
    );
    const normPreserve = normalizeOutline(reversedRaw, units, "preserve");
    const flatPreserve = normPreserve.flatMap((c) => c.units);
    for (let k = 1; k < flatPreserve.length; k++) {
      expect(flatPreserve[k]!).toBeGreaterThan(flatPreserve[k - 1]!);
    }

    // outlinePrompt mentions chronological rule when chronology === "preserve"
    expect(outlinePrompt({ units, brief: "Doc", script: "", targetS: 600, versions: 1, chronology: "preserve" }).system).toMatch(/chronological/i);

    // End-to-end planLongFormScript: Stage 1 outline -> Stage 2 parallel chapters (concurrency <= 3) -> stitched RawScript
    let active = 0;
    let peak = 0;
    let outlineCalls = 0;
    const chapterSystems: string[] = [];
    const stitched = await planLongFormScript(
      {
        sentences: longSentences,
        titles: { ver_long_1: "Intro", ver_long_2: "Middle", ver_long_3: "Outro" },
        brief: "Keep the full journey in order",
        script: "",
        versions: 2,
        targetS: 600,
        chronology: "preserve",
      },
      async (sys) => {
        outlineCalls++;
        expect(sys).toMatch(/chronological/i);
        // 5 chapters so bounded concurrency (3) is actually exercised
        const chunkSize = Math.ceil(units.length / 5);
        return Array.from({ length: 5 }, (_, ci) => ({
          id: `C${ci + 1}`,
          title: `Chapter ${ci + 1}`,
          goal: `Cover part ${ci + 1}`,
          units: units.slice(ci * chunkSize, (ci + 1) * chunkSize).map((u) => u.index),
        })).filter((c) => c.units.length > 0);
      },
      async (sys, user) => {
        chapterSystems.push(sys);
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 15));
        active--;
        // Extract first two global sentence numbers listed in this chapter's prompt
        const nums = [...user.matchAll(/^(\d+) S\d+ /gm)].map((m) => Number(m[1]));
        const first = nums[0]!;
        const second = nums[1] ?? first;
        return {
          lines: [
            { id: "L1", text: `Line ${first}`, textOmitted: false, takes: [{ first, last: first, score: 0.9 }] },
            { id: "L2", text: `Line ${second}`, textOmitted: false, takes: [{ first: second, last: second, score: 0.85 }] },
          ],
          versions: [
            { name: "Main Cut", lines: ["L1", "L2"] },
            { name: "Alt Cut", lines: ["L1"] },
          ],
        };
      },
    );

    expect(outlineCalls).toBe(1);
    expect(chapterSystems.length).toBeGreaterThanOrEqual(4);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(CHAPTER_CONCURRENCY);
    for (const sys of chapterSystems) expect(sys).toMatch(/chronological order/i);
    // Line IDs are uniquely namespaced per chapter and preserve chapter order across both versions
    expect(stitched.versions).toHaveLength(2);
    expect(stitched.lines.length).toBe(chapterSystems.length * 2);
    expect(new Set(stitched.lines.map((l) => l.id)).size).toBe(stitched.lines.length);
    const firstNums = stitched.versions[0]!.lines.map((id) => stitched.lines.find((l) => l.id === id)!.takes[0]!.first);
    for (let k = 1; k < firstNums.length; k++) {
      expect(firstNums[k]!).toBeGreaterThan(firstNums[k - 1]!);
    }
  });
});

