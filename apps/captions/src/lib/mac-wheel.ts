// The Mac app glides a wheel mouse's steps (WheelGlide.swift). Over a canvas, timeline or viewer that pans and zooms by
// the wheel itself, a glide turns one step into many small ones, so those places carry `data-wheel="snap"` and this
// tells the app which kind of place the pointer is over ("snap" or "glide"), only when it changes. Outside the app
// (no "wheel" message handler) it adds nothing.
type Handler = { postMessage: (v: string) => void };

export function watchWheelPlaces(win: Window = window) {
  const app = (win as unknown as { webkit?: { messageHandlers?: { wheel?: Handler } } }).webkit?.messageHandlers?.wheel;
  if (!app) return;
  let last = "";
  let at: { x: number; y: number } | null = null;
  const tell = (el: Element | null) => {
    const now = el?.closest?.('[data-wheel="snap"]') ? "snap" : "glide";
    if (now !== last) app.postMessage((last = now));
  };
  const check = (e: Event) => tell(e.target as Element | null);
  win.addEventListener("pointerover", check, { passive: true, capture: true });
  win.addEventListener("pointermove", (e) => (at = { x: (e as PointerEvent).clientX, y: (e as PointerEvent).clientY }), {
    passive: true,
    capture: true,
  });
  // a wheel step corrects it too
  win.addEventListener("wheel", check, { passive: true, capture: true });
  // the page can change under a pointer that has not moved (a new route, a canvas or dialog appearing), and the first
  // wheel step would still go the old way: recheck in a frame only when leaving a snap surface or a snap node changed,
  // so scrolling a large gallery never triggers synchronous elementFromPoint layouts on every tile mount.
  let frame = 0;
  let snapOnPage = !!win.document.querySelector('[data-wheel="snap"]');
  const schedule = () => {
    if (!at || frame) return;
    frame = win.requestAnimationFrame(() => {
      frame = 0;
      if (!at) return;
      tell(win.document.elementFromPoint(at.x, at.y));
      if (last !== "snap" && !win.document.querySelector('[data-wheel="snap"]')) snapOnPage = false;
    });
  };
  const hasSnap = (node: Node): boolean => {
    if (node.nodeType !== 1) return false;
    const el = node as Element;
    return el.getAttribute("data-wheel") === "snap" || (el.childElementCount > 0 && !!el.querySelector('[data-wheel="snap"]'));
  };
  new MutationObserver((records) => {
    if (!at || frame) return;
    if (last === "snap") return schedule();
    for (const r of records) {
      if (r.type === "attributes") {
        snapOnPage = true;
        return schedule();
      }
      if (snapOnPage && r.removedNodes.length > 0) return schedule();
      for (const n of r.addedNodes) {
        if (hasSnap(n)) {
          snapOnPage = true;
          return schedule();
        }
      }
    }
  }).observe(win.document.documentElement, {
    childList: true,
    subtree: true,
    attributeFilter: ["data-wheel"],
  });
}
