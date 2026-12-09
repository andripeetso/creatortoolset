// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
const asked = vi.hoisted(() => ({ leave: true }));
vi.mock("@/lib/persistence-guard", () => ({ confirmDiscardUnsavedProject: async () => asked.leave }));
import { HistoryArrows } from "./HomeLink";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  document.documentElement.classList.remove("mac-app");
  asked.leave = true;
});

function At() {
  return <output>{useLocation().pathname}</output>;
}
async function openOn(path: string) {
  document.documentElement.classList.add("mac-app");
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(<MemoryRouter initialEntries={[path]}><HistoryArrows /><At /></MemoryRouter>));
  const back = () => act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="Back"]')!.click());
  return { back, at: () => document.querySelector("output")!.textContent };
}

it("Back on a page the window opened on goes up: to its tool's page, then Home, where it has nowhere to go", async () => {
  const { back, at } = await openOn("/record/r1");
  await back();
  expect(at()).toBe("/record");
  await back();
  expect(at()).toBe("/");
  expect(document.querySelector<HTMLButtonElement>('button[aria-label="Back"]')!.disabled).toBe(true);
});

it("Back out of Caption Studio asks first while its work is unsaved, and stays on a no", async () => {
  asked.leave = false;
  const { back, at } = await openOn("/captions");
  await back();
  expect(at()).toBe("/captions");
  asked.leave = true;
  await back();
  expect(at()).toBe("/");
});
