import { describe, expect, it } from "vitest";
import { chatPairs, EDIT_LOG_MAX, editsFile, mergeLog, pairsOf, renderPairs, type EditPair } from "./edit-log";
import { buildTurnPrompt } from "./chat-prompt";
import { newDocument } from "./doc";

const ai = "Fine for the bus. It's the whole trip in one that adds up.";
const his = "They're fine a short bus ride but not for the whole afternoon (that adds up)";

describe("the author's rewrites of the AI's text", () => {
  const doc = { id: "d1", kind: "carousel" as const, title: "Strength training", userEdits: [
    { blockId: "caption", from: ai, fromAuthor: "ai" as const, to: his, at: 5 },
    { blockId: "b3", from: "Chest, back, side", fromAuthor: "ai" as const, to: "Chest, back, sides", at: 6 }, // a typo fix
    { blockId: "b4", from: "My own line", fromAuthor: "user" as const, to: "My own line, again", at: 7 }, // the author's own text
  ] };

  it("keeps the AI text and the author's version word for word, nothing else", () => {
    const pairs = pairsOf(doc);
    expect(pairs).toEqual([{ key: `d1:caption:${ai.slice(0, 60)}`, kind: "description", docKind: "carousel", docTitle: "Strength training", from: ai, to: his, at: 5 }]);
  });

  it("skips punctuation tweaks and scattered typo fixes on long blocks, but keeps substantive rewrites", () => {
    const longBase = Array.from({ length: 60 }, (_, i) => `word${i}`).join(" ");
    const twoTypos = longBase.replace("word3", "typo3").replace("word55", "typo55");
    const punctOnly = `${longBase}, really?`.replace(", really?", "!");
    const fourChanged = longBase.replace("word1", "one").replace("word10", "ten").replace("word30", "thirty").replace("word50", "fifty");
    const longDoc = {
      id: "dlong",
      kind: "reel" as const,
      title: "Long script",
      userEdits: [
        { blockId: "b1", from: longBase, fromAuthor: "ai" as const, to: twoTypos, at: 1 },
        { blockId: "b2", from: longBase, fromAuthor: "ai" as const, to: punctOnly, at: 2 },
        { blockId: "b3", from: longBase, fromAuthor: "ai" as const, to: fourChanged, at: 3 },
      ],
    };
    const pairs = pairsOf(longDoc);
    expect(pairs).toHaveLength(1);
    expect(pairs[0]!.key).toContain("dlong:b3:");
  });

  it("keeps what the author cut out of the AI's text as a cut, and never the author's own removed text", () => {
    const cut = { id: "d2", kind: "carousel" as const, title: "Cuts", userEdits: [
      { blockId: "b2", from: "Nobody needs a second hour of the same drill", fromAuthor: "ai" as const, at: 8 },
      { blockId: "b5", from: "A line I wrote myself, then cut", fromAuthor: "user" as const, at: 9 },
    ] };
    const pairs = pairsOf(cut);
    expect(pairs).toEqual([{ key: "d2:b2:Nobody needs a second hour of the same drill", kind: "slide", docKind: "carousel", docTitle: "Cuts", from: "Nobody needs a second hour of the same drill", to: "", at: 8 }]);
    expect(renderPairs(pairs, "slides")).toContain("--- The author made it:\n(cut)");
    expect(editsFile(pairs)).toContain("The author made it:\n\n(cut)");
  });

  it("replaces a later save of the same rewrite, preserves chronological order, and enforces EDIT_LOG_MAX per workspace", () => {
    const first = mergeLog([], pairsOf(doc));
    const again = mergeLog(first, pairsOf({ ...doc, userEdits: [{ ...doc.userEdits[0]!, to: `${his}!`, at: 9 }] }));
    expect(again).toHaveLength(1);
    expect(again[0]!.to).toBe(`${his}!`);

    // Re-saving an older doc does not bump its timestamp past newer edits
    const mk = (id: string, at: number, projectId?: string): EditPair => ({
      key: `${id}:b1:x`,
      kind: "slide",
      docKind: "carousel",
      docTitle: id,
      from: `from ${id}`,
      to: `to ${id}`,
      at,
      projectId,
    });
    const ordered = mergeLog([mk("newer", 500, "wsA")], [mk("older", 100, "wsA")]);
    expect(ordered.map((p) => p.docTitle)).toEqual(["older", "newer"]);

    // Busy workspace A (310 edits) never evicts older edits in workspace B
    const wsB = [mk("b1", 1, "wsB"), mk("b2", 2, "wsB")];
    const wsA = Array.from({ length: EDIT_LOG_MAX + 15 }, (_, i) => mk(`a${i}`, 100 + i, "wsA"));
    const merged = mergeLog(wsB, wsA);
    expect(merged.filter((p) => p.projectId === "wsA")).toHaveLength(EDIT_LOG_MAX);
    expect(merged.filter((p) => p.projectId === "wsB").map((p) => p.docTitle)).toEqual(["b1", "b2"]);
  });

  it("shows the writer compact style diffs capped per pair and total, without dumping full old scripts", () => {
    const pairs = pairsOf(doc);
    const block = renderPairs(pairs, "post descriptions");
    expect(block).toContain(`--- AI wrote:\n${ai}\n--- The author made it:\n${his}\n---`);
    expect(block).toContain("style diffs only");
    expect(editsFile(pairs)).toContain(`AI wrote:\n\n${ai}\n\nThe author made it:\n\n${his}`);
    const { user } = buildTurnPrompt({
      frameworks: [],
      rules: [],
      doc: newDocument("d1", "s1", "carousel", "C", { text: "x", now: 1 }),
      pinned: [],
      sources: [],
      history: [],
      message: "Write the post description",
      rewrites: { descriptions: pairs, pieces: [] },
    });
    expect(user).toContain("How the author rewrote the AI's post descriptions");
    expect(user).toContain(his);

    // Long multi-paragraph script: unchanged boilerplate is omitted and total output stays <= 3,500 chars
    const filler = (k: number) => `Unchanged paragraph ${k} ` + "detail ".repeat(45);
    const longFrom = [filler(1), filler(2), filler(3), "Old robotic hook sentence here.", filler(4), filler(5)].join("\n\n");
    const longTo = [filler(1), filler(2), filler(3), "Direct human opening line instead.", filler(4), filler(5)].join("\n\n");
    const longPairs: EditPair[] = Array.from({ length: 8 }, (_, i) => ({
      key: `d${i}:b1:x`,
      kind: "script",
      docKind: "reel",
      docTitle: `Script ${i}`,
      from: longFrom,
      to: longTo,
      at: 10 + i,
    }));
    const rendered = renderPairs(longPairs, "scripts");
    expect(rendered).toContain("Old robotic hook sentence here.");
    expect(rendered).toContain("Direct human opening line instead.");
    expect(rendered).not.toContain("Unchanged paragraph 1");
    expect(rendered).not.toContain("Unchanged paragraph 5");
    expect(rendered.length).toBeLessThanOrEqual(3_500);
  });

  it("deduplicates near-identical entries from the same doc/block and compacts long small diffs in editsFile", () => {
    const filler = (k: number) => `Steady paragraph ${k} ` + "context ".repeat(35);
    const bigFrom = [filler(1), filler(2), "Stiff AI transition line.", filler(3), filler(4)].join("\n\n");
    const bigTo = [filler(1), filler(2), "Natural human transition line.", filler(3), filler(4)].join("\n\n");
    const log: EditPair[] = [
      { key: "d1:b1:old", kind: "slide", docKind: "carousel", docTitle: "Same", from: "AI draft one here", to: "Author rewrite version one", at: 1000 },
      { key: "d1:b1:new", kind: "slide", docKind: "carousel", docTitle: "Same", from: "AI draft one here", to: "Author rewrite version one!", at: 2000 },
      { key: "d2:b1:big", kind: "script", docKind: "reel", docTitle: "Big Reel", from: bigFrom, to: bigTo, at: 3000 },
    ];
    const md = editsFile(log);
    expect(md).toContain("# How the author rewrote the AI's text (2), newest first");
    expect(md).toContain("Author rewrite version one!");
    expect(md).toContain("Natural human transition line.");
    expect(md).not.toContain("Steady paragraph 1");
    expect(md).not.toContain("Steady paragraph 4");
  });
});

describe("a version of the author's own given in the chat", () => {
  const slogan = "Raw takes in, first cut out. That's actually how this video started.";
  const pieces = [
    { id: "s1", kind: "reel", title: "Launch video script", blocks: [{ id: "b1", text: slogan, author: "ai" }, { id: "b2", text: "I made this one myself on a Sunday.", author: "user" }] },
    { id: "t1", kind: "thread", title: "Launch thread", blocks: [{ id: "b1", text: "No tiers. No credits. There's no way to pay me.", author: "ai" }] },
  ] as unknown as Parameters<typeof chatPairs>[2];
  const said = (text: string, extra: { pasted?: string[]; quotes?: string[] } = {}) => ({ text, pasted: extra.pasted ?? [], quotes: extra.quotes ?? [] });
  const authorMsg = `shit like "${slogan}"\n\nIn reality we'd say so you put the raw takes in here, wait a second and then you get your first or final cut out, however you wanna work best.`;

  it("keeps the quoted AI line and the author's version verbatim without mutating contractions", () => {
    const kept = chatPairs([{ from: slogan, to: "so you put the raw takes in here, wait a second and then you get your first or final cut out, however you wanna work best." }], said(authorMsg), pieces, 7);
    expect(kept).toEqual([{ key: `s1:chat:${slogan.slice(0, 60)}`, kind: "script", docKind: "reel", docTitle: "Launch video script", from: slogan, to: "so you put the raw takes in here, wait a second and then you get your first or final cut out, however you wanna work best.", at: 7 }]);
  });

  it("a complaint with no version of their own keeps nothing, and the writer's own rewrite is never the after", () => {
    const complaint = said('your twitter one still uses slogans like "No tiers. No credits. There\'s no way to pay me." jesus christ i hate those');
    expect(chatPairs([{ from: "No tiers. No credits. There's no way to pay me.", to: "It's free, and there isn't a paid version of it at all." }], complaint, pieces, 1)).toEqual([]);
    // message only quoted the piece back: no version of theirs
    expect(chatPairs([{ from: "No tiers. No credits.", to: "No tiers. No credits. There's no way to pay me." }], complaint, pieces, 1)).toEqual([]);
  });

  it("only a line of the AI's that they quoted or pointed at: not their own line, not one never mentioned", () => {
    expect(chatPairs([{ from: "I made this one myself on a Sunday.", to: "I made this one on a Sunday afternoon" }], said('"I made this one myself on a Sunday." I made this one on a Sunday afternoon'), pieces, 1)).toEqual([]);
    expect(chatPairs([{ from: slogan, to: "you put the raw takes in here" }], said("you put the raw takes in here and wait"), pieces, 1)).toEqual([]);
    // pointed at on the page (a selected line), their version in what they wrote next to it
    const pointed = chatPairs([{ from: "No tiers. No credits. There's no way to pay me.", to: "it's completely free and I made it that way on purpose" }], said("\n\nit's completely free and I made it that way on purpose", { quotes: ["No tiers. No credits."] }), pieces, 2);
    expect(pointed.map((p) => [p.docTitle, p.from, p.to])).toEqual([["Launch thread", "No tiers. No credits. There's no way to pay me.", "it's completely free and I made it that way on purpose"]]);
  });
});
