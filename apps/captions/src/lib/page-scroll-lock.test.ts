// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { keepChatWheelOffPage, takesWheel } from "./page-scroll-lock";

function pane(scrollTop: number) {
  const el = document.createElement("div");
  el.style.overflowY = "scroll";
  Object.defineProperties(el, { clientHeight: { value: 100 }, scrollHeight: { value: 300 } });
  el.scrollTop = scrollTop;
  const row = el.appendChild(document.createElement("p"));
  document.body.appendChild(el);
  return row;
}

describe("takesWheel", () => {
  it("lets a pane scroll while it has room that way", () => {
    expect(takesWheel(pane(0), 40)).toBe(true);
    expect(takesWheel(pane(100), -40)).toBe(true);
  });

  it("drops the wheel at a pane's end, on the page and on the backdrop", () => {
    expect(takesWheel(pane(200), 40)).toBe(false);
    expect(takesWheel(pane(0), -40)).toBe(false);
    expect(takesWheel(document.body, 40)).toBe(false);
    expect(takesWheel(document.body.appendChild(document.createElement("div")), 40)).toBe(false);
  });
});

describe("keepChatWheelOffPage", () => {
  it("drops a wheel over the chats in chat mode, never one over the page", () => {
    keepChatWheelOffPage();
    const chats = document.body.appendChild(document.createElement("aside"));
    const page = document.body.appendChild(document.createElement("main")).appendChild(document.createElement("div"));
    const spin = (el: Element) => {
      const e = new WheelEvent("wheel", { deltaY: 40, bubbles: true, cancelable: true });
      el.dispatchEvent(e);
      return e.defaultPrevented;
    };
    expect(spin(chats)).toBe(false);
    document.documentElement.setAttribute("data-chat-mode", "");
    expect(spin(chats)).toBe(true);
    expect(spin(page)).toBe(false);
    expect(spin(document.body)).toBe(false);
    document.documentElement.removeAttribute("data-chat-mode");
    // the floating chat and its menus, chat mode or not
    chats.setAttribute("data-wheel-own", "");
    expect(spin(chats)).toBe(true);
  });
});
