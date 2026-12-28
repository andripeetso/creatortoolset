// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { SocialHome } from "@contracts/social";
import { Replies } from "./Replies";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});
const click = (label: string) =>
  act(async () => [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === label)!.click());
const home: SocialHome = {
  accounts: [{ key: "ig", platform: "instagram", handle: "tiny", here: true }],
  posts: [],
  videos: [],
  rules: [],
};

it("tests whole words without sending, requires a selected post and saves paused before activation", async () => {
  const writes: unknown[] = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    if (init.body) writes.push(JSON.parse(String(init.body)));
    return Response.json(init.body ? { id: "one" } : [{ id: "recent", title: "An opening" }]);
  });
  root = createRoot(document.body.appendChild(document.createElement("div")));
  const show = async (data: SocialHome) =>
    act(async () => root.render(<Replies account="ig" home={data} editable refresh={() => {}} />));
  await show(home);
  await click("Try this example");
  expect(document.body.textContent!.indexOf("Test your reply")).toBeLessThan(document.body.textContent!.indexOf("Save paused"));
  const sample = document.querySelector<HTMLInputElement>("aside input")!;
  const type = (text: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(sample, text);
      sample.dispatchEvent(new Event("input", { bubbles: true }));
    });
  await type("guidelines");
  expect(document.querySelector("aside")?.textContent).toContain("No match");
  await type("GUIDE please!");
  expect(document.querySelector("aside")?.textContent).toContain("Here’s the guide");
  await click("One post");
  await click("Save paused");
  expect(writes).toEqual([]);
  await click("An opening");
  await click("Save paused");
  expect(writes).toEqual([
    { rule: { account: "ig", keywords: "guide", post: "recent", message: expect.any(String), enabled: false } },
  ]);
  await show({
    ...home,
    rules: [
      {
        account: "ig",
        id: "one",
        revision: "one",
        post: "recent",
        keywords: "guide",
        message: "Hi",
        since: null,
        sent: 0,
        failed: 0,
        checked: null,
        lastSent: null,
        error: null,
        lastError: null,
      },
    ],
  });
  expect(writes).toHaveLength(1);
  await click("Turn on replies");
  expect(writes[1]).toEqual({
    id: "one",
    revision: "one",
    rule: { account: "ig", keywords: "guide", post: "recent", message: "Hi", enabled: true },
  });
});
