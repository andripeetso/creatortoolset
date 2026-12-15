import { thisMacBridge } from "./thisMac";

/** The design page owns the listener. Never replay a write after a dropped connection. */
export function serveSlideMotion(design: string, scope: string) {
  const controller = new AbortController();
  const { signal } = controller;
  const bridge = thisMacBridge();
  const view = crypto.randomUUID();
  const send = async (action: string, data: Record<string, unknown>) => {
    const response = await fetch(`/api/designs/${encodeURIComponent(design)}/motion/${action}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...data, view }), signal,
    });
    if (!response.ok) throw new Error("Designer connection unavailable");
    return response.json();
  };
  async function listen() {
    if (!bridge) return;
    while (!signal.aborted) {
      try {
        const { work } = await send("listen", {});
        if (signal.aborted || !work) continue;
        const action = "motion:" + JSON.stringify({ ...work.request, design });
        const data = await bridge.postMessage("native-designer:session:" + JSON.stringify({ scope, action })).catch(() => null);
        if (signal.aborted) return;
        await send("reply", { id: work.id, data: unpackMotion(data) });
      } catch {
        if (signal.aborted) return;
        await new Promise((done) => setTimeout(done, 3000));
      }
    }
  }
  void listen();
  return () => controller.abort();
}
function unpackMotion(value: unknown) {
  if (!value || typeof value !== "object") return { error: "The design window closed." };
  const reply = value as Record<string, unknown>;
  if (!reply.ok) return { error: reply.error || "Could not edit the open design." };
  return reply.result ?? reply;
}
