import { describe, expect, it } from "vitest";
import { MAC_NOTE, SYSTEM } from "./assistant";
import { directorPrompt } from "./editor/chat";
import { EDITOR_GUIDE } from "./mcp";
import { RETIRED_TOOL_ALIASES } from "./mcp-tools";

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
});
