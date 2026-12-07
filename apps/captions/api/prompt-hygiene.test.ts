import { describe, expect, it } from "vitest";
import type { TimelineView } from "../contracts/edit-timeline";
import { MAC_NOTE, SYSTEM } from "./assistant";
import { directorPrompt, revisePrompt } from "./editor/chat";
import { EDITOR_GUIDE, workFor } from "./mcp";
import { RETIRED_TOOL_ALIASES } from "./mcp-tools";
import { editorAgentTools } from "./mcp-tools/editor-agent";

const sampleView: TimelineView = {
  name: "Sample Edit",
  fps: 30,
  width: 1080,
  height: 1920,
  duration: 300,
  tracks: [],
  markers: [],
  words: [],
  flags: [],
};

describe("Prompt hygiene (REM-03)", () => {
  const surfaces: Array<{ name: string; text: string }> = [
    { name: "assistant.SYSTEM", text: SYSTEM },
    { name: "assistant.MAC_NOTE", text: MAC_NOTE },
    { name: "editor.chat.directorPrompt", text: directorPrompt("Sample Edit", "v1") },
    {
      name: "editor.chat.revisePrompt",
      text: revisePrompt("Sample Edit", "v1", sampleView, [{ id: "c1", t: 1, text: "Tighten the hook", anchors: [], drawn: false, refs: 0, replies: [], edits: [] }]),
    },
    { name: "mcp.EDITOR_GUIDE", text: EDITOR_GUIDE },
  ];

  it("never references any retired tool alias in assistant, director, revise, or MCP prompts", () => {
    const retired = [...RETIRED_TOOL_ALIASES.keys()];
    expect(retired.length).toBeGreaterThan(0);
    for (const surface of surfaces) {
      for (const alias of retired) {
        const re = new RegExp(`\\b${alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i");
        expect(surface.text, `${surface.name} must not mention retired tool "${alias}"`).not.toMatch(re);
      }
    }
  });

  it("documents render_sandbox and 3-tier intent tools consistently across SYSTEM, directorPrompt, revisePrompt, and EDITOR_GUIDE", () => {
    const requiredTools = ["render_sandbox", "timeline_reframe", "timeline_audio_mix", "timeline_arrange", "timeline_map_emit"];
    for (const surface of [surfaces[0]!, surfaces[2]!, surfaces[3]!, surfaces[4]!]) {
      for (const tool of requiredTools) {
        expect(surface.text, `${surface.name} should mention ${tool}`).toContain(tool);
      }
    }
    expect(SYSTEM).toContain("timeline_compose");
    expect(SYSTEM).toContain("stage_only");
    expect(SYSTEM).toContain("file_to_review");
    expect(SYSTEM).toContain("stage: true");
  });

  it("does not contradict MAC_NOTE local-shell rendering rules in EDITOR_GUIDE or SYSTEM", () => {
    expect(MAC_NOTE).toContain("All edits, cards, renders, animations, library imports, styles, and reviews must go through Creator Toolset MCP tools");
    expect(SYSTEM).toContain("All edits, cards, renders, animations, library imports, styles, and reviews must go through Creator Toolset MCP tools");
    expect(EDITOR_GUIDE).toContain("All edits, cards, and renders");
    expect(EDITOR_GUIDE).toContain("Creator Toolset MCP tools");
  });

  it("forbids procedural local SFX synthesis and closes the editor_critique self-grading loophole", () => {
    expect(MAC_NOTE).not.toContain("to synthesize a local sound effect");
    expect(MAC_NOTE).not.toContain("before synthesizing files locally");
    expect(MAC_NOTE).toContain("never procedurally synthesize local sound effects");
    expect(SYSTEM).toContain("never procedurally synthesize local WAV sound effects");

    const critiqueWork = editorAgentTools.work!("editor_critique", {}, { id: "ed1", name: "Test", draft: "v1", queued: true });
    expect(critiqueWork?.resume).toBeDefined();
    expect(critiqueWork!.resume).not.toContain("fix any real issues");
    expect(critiqueWork!.resume).toContain("Address every flagged issue");
    expect(critiqueWork!.resume).toContain("fix it now instead of only offering to");
  });

  it("keeps editor-agent MCP schemas and render_sandbox work cards aligned with handlers", () => {
    const mapDef = editorAgentTools.defs.find((d) => d.name === "timeline_map_emit");
    const genEnum = ((mapDef?.inputSchema as { properties?: Record<string, { enum?: string[] }> }).properties?.generator?.enum ?? []);
    expect(genEnum).toContain("render_sandbox");

    const sfxDef = editorAgentTools.defs.find((d) => d.name === "sfx_add");
    const soundProps = (sfxDef?.inputSchema as { properties?: { sounds?: { items?: { properties?: Record<string, unknown> } } } }).properties?.sounds?.items?.properties ?? {};
    expect(soundProps).toHaveProperty("align");
    expect(soundProps).toHaveProperty("normalize");
    expect(soundProps).toHaveProperty("raw_gain");

    for (const toolName of ["timeline_reframe", "timeline_audio_mix", "timeline_arrange"]) {
      const def = editorAgentTools.defs.find((d) => d.name === toolName);
      const props = (def?.inputSchema as { properties?: Record<string, unknown> }).properties ?? {};
      expect(props, `${toolName} should expose optional stage`).toHaveProperty("stage");
    }

    const reviewWork = workFor("render_sandbox", { title: "Bespoke Cut" }, { assetId: "ast_1", versionN: 2, variant: "v1", staged: false });
    expect(reviewWork?.card).toMatchObject({ kind: "review", href: "/review/ast_1?v=2", status: "done" });

    const stagedWork = workFor("render_sandbox", { title: "Bespoke Cut" }, { editId: "ed_1", variant: "v1", staged: true });
    expect(stagedWork?.card).toMatchObject({ kind: "edit", href: "/editor/ed_1", status: "done" });
  });
});
