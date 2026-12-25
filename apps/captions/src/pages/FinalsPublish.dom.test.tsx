// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { PublishView } from "@contracts/publish";
import { PublishRow } from "./FinalsPublish";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => vi.unstubAllGlobals());

it("publishes the version as a trial reel on the workspace's one account, and shows it running", async () => {
  const view: PublishView = {
    accounts: [
      { key: "instagram:ig1", platform: "instagram", handle: "tinyacrobatics", here: true },
      { key: "instagram:ig2", platform: "instagram", handle: "other", here: false },
      { key: "facebook:p1", platform: "facebook", handle: "tinyacrobatics", here: false, publishingPermission: "missing" },
    ],
    publications: [],
  };
  const sent: unknown[] = [];
  vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      sent.push(JSON.parse(String(init.body)));
      view.publications = [{ id: "p", itemId: "i1", account: "instagram:ig1", platform: "instagram", handle: "tinyacrobatics", trial: "manual", state: "running", at: 1 }];
    }
    return Response.json(view);
  });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(<PublishRow libraryId="lib" pieceId="pce" itemId="i1" text="Roll slowly" disabled={false} />));
  const press = (name: string) => act(async () => [...document.querySelectorAll("button")].filter((b) => b.textContent?.trim() === name).at(-1)!.click());
  await press("Publish");
  const audience = document.querySelector("select")!;
  const page = [...document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].at(-1)!;
  await act(async () => page.click());
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("Sign in again");
  expect([...document.querySelectorAll("button")].filter((b) => b.textContent === "Publish").at(-1)?.disabled).toBe(true);
  await act(async () => page.click());
  await act(async () => {
    audience.value = "manual";
    audience.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(page.disabled).toBe(true);
  await press("Publish");
  expect(sent).toEqual([{ accounts: ["instagram:ig1"], caption: "Roll slowly", trial: "manual" }]);
  expect(host.textContent).toContain("Publishing · Trial reel");
  act(() => root.unmount());
});
