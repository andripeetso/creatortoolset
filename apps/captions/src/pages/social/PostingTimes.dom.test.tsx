// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { PostingDrafts, PostingEditor } from "./PostingTimes";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("keeps unsaved weekly changes within the current workspace and profile only", async () => {
  const el = document.createElement("div");
  const root = createRoot(el);
  const show = (account: string, workspace = "one") =>
    act(async () =>
      root.render(
        <PostingDrafts key={workspace}>
          {account && (
            <PostingEditor
              key={account}
              account={account}
              home={{ posts: [], videos: [], accounts: [], rules: [] }}
              editable
              refresh={vi.fn()}
              clear={vi.fn()}
            />
          )}
        </PostingDrafts>,
      ),
    );
  const press = (name: string) =>
    act(async () => [...el.querySelectorAll("button")].find((b) => b.textContent?.trim() === name)!.click());
  try {
    await show("ig");
    await press("Add time");
    await show("");
    await show("fb");
    expect(el.textContent).not.toContain("Unsaved");
    await show("ig");
    expect(el.textContent).toContain("5 times each week");
    await press("Discard");
    await show("");
    await show("ig");
    expect(el.textContent).not.toContain("Unsaved");
    await press("Add time");
    await show("ig", "two");
    expect(el.textContent).not.toContain("Unsaved");
  } finally {
    act(() => root.unmount());
  }
});
