import { describe, expect, it } from "vitest";
import { isPluginGateId, readiness, toolsUsing, TOOLS, TOOL_NEEDS, usesAi } from "./tools";

describe("plug-in gate ids", () => {
  it("accepts a plug-in's own id, and refuses an app id, a retired app id and a malformed id", () => {
    expect(isPluginGateId("tiny-footage")).toBe(true);
    expect(isPluginGateId("media")).toBe(false);
    expect(isPluginGateId("finals")).toBe(false);
    expect(isPluginGateId("Tiny Footage")).toBe(false);
  });
});

describe("TOOL_NEEDS readiness", () => {

  it("allows manual writing and editing, and offers the account’s own AI for Workshop chat", () => {
    expect(readiness("workshop", []).ready).toBe(true);
    expect(readiness("editor", []).ready).toBe(true);
    expect(readiness("workshop", ["project", "ai", "ANTHROPIC_API_KEY"]).extra).toContain(TOOL_NEEDS.workshop[1]);
    const r = readiness("workshop", ["project", "ownAi"]);
    expect(r.ready).toBe(true);
    expect(r.extra.map((n) => n.anyOf)).toEqual([["PERPLEXITY_API_KEY"]]);
  });

  it("every tool has a row list, and the key → tools direction matches it", () => {
    for (const t of TOOLS) expect(Array.isArray(TOOL_NEEDS[t])).toBe(true);
    expect(toolsUsing("DEEPGRAM_API_KEY")).toEqual(["instagram", "captions", "media", "editor", "notes", "guides"]);
    expect(toolsUsing("apify")).toEqual(["instagram"]);
    expect(TOOLS.filter(usesAi)).toEqual(["instagram", "workshop", "captions", "media", "editor", "notes", "guides"]);
  });
});

describe("home order and need copy", () => {
  it("TOOL_GROUPS is the home's order and lists every tool once", async () => {
    const { TOOL_GROUPS } = await import("./tools");
    expect(TOOL_GROUPS.map((g) => g.label)).toEqual(["Plan", "Make", "Distribute", "Extras"]);
    expect(TOOL_GROUPS.map((g) => g.tools)).toEqual([
      ["instagram", "workshop"],
      ["media", "editor", "review"],
      [],
      ["enhance", "captions", "design", "animator", "stories", "notes", "guides"],
    ]);
    expect(TOOL_GROUPS.flatMap((g) => g.tools).sort()).toEqual([...TOOLS].sort());
  });

  it("every need has a sentence", async () => {
    const { NEED_SENTENCE } = await import("./tools");
    const used = new Set(TOOLS.flatMap((t) => TOOL_NEEDS[t].flatMap((n) => [...n.anyOf])));
    for (const h of used) expect(NEED_SENTENCE[h as keyof typeof NEED_SENTENCE], h).toBeTruthy();
  });

  it("names every row one way: the thing to add (an optional row adds what it gives), one line for what is missing", async () => {
    const { needsLine } = await import("./tools");
    for (const t of TOOLS)
      for (const n of TOOL_NEEDS[t]) {
        expect(n.what, `${t}: ${n.what}`).toMatch(n.optional ? /^(A|An) [^:]+: [a-zA-Z]/ : /^(A|An) [^:]+$/);
        // more than one key does: the row says what the keys are for, in plain words: never a brand, never just "An API key"
        if (n.form === "keys" && n.anyOf.length > 1) expect(n.what, `${t}: ${n.what}`).toMatch(/^An? [a-z ]+ key\b/);
      }
    expect(needsLine([TOOL_NEEDS.instagram[0], TOOL_NEEDS.instagram[1]])).toBe("Needs a workspace and an Instagram sign-in or an Apify key");
    expect(needsLine([TOOL_NEEDS.notes[1]])).toBe("Needs an AI provider");
    // a list's row is the thing to do, in the words of the setup screens; an optional one says what it adds
    const { needAction, optionalAdds } = await import("./tools");
    expect(needAction(TOOL_NEEDS.workshop[1])).toEqual({ title: "Connect your AI", button: "Connect" });
    expect(needAction(TOOL_NEEDS.media[0])).toEqual({ title: "Set up the Media Library", button: "Set up" });
    expect(needAction(TOOL_NEEDS.editor[2])).toEqual({ title: "Add a transcription key", button: "Add key" });
    expect(needAction(TOOL_NEEDS.instagram[1]).title).toBe("Connect Instagram");
    expect(needAction({ what: "An OpenAI key: search by meaning", form: "keys" }).title).toBe("Add an OpenAI key");
    expect(optionalAdds({ what: "An OpenAI key: search by meaning" })).toBe("Search by meaning.");
    expect(optionalAdds({ what: "An AI provider" })).toBeUndefined();
    for (const t of TOOLS) for (const n of TOOL_NEEDS[t]) expect(needAction(n).title, n.what).toMatch(/^(Connect|Set up|Add|Create) \S/);
  });
});
