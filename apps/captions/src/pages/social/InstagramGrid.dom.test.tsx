// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { CalendarPost } from "@contracts/social";
import { InstagramGrid } from "./InstagramGrid";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});
const trial: CalendarPost = {
  id: "scheduled",
  account: "ig",
  platform: "instagram",
  state: "scheduled",
  at: Date.now() + 3600000,
  trial: "manual",
  handle: "tiny",
  title: "Rolls",
  label: "Test cut.mp4",
  caption: "Roll",
  itemId: "i",
  versionId: "v",
};
it.each([true, false])("prefers shared feed posts when available and otherwise shows trials (shared=%s)", async (shared) => {
  const at = Date.now();
  vi.stubGlobal("fetch", async () =>
    Response.json([
      { id: "posted", url: "https://example.invalid/posted", at, title: "From Instagram", shared },
      { id: "private", url: "https://example.invalid/private", at, title: "Unshared", shared: false },
    ]),
  );
  const open = vi.fn();
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () =>
    root.render(
      <InstagramGrid
        posts={[trial]}
        accounts={[{ key: "ig", platform: "instagram", here: true, handle: "tiny" }]}
        actions={null}
        loading={false}
        onSelect={open}
      />,
    ),
  );
  expect(document.querySelector('a[title^="Unshared"]')).toBeNull();
  expect(!!document.querySelector('a[title^="From Instagram"]')).toBe(shared);
  if (shared) {
    expect(document.querySelector('button[aria-label^="Test cut"]')).toBeNull();
    await act(async () => document.querySelector<HTMLButtonElement>('button[aria-pressed="false"]')!.click());
  }
  await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label^="Test cut"]')!.click());
  expect(open).toHaveBeenCalledWith(trial);
});
