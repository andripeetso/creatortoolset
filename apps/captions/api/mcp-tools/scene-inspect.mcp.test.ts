import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createCanvas } from "@napi-rs/canvas";
import { expect, it } from "vitest";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "scene-mcp-"));
process.env.APP_SECRET = "scene-test-secret";
const { createUser, newApiKey } = await import("../users");
const { handle } = await import("../mcp");

it("serves timed Review comparisons as native image blocks to an external harness", async () => {
  const creator = createUser("creator", "password1");
  const headers = new Headers({ authorization: `Bearer ${newApiKey(creator, "full")}` });
  const jpeg = await createCanvas(64, 48).encode("jpeg", 95);
  const call = async (url: string, init: RequestInit) => {
    expect(new Headers(init.headers).get("authorization")).toBe(headers.get("authorization"));
    if (url === "/api/review/assets/cut?quiet=1") return Response.json({ asset: { versions: [{ n: 1, duration: 10 }] } });
    if (url.startsWith("/api/review/assets/cut/v/1/frame?")) return new Response(new Uint8Array(jpeg), { headers: { "content-type": "image/jpeg" } });
    return new Response(null, { status: 404 });
  };
  const response = await handle(call, headers, {
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "scene_inspect", arguments: { samples: 2, ranges: [{ review: "cut", n: 1, start_s: 0, end_s: 1 }] } },
  }, "https://tools.example.com", creator);
  const result = response?.result as { isError?: boolean; content: { type: string; text?: string }[] };
  expect(result.isError, result.content[0].text).toBeFalsy();
  expect(JSON.parse(result.content[0].text!)).toMatchObject({ ranges: [{ complete: true }] });
  expect(result.content[2]).toMatchObject({ type: "image", mimeType: "image/jpeg", data: expect.any(String) });
});
