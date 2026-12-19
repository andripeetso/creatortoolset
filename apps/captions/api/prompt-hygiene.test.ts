import { describe, expect, it } from "vitest";
import type { TimelineView } from "../contracts/edit-timeline";
import { MAC_NOTE, SYSTEM } from "./assistant";
import { directorPrompt, revisePrompt } from "./editor/chat";
import { EDITOR_GUIDE, workFor } from "./mcp";
import { RETIRED_TOOL_ALIASES } from "./mcp-tools";
import { EDIT_START } from "./editor/house";
import { guideFor, guideTool } from "./mcp-tools/editor-guide";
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
    { name: "editor_guide", text: JSON.stringify(guideFor({ brief: "Make a documentary", passes: true })) },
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

  it("aligns MAC_NOTE, SYSTEM, and EDITOR_GUIDE around native harness freedom + render_check + Review filing", () => {
    expect(MAC_NOTE).not.toContain("Never use Bash");
    expect(MAC_NOTE).toContain("render_check");
    expect(SYSTEM).toContain("render_check");
    expect(EDITOR_GUIDE).toContain("render_check");
    expect(EDITOR_GUIDE).toContain("editor_pack");
  });

  it("offers production advice on request without requiring approval stops", () => {
    const guide = guideFor({ brief: "Make a documentary", passes: true }).workflow;
    for (const prompt of [SYSTEM, EDITOR_GUIDE]) {
      expect(prompt).toContain(EDIT_START);
      expect(prompt).not.toContain(guide);
    }
    expect(EDIT_START).toContain("editor_guide");
    expect(EDIT_START.length + JSON.stringify(guideTool).length).toBeLessThan(guide.length);
    expect(guide).toContain("one representative sequence");
    expect(guide).toContain("front matter");
    expect(guide).toContain("Keep the supplied story");
    expect(guide).toContain("without adding approval stops");
    expect(guide).toContain("If the creator asks to review");
    expect(guide).toContain("recording and spending permissions separate");
    expect(guide).toContain("visual treatments for the same moment");
    expect(guide).toContain("editor_coverage");
    expect(guide).toContain("For narration pauses");
    expect(guide).toContain("read_s");
    expect(guide).toContain("cut_checks");
    expect(guide).toContain("accidental drops to silence");
    expect(guide).toContain("Keep framing steady while people read");
    expect(guide).toContain("repeated_actions");
    expect(guide).toContain("remove retries and detours");
    expect(guide).toContain("embedded music");
    expect(guide).toContain("name the missing scene");
    expect(guide).toContain("uninterrupted run");
    expect(guide).toContain("unrequested AI imagery");
    expect(guide).toContain("one continuous move");
  });

  it("keeps sound constraints and treats critique as optional evidence", () => {
    expect(MAC_NOTE).not.toContain("to synthesize a local sound effect");
    expect(MAC_NOTE).not.toContain("before synthesizing files locally");
    expect(MAC_NOTE).toContain("never procedurally synthesize local sound effects");
    expect(SYSTEM).toContain("never procedurally synthesize local WAV sound effects");

    const critiqueWork = editorAgentTools.work!("editor_critique", {}, { id: "ed1", name: "Test", draft: "v1", queued: true });
    expect(critiqueWork?.resume).toBeDefined();
    expect(SYSTEM).toContain("editor_critique is optional");
    expect(SYSTEM).not.toContain("inspect with editor_look and editor_critique");
    expect(critiqueWork!.resume).toContain("verify relevant findings");
    expect(critiqueWork!.resume).toContain("preserve intentional choices");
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
