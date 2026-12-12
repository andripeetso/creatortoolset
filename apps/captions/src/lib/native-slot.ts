import { type RefObject, useEffect } from "react";
import type { NativeViewport } from "@/lib/native-editor";

/**
 * The slot a page leaves for what the Mac app draws under it (the editor, the Designer): where it is in the window,
 * whether the pointer is the app's there, and what of the page floats over it. The page paints nothing in the slot and
 * says where it is at every change.
 */

const MODAL_ROUTE = /^\/(?:settings|community|projects|usage)(?:\/|$)/;
/** What takes the pointer and the keyboard for the page everywhere while it is open. Not a tooltip: it takes neither. */
const OVERLAYS = '[data-radix-popper-content-wrapper]:not(:has([role="tooltip"])), [role="dialog"], [role="alertdialog"], [role="menu"]';
/** What floats over the slot without being modal: the assistant, the toasts and what says so itself (the exports, the welcome). */
const FLOATING = '[data-assistant-dock], [data-sonner-toast]:not([data-visible="false"]), [data-over-editor]';
export const HIDDEN: NativeViewport = { visible: false, x: 0, y: 0, width: 0, height: 0, interactive: false, holes: [] };
// a popper's wrapper has no state of its own: its content, the first child, has
const isOpen = (el: Element) => (el.getAttribute("data-state") ?? el.firstElementChild?.getAttribute("data-state")) !== "closed";

/** Where the slot is in the window, whether the pointer is the editor's there, and what of the page floats over it. */
export function readViewport(slot: HTMLElement | null): NativeViewport {
  const s = slot?.getBoundingClientRect();
  if (!s?.width || !s.height) return HIDDEN;
  const holes = [...document.querySelectorAll(FLOATING)].flatMap((el) => {
    const { x, y, width, height } = el.getBoundingClientRect();
    return width > 0 && height > 0 && x < s.right && x + width > s.left && y < s.bottom && y + height > s.top ? [{ x, y, width, height }] : [];
  });
  // a modal route is read from the window: inside <Routes location> the router still says the page behind
  const interactive = !MODAL_ROUTE.test(window.location.pathname) && ![...document.querySelectorAll(OVERLAYS)].some(isOpen);
  return { visible: true, x: s.x, y: s.y, width: s.width, height: s.height, interactive, holes };
}

/** Keeps the Mac app in step with the slot while `on`: one read per frame, handed to `send`, and hidden when it ends. */
export function useSlotSync(slot: RefObject<HTMLElement | null>, on: boolean, send: (v: NativeViewport) => void): void {
  useEffect(() => {
    if (!on) return;
    let frame = 0;
    const sync = () => {
      frame ||= requestAnimationFrame(() => {
        frame = 0;
        send(readViewport(slot.current));
      });
    };
    const sized = new ResizeObserver(sync);
    if (slot.current) sized.observe(slot.current);
    const changed = new MutationObserver(sync);
    changed.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-state"] });
    // a toast or the assistant is still moving when it is added: read again where it lands
    const moved = ["resize", "transitionend", "animationend"] as const;
    for (const ev of moved) window.addEventListener(ev, sync);
    sync();
    return () => {
      cancelAnimationFrame(frame);
      sized.disconnect();
      changed.disconnect();
      for (const ev of moved) window.removeEventListener(ev, sync);
      send(HIDDEN);
    };
  }, [slot, on, send]);
}
