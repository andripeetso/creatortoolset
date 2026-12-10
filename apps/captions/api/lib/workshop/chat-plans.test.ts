import { describe, expect, it } from "vitest";
import { askedForCaption, askedForPinned, askedOnlyForCaption, editsForNewDocument, gateCompanionEdits, parseTurn } from "./chat-plans";

describe("parseTurn", () => {
  it("parses reply and every op shape, dropping malformed ones", () => {
    const t = parseTurn(
      JSON.stringify({
        reply: "Tightened the hook.",
        edits: [
          { op: "replace", id: "b2", text: "New" },
          { op: "insert_after", id: "b2", text: "After" },
          { op: "insert_before", block: "b1", content: "Before" },
          { op: "append", text: "End" },
          { op: "delete", id: "b3" },
          { op: "replace", id: "caption", text: "Under the post." },
          { op: "replace", id: "pinned", text: "Book a lesson." },
          { op: "add_hook", text: "Closing her mouth" },
          { op: "replace", id: "h1", text: "Wait for it" },
          { op: "delete", id: "h2" },
          { op: "replace", id: "nope", text: "x" },
          { op: "append", text: "" },
          "junk",
        ],
      }),
    );
    expect(t.reply).toBe("Tightened the hook.");
    expect(t.edits).toEqual([
      { op: "replace", id: "b2", text: "New" },
      { op: "insert_after", id: "b2", text: "After" },
      { op: "insert_before", id: "b1", text: "Before" },
      { op: "append", text: "End" },
      { op: "delete", id: "b3" },
      { op: "set_caption", text: "Under the post." },
      { op: "set_pinned", text: "Book a lesson." },
      { op: "add_hook", text: "Closing her mouth" },
      { op: "replace", id: "h1", text: "Wait for it" },
      { op: "delete", id: "h2" },
    ]);
    expect(t.newDocument).toBeUndefined();
    expect(t.revertTo).toBeUndefined();
  });

  it("accepts a new document and a revert, validates them", () => {
    const t = parseTurn('```json\n{"reply":"Carousel version started.","newDocument":{"kind":"carousel","title":"Carousel version"},"revertTo":"v3"}\n```');
    expect(t.newDocument).toEqual({ kind: "carousel", title: "Carousel version" });
    expect(t.revertTo).toBe("v3");
    expect(parseTurn('{"reply":"x","newDocument":{"kind":"notes","title":"n"},"revertTo":"three"}')).toEqual({ reply: "x", edits: [] });
  });

  it("takes fetch requests, a search, research and an audit proposal", () => {
    const t = parseTurn('{"reply":"Pulling.","fetch":[{"source":"S2","parts":["transcript","comments","poem"]},{"source":"","parts":["caption"]},{"source":"S1","parts":[]}],"search":"puppy pool"}');
    expect(t.fetch).toEqual([{ source: "S2", parts: ["transcript", "comments"] }]);
    expect(t.search).toBe("puppy pool");
    expect(parseTurn('{"needComments":true}')).toMatchObject({ reply: "Pulling that in.", fetch: [{ source: "*", parts: ["comments"] }] });
    expect(parseTurn('{"reply":"Reading voice.","fetch":[{"source":"K1"}]}')).toMatchObject({
      reply: "Reading voice.",
      fetch: [{ source: "K1", parts: [] }],
    });
    expect(parseTurn('{"reply":"Reading.","fetch":[{"source":"voice.md"}]}')).toMatchObject({ fetch: [{ source: "voice.md", parts: [] }] });
    expect(parseTurn('{"reply":"Stats.","fetch":[{"source":"account"}]}')).toMatchObject({ fetch: [{ source: "account", parts: [] }] });
    expect(parseTurn('{"reply":"Stats.","fetch":[{"source":"@tinyacrobatics"}]}')).toMatchObject({ fetch: [{ source: "@tinyacrobatics", parts: [] }] });
    expect(parseTurn('{"search":"swim"}')).toEqual({ reply: "Let me look in the library.", edits: [], search: "swim" });
    expect(parseTurn('{"reply":"Checking.","research":{"question":"Was it about swimming?","depth":"deep"},"audit":"quick"}')).toMatchObject({ research: { question: "Was it about swimming?", depth: "deep" }, audit: "quick" });
    expect(() => parseTurn('{"search":"x"}')).toThrow(/neither a reply nor edits/);
  });

  it("throws on an empty answer and fills a reply when only edits came back", () => {
    expect(() => parseTurn('{"edits":[]}')).toThrow(/neither a reply nor edits/);
    expect(parseTurn('{"edits":[{"op":"append","text":"Hi"}]}').reply).toBe("Done.");
  });
});

describe("gateCompanionEdits", () => {
  const cap = (text: string) => ({ op: "set_caption" as const, text });
  const ctx = (over: { message?: string; caption?: string; pinned?: string } = {}) => ({
    message: "write the carousel",
    caption: "",
    pinned: "",
    ...over,
  });

  it("detects which field this turn asked for without false positives or false negatives", () => {
    expect(askedForPinned("put that in the pinned comment")).toBe(true);
    expect(askedForPinned("tighten the hook")).toBe(false);
    expect(askedForCaption("write the description")).toBe(true);
    expect(askedForCaption("shorten the description")).toBe(true);
    expect(askedForCaption("write the carousel")).toBe(false);
    expect(askedForCaption("descriptions start with Most families")).toBe(true);
    expect(askedForCaption("add that to my caption")).toBe(true);
    expect(askedForCaption("Fix the description of the morning routine in paragraph 2")).toBe(false);
    expect(askedForCaption("the description of the product")).toBe(false);
    expect(askedForCaption("Rewrite the description of step 2")).toBe(false);

    expect(askedOnlyForCaption("Write the post description")).toBe(true);
    expect(askedOnlyForCaption("Another take of the post description")).toBe(true);
    expect(askedOnlyForCaption("descriptions start with Most families and then add the income split")).toBe(true);
    expect(askedOnlyForCaption("rewrite as a normal Instagram caption like the ones I usually post")).toBe(true);
    expect(askedOnlyForCaption("Write a caption for this reel")).toBe(true);
    expect(askedOnlyForCaption("Write the post description for this carousel")).toBe(true);
    expect(askedOnlyForCaption("Write a caption for this video")).toBe(true);
    expect(askedOnlyForCaption("Write a caption for this ad")).toBe(true);
    expect(askedOnlyForCaption("Write a caption for these carousels")).toBe(true);

    expect(askedOnlyForCaption("Fix the description of the morning routine in paragraph 2")).toBe(false);
    expect(askedOnlyForCaption("write the description and tighten the hook")).toBe(false);
    expect(askedOnlyForCaption("Write the caption and tighten slide 2")).toBe(false);
    expect(askedOnlyForCaption("Write a caption for this reel and tighten slide 2")).toBe(false);
    expect(askedOnlyForCaption("Write a new carousel and the post description for it.")).toBe(false);
    expect(askedOnlyForCaption("Write the caption and the pinned comment")).toBe(false);
    expect(askedOnlyForCaption("Write the caption and tighten the body")).toBe(false);
    expect(askedOnlyForCaption("Write a caption and fix the intro")).toBe(false);
    expect(askedOnlyForCaption("Write a caption and rewrite paragraph 2")).toBe(false);
    expect(askedOnlyForCaption("Write a caption and update the scripts")).toBe(false);
    expect(askedOnlyForCaption("Write a caption and polish the headline")).toBe(false);
    expect(askedOnlyForCaption("Write a caption and shorten the opening")).toBe(false);
  });

  it("keeps a caption edit when they pasted their own wording and asked to add to it", () => {
    const opening = "Most families in the study didn't book lessons for development -- they did it so their child would be safe around water.";
    const next = `${opening}\n\nSo the coordination gains were extra. And it held in every socio-economic group.`;
    expect(
      gateCompanionEdits([cap(next)], ctx({
        message: `descriptions start with "${opening}" and then add socioeconomic to the end`,
        caption: opening,
      })),
    ).toEqual([cap(next)]);
    expect(
      gateCompanionEdits([cap(next)], ctx({
        message: `keep this and add the income split at the end:\n${opening}`,
        caption: opening,
      })),
    ).toEqual([cap(next)]);
  });
});

describe("editsForNewDocument", () => {
  it("keeps captions, pinned comments, hooks and appends; turns edits that named the old piece into slides; drops deletes and old hooks", () => {
    expect(
      editsForNewDocument([
        { op: "set_caption", text: "Caption." },
        { op: "replace", id: "b1", text: "New slide." },
        { op: "insert_after", id: "b2", text: "Another." },
        { op: "delete", id: "b3" },
        { op: "replace", id: "h1", text: "An old hook." },
        { op: "append", text: "Appended." },
        { op: "set_pinned", text: "Pinned." },
        { op: "add_hook", text: "Hook two." },
      ]),
    ).toEqual([
      { op: "set_caption", text: "Caption." },
      { op: "append", text: "New slide." },
      { op: "append", text: "Another." },
      { op: "append", text: "Appended." },
      { op: "set_pinned", text: "Pinned." },
      { op: "add_hook", text: "Hook two." },
    ]);
  });
});

it("reads the lines the author gave their own version of, and nothing that isn't a pair", () => {
  const plan = parseTurn(JSON.stringify({ reply: "Done.", edits: [], theirs: [{ from: "No tiers.", to: "it's completely free" }, { from: "half" }, "nope"] }));
  expect(plan.theirs).toEqual([{ from: "No tiers.", to: "it's completely free" }]);
  expect(parseTurn(JSON.stringify({ reply: "Done.", edits: [], theirs: null })).theirs).toBeUndefined();
});
