// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { expect, it, vi } from "vitest";
import type { ProvidersView } from "@contracts/providers";
import { undoLatest } from "@/lib/undo";
import { PlanLimitPill } from "./PlanLimitPill";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const note = "Your Antigravity plan's limit is reached; it resets in 3 days, 18 hours.";
const view = { workspace: null, own: null, limits: [], checks: { mac1: { ok: true, ms: 1, note, at: Date.now() } }, devices: [] } as unknown as ProvidersView;

vi.mock("@/lib/providers", async (orig) => ({ ...(await orig<typeof import("@/lib/providers")>()), useProviders: () => ({ data: view }) }));
vi.mock("@/components/settings/MyKeysSection", async (orig) => ({ ...(await orig<typeof import("@/components/settings/MyKeysSection")>()), useMyKeys: () => ({ data: [] }) }));

it("opens a menu, and Dismiss puts the line away till Undo", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  await act(async () =>
    createRoot(host).render(
      <MemoryRouter>
        <PlanLimitPill />
      </MemoryRouter>,
    ),
  );
  const pill = () => host.querySelector<HTMLButtonElement>("[data-plan-pill]");
  expect(pill()!.textContent).toContain("Antigravity limit reached");
  await act(async () => pill()!.click());
  expect(document.body.querySelector('a[href="/usage?view=limits"]')).not.toBeNull();
  const dismiss = Array.from(document.body.querySelectorAll("button")).find((b) => b.textContent === "Dismiss")!;
  await act(async () => dismiss.click());
  expect(pill()).toBeNull();
  await act(async () => void undoLatest());
  expect(pill()).not.toBeNull();
});
