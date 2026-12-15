import { afterEach, expect, it, vi } from "vitest";
import { serveSlideMotion } from "./slide-motion";

const bridge = vi.hoisted(() => ({ postMessage: vi.fn() }));
vi.mock("./thisMac", () => ({ thisMacBridge: () => bridge }));
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

it("routes an edit to this opening and sends one scoped reply without replaying it", async () => {
  const edit = { uid: 7, revision: 9, edits: [{ op: "set", node: 5, values: { duration: 2300 } }] };
  bridge.postMessage.mockResolvedValue({ ok: true, result: { revision: 10 } });
  const requests: { url: string; data: Record<string, unknown> }[] = [];
  let answer!: () => void;
  const answered = new Promise<void>((resolve) => { answer = resolve; });
  const fetcher = vi.fn(async (url: string, init: RequestInit) => {
    const data = JSON.parse(String(init.body));
    requests.push({ url, data });
    if (requests.length === 1) return Response.json({ work: { id: "one", request: edit } });
    if (requests.length === 2) answer();
    return Response.json({ ok: true });
  });
  vi.stubGlobal("fetch", fetcher);
  const stop = serveSlideMotion("slide", "opening");
  try {
    await answered;
    const envelope = JSON.parse(bridge.postMessage.mock.calls[0]![0].slice("native-designer:session:".length));
    expect(envelope.scope).toBe("opening");
    expect(JSON.parse(envelope.action.slice("motion:".length))).toEqual({ ...edit, design: "slide" });
    expect(requests[1]).toEqual({ url: "/api/designs/slide/motion/reply", data: {
      id: "one", view: requests[0]!.data.view, data: { revision: 10 },
    } });
    expect(bridge.postMessage).toHaveBeenCalledTimes(1);
  } finally { stop(); }
});
