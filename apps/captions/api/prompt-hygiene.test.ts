import { describe, expect, it } from "vitest";
import { MAC_NOTE, SYSTEM } from "./assistant";
import { directorPrompt } from "./editor/chat";
import { EDITOR_GUIDE } from "./mcp";
import { RETIRED_TOOL_ALIASES } from "./mcp-tools";
import { editorAgentTools } from "./mcp-tools/editor-agent";

describe("Prompt hygiene (REM-03)", () => {
  const surfaces: Array<{ name: string; text: string }> = [
    { name: "assistant.SYSTEM", text: SYSTEM },
    { name: "assistant.MAC_NOTE", text: MAC_NOTE },
    { name: "editor.chat.directorPrompt", text: directorPrompt("Sample Edit", "v1") },
    { name: "mcp.EDITOR_GUIDE", text: EDITOR_GUIDE },
  ];

  it("never references any retired tool alias in assistant, director, or MCP prompts", () => {
    const retired = [...RETIRED_TOOL_ALIASES.keys()];
    expect(retired.length).toBeGreaterThan(0);
    for (const surface of surfaces) {
      for (const alias of retired) {
        const re = new RegExp(`\\b${alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i");
        expect(surface.text, `${surface.name} must not mention retired tool "${alias}"`).not.toMatch(re);
      }
    }
  });

  it("documents high-level intent tools consistently across SYSTEM, directorPrompt, and EDITOR_GUIDE", () => {
    const intentTools = ["timeline_reframe", "timeline_audio_mix", "timeline_arrange"];
    for (const surface of [surfaces[0]!, surfaces[2]!, surfaces[3]!]) {
      for (const tool of intentTools) {
        expect(surface.text, `${surface.name} should mention ${tool}`).toContain(tool);
      }
    }
  });

  it("does not contradict MAC_NOTE local-shell rendering rules in EDITOR_GUIDE", () => {
    expect(MAC_NOTE).toContain("All edits, cards, renders, animations, library imports, styles, and reviews must go through Creator Toolset MCP tools");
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
});
