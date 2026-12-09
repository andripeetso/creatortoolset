// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import type { ProvidersView } from "@contracts/providers";
import { undoLatest } from "@/lib/undo";
import { PlanLimitPill } from "./PlanLimitPill";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const note = "Your Antigravity plan's limit is reached; it resets in 3 days, 18 hours.";
const shown = vi.hoisted(() => ({ view: null as unknown }));
const viewOf = (more: object) => ({ workspace: null, own: null, limits: [], checks: {}, devices: [], ...more }) as unknown as ProvidersView;

vi.mock("@/lib/providers", async (orig) => ({ ...(await orig<typeof import("@/lib/providers")>()), useProviders: () => ({ data: shown.view }) }));
vi.mock("@/components/settings/MyKeysSection", async (orig) => ({ ...(await orig<typeof import("@/components/settings/MyKeysSection")>()), useMyKeys: () => ({ data: [] }) }));

let root: Root | undefined;
let host: HTMLElement;
const pill = () => host.querySelector<HTMLButtonElement>("[data-plan-pill]");
const press = (name: string) => act(async () => Array.from(document.body.querySelectorAll("button")).find((b) => b.textContent === name)!.click());
const mount = async (view: ProvidersView) => {
  shown.view = view;
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () =>
    root!.render(
      <MemoryRouter>
        <PlanLimitPill />
      </MemoryRouter>,
    ),
  );
};
afterEach(() => {
  act(() => root?.unmount());
  host.remove();
  localStorage.clear();
});

it("opens a menu, and Dismiss puts the line away till Undo", async () => {
  await mount(viewOf({ checks: { mac1: { ok: true, ms: 1, note, at: Date.now() } } }));
  expect(pill()!.textContent).toContain("Antigravity limit reached");
  await act(async () => pill()!.click());
  expect(document.body.querySelector('a[href="/usage?view=limits"]')).not.toBeNull();
  await press("Dismiss");
  expect(pill()).toBeNull();
  await act(async () => void undoLatest());
  expect(pill()).not.toBeNull();
});

it("puts away a line that is still shown past its reset time", async () => {
  const week = { id: "seven_day", label: "Weekly", kind: "weekly", usedPercent: 100, resetsAt: Date.now() - 60_000 };
  await mount(viewOf({ limits: [{ driver: "claude", label: "default", state: "ok", windows: [week], at: Date.now() - 3600_000, device: "mac-a", online: false, instances: [] }] }));
  expect(pill()!.textContent).toContain("used up");
  await act(async () => pill()!.click());
  await press("Dismiss");
  expect(pill()).toBeNull();
});
