// @vitest-environment happy-dom
import { act, useRef } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAuth } from "@/lib/auth";
import type { NativeViewport } from "@/lib/native-editor";
import { useSlotSync } from "@/lib/native-slot";
import { CornerNav } from "./CornerNav";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const rect = (x: number, y: number, width: number, height: number): DOMRect =>
  ({ x, y, width, height, left: x, top: y, right: x + width, bottom: y + height, toJSON: () => ({}) }) as DOMRect;
const frame = () => act(async () => void (await new Promise((r) => setTimeout(r, 20))));

let host: HTMLElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  useAuth.setState({ me: { username: "ada", role: "user", cloud: false, off: [] } });
  delete document.documentElement.dataset.macUpdate;
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  delete document.documentElement.dataset.macUpdate;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("sends updated native-editor holes through useSlotSync as Update appears and resizes", async () => {
  const sent: NativeViewport[] = [];
  function Harness() {
    const slot = useRef<HTMLDivElement>(null);
    useSlotSync(slot, true, (v) => sent.push(v));
    return (
      <MemoryRouter initialEntries={["/design/d1"]}>
        <div ref={slot} data-slot />
        <CornerNav />
      </MemoryRouter>
    );
  }
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.hasAttribute("data-slot")) return rect(0, 48, 1200, 700);
    if (this.matches('nav[aria-label="Updates"]')) {
      const label = this.textContent?.trim() ?? "";
      if (!label) return rect(8, 740, 0, 0);
      return label.includes("when done") ? rect(8, 712, 165, 28) : rect(8, 712, 130, 28);
    }
    return rect(0, 0, 0, 0);
  });

  act(() => root.render(<Harness />));
  await frame();

  const nav = host.querySelector<HTMLElement>('nav[aria-label="Updates"]')!;
  expect(nav.hasAttribute("data-over-editor")).toBe(true);
  expect(nav.className).toContain("z-[46]");
  expect(sent.at(-1)?.holes).toEqual([]);

  act(() => {
    document.documentElement.dataset.macUpdate = JSON.stringify({ version: "1.0.0", critical: false, since: Date.now(), waiting: false });
    window.dispatchEvent(new Event("mac-update"));
  });
  await frame();
  expect(sent.at(-1)?.holes).toEqual([{ x: 8, y: 712, width: 130, height: 28 }]);

  // label change triggers MutationObserver so useSlotSync re-measures and sends the wider hole
  act(() => {
    document.documentElement.dataset.macUpdate = JSON.stringify({ version: "1.0.0", critical: false, since: Date.now(), waiting: true });
    window.dispatchEvent(new Event("mac-update"));
  });
  await frame();
  expect(sent.at(-1)?.holes).toEqual([{ x: 8, y: 712, width: 165, height: 28 }]);
});
