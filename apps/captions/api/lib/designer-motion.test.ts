import { describe, expect, it } from "vitest";
import { listenForMotion, motionReply, motionRequest } from "./designer-motion";
import { motionTools } from "../mcp-tools/motion";
import type { ToolContext } from "../mcp-tools/types";

describe("open Designer commands", () => {
  it("keeps the live request and reply with the chosen account, design and opening", async () => {
    const controller = new AbortController();
    const first = listenForMotion("owner", "slide", "first", controller.signal);
    const second = listenForMotion("owner", "slide", "second", controller.signal);
    expect(await motionRequest("owner", "slide", {})).toMatchObject({ views: ["first", "second"] });
    const answer = motionRequest("owner", "slide", { view: "second", edits: [{ op: "erase" }] });
    const { work } = await second;
    expect(work?.request.edits).toEqual([{ op: "erase" }]);
    const id = work!.id;
    expect(motionReply("other", "slide", "second", id, {})).toBe(false);
    expect(motionReply("owner", "different", "second", id, {})).toBe(false);
    expect(motionReply("owner", "slide", "first", id, {})).toBe(false);
    expect(motionReply("owner", "slide", "second", id, { revision: 8 })).toBe(true);
    expect(motionReply("owner", "slide", "second", id, {})).toBe(false);
    expect(await answer).toEqual({ view: "second", revision: 8 });
    controller.abort();
    expect(await first).toEqual({});
  });

  it("keeps a direct custom operation intact and returns exact-time images separately", async () => {
    const replies: unknown[] = [];
    const ctx = { json: async (_url: string, _method: string, payload: unknown) => {
      replies.push(payload);
      return { images: [{ ms: 410, png: "pixels" }] };
    } } as unknown as ToolContext;
    const edits = [{ command: "motion.keyframe", params: { time: 300, property: "Opacity", value: { Scalar: 0.73 } } }];
    await motionTools.handlers.design_apply({ id: "d", document: 17, revision: 2, view: "v", edits }, ctx);
    expect(replies[0]).toEqual({ uid: 17, revision: 2, view: "v", edits });
    const result = await motionTools.handlers.design_look({ id: "d", frame: 4, times: [410], edits }, ctx);
    expect(replies[1]).not.toHaveProperty("edits");
    expect(result).toEqual({ _images: [{ text: "Frame 4 at 410 ms", jpeg: "pixels", mimeType: "image/png" }] });
  });
});
