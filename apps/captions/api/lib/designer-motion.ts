import { randomUUID } from "node:crypto";

// Grant one request per connected view. Every response belongs to one owner,
// design and opening of the document, including across network reconnects.
type Data = Record<string, unknown>;
type Work = { id: string; request: Data };
type Window = { view: string; give?: (work?: Work) => void; busy?: boolean; expiry?: ReturnType<typeof setTimeout> };
type Reply = { owner: string; design: string; view: string; finish: (reply: Data) => void };
const windows = new Map<string, Map<string, Window>>();
const replies = new Map<string, Reply>();
const key = (owner: string, design: string) => JSON.stringify([owner, design]);

export function listenForMotion(owner: string, design: string, view: string, signal: AbortSignal): Promise<{ work?: Work }> {
  if (signal.aborted) return Promise.resolve({});
  const k = key(owner, design);
  const views = windows.get(k) ?? new Map<string, Window>();
  windows.set(k, views);
  const window: Window = views.get(view) ?? { view };
  window.give?.();
  clearTimeout(window.expiry);
  views.set(view, window);
  return new Promise((resolve) => {
    const abort = () => give();
    const timer = setTimeout(abort, 22000);
    function give(work?: Work) {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      window.give = undefined;
      // A busy opening still counts when choosing among multiple views.
      if (!window.busy) expire(k, window, signal.aborted);
      resolve(work ? { work } : {});
    }
    window.give = give;
    signal.addEventListener("abort", abort, { once: true });
  });
}

// Leave an opening registered between a reply or poll timeout and its next listen.
function expire(k: string, window: Window, closed = false) {
  clearTimeout(window.expiry);
  const remove = () => {
    const views = windows.get(k);
    if (views?.get(window.view) !== window || window.busy || window.give) return;
    views.delete(window.view);
    if (!views.size) windows.delete(k);
  };
  if (closed) remove();
  else window.expiry = setTimeout(remove, 1000);
}

export function motionReply(owner: string, design: string, view: string, id: string, data: Data) {
  const job = replies.get(id);
  if (!job || job.owner !== owner || job.design !== design || job.view !== view) return false;
  job.finish(data);
  return true;
}

export async function motionRequest(owner: string, design: string, request: Data): Promise<Data> {
  const k = key(owner, design);
  // Give the page time to renew its listener after delivering a reply.
  for (let attempt = 0; attempt < 12; attempt++) {
    const views = windows.get(k);
    if (views) {
      if (!request.view && views.size > 1) return { error: "Choose the open view to use.", views: [...views.keys()] };
      const win = request.view ? views.get(String(request.view)) : views.values().next().value;
      if (win?.give && !win.busy) {
        const give = win.give;
        win.busy = true;
        const id = randomUUID(); const view = win.view;
        return new Promise((resolve) => {
          const timer = setTimeout(() => finish({ error: "The window did not answer. Inspect the current revision before retrying a change." }), request.export ? 600000 : 90000);
          const finish = (reply: Data) => {
            clearTimeout(timer);
            replies.delete(id);
            win.busy = false;
            if (!win.give) expire(k, win);
            resolve({ ...reply, view });
          };
          replies.set(id, { owner, design, view: win.view, finish });
          give({ id, request });
        });
      }
    }
    await new Promise((done) => setTimeout(done, 80));
  }
  return { error: "No matching Designer window answered. For a saved design use design_get, ct-designer and design_file." };
}
