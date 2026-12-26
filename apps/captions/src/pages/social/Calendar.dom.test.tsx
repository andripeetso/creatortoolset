// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { unavailableDestinations, type SocialHome } from "@contracts/social";
import { Calendar } from "./Calendar";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => vi.unstubAllGlobals());

const home: SocialHome = {
  accounts: [
    { key: "instagram:ig", platform: "instagram", handle: "tiny", here: true, publishingPermission: "granted" },
    { key: "facebook:fb", platform: "facebook", handle: "rolls", here: true, publishingPermission: "granted" },
  ],
  videos: [{ itemId: "item", versionId: "v1", label: "Hook A", title: "Tiny rolls", libraryId: "lib", pieceId: "piece", caption: "Hello", winner: 0 }],
  posts: [],
  rules: [],
};
async function show(editable: boolean) {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const refresh = vi.fn();
  await act(async () =>
    root.render(
      <MemoryRouter initialEntries={["/finals/social/calendar?item=item&version=v1&account=instagram%3Aig&trial=manual"]}>
        <Calendar home={home} account="instagram:ig" editable={editable} refresh={refresh} />
      </MemoryRouter>,
    ),
  );
  return {
    refresh,
    close: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

it("keeps placeholders disabled and submits separate times and trial settings from the calendar", async () => {
  const sent: unknown[] = [];
  vi.stubGlobal("fetch", async (_path: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)));
    return Response.json({ ids: ["one", "two"] });
  });
  const page = await show(true);
  try {
    const dialog = document.querySelector('[role="dialog"]')!;
    for (const name of unavailableDestinations)
      expect(dialog.querySelector<HTMLButtonElement>('button[aria-label="' + name + ' · Unavailable"]')?.disabled).toBe(true);
    const checks = dialog.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
    expect(checks).toHaveLength(2);
    expect(checks[0]?.checked).toBe(true);
    await act(async () => checks[1]!.click());
    const times = dialog.querySelectorAll<HTMLInputElement>('input[type="datetime-local"]');
    expect(times).toHaveLength(2);
    const values = ["2090-01-01T12:30", "2090-01-01T16:45"];
    for (const [i, at] of values.entries()) {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(times[i], at);
      await act(async () => {
        times[i]!.dispatchEvent(new Event("input", { bubbles: true }));
      });
    }
    await act(async () => [...dialog.querySelectorAll("button")].find((b) => b.textContent === "Schedule 2 posts")!.click());
    expect(sent).toEqual([
      {
        plans: [
          { itemId: "item", versionId: "v1", account: "instagram:ig", trial: "manual", caption: "Hello", at: Date.parse(values[0]!) },
          { itemId: "item", versionId: "v1", account: "facebook:fb", caption: "Hello", at: Date.parse(values[1]!) },
        ],
      },
    ]);
    expect(page.refresh).toHaveBeenCalledOnce();
  } finally {
    page.close();
  }
});

it("never shows the composer to a read-only viewer, even from a trial link", async () => {
  const page = await show(false);
  try {
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.body.textContent).toContain("Unavailable for publishing");
    expect(document.body.textContent).not.toContain("Schedule");
  } finally {
    page.close();
  }
});
