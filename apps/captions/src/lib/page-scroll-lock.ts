/**
 * Settings is a non-modal dialog (the assistant's dock stays usable), so nothing kept a wheel from scrolling the page
 * behind it: over the backdrop, over the header, or when a pane reached its end (owner, 2026-11-22). While on, a wheel
 * that no box under the pointer can take is dropped. The page keeps its scrollbar, so nothing moves sideways.
 */
export function lockPageScroll(): () => void {
  const onWheel = (e: WheelEvent) => {
    if (strayWheel(e)) e.preventDefault();
  };
  window.addEventListener("wheel", onWheel, { passive: false, capture: true });
  return () => window.removeEventListener("wheel", onWheel, { capture: true });
}

/**
 * The chats stand over or beside the page, and a wheel over them (their header, the room under a short list, the model
 * menu at its end) scrolled the page (owner, 2026-11-30). Such a wheel that no box under the pointer can take is
 * dropped: over what carries `data-wheel-own` (the chats, the model menu), and in chat mode over anything outside the
 * page's <main> but the page itself (<html>/<body>: the window's scrollbar).
 */
export function keepChatWheelOffPage(win: Window = window) {
  const doc = win.document;
  win.addEventListener(
    "wheel",
    (e) => {
      const t = e.target instanceof Element ? e.target : null;
      if (!t) return;
      const off = t.closest("[data-wheel-own]") || (doc.documentElement.hasAttribute("data-chat-mode") && t !== doc.documentElement && t !== doc.body && !t.closest("main"));
      if (off && strayWheel(e)) e.preventDefault();
    },
    { passive: false, capture: true },
  );
}

// only a mostly vertical wheel: a sideways one is the Mac app's swipe back (Shell.swift), and ctrl is a pinch, the zoom
const strayWheel = (e: WheelEvent) => !e.ctrlKey && Math.abs(e.deltaY) > Math.abs(e.deltaX) && !takesWheel(e.target, e.deltaY);

/** A box from `target` up, short of the page itself, that can still scroll the way the wheel turns. */
export function takesWheel(target: EventTarget | null, dy: number): boolean {
  for (let el = target instanceof Element ? target : null; el && el !== document.body && el !== document.documentElement; el = el.parentElement) {
    if (/auto|scroll|overlay/.test(getComputedStyle(el).overflowY) && (dy > 0 ? el.scrollTop + el.clientHeight < el.scrollHeight - 1 : el.scrollTop > 0)) return true;
  }
  return false;
}
