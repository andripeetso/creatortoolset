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
  videos: [
    {
      itemId: "alt",
      versionId: "v2",
      label: "Hook B",
      title: "Tiny rolls",
      libraryId: "lib",
      pieceId: "piece",
      caption: "Alternative",
      winner: 1,
    },
    {
      itemId: "item",
      versionId: "v1",
      label: "Hook A",
      title: "Tiny rolls",
      libraryId: "lib",
      pieceId: "piece",
      caption: "Hello",
      winner: 0,
    },
  ],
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

it("omits unavailable networks and submits separate times and trial settings from the calendar", async () => {
  const sent: unknown[] = [];
  vi.stubGlobal("fetch", async (_path: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)));
    return Response.json({ ids: ["one", "two"] });
  });
  const page = await show(true);
  try {
    const dialog = document.querySelector('[role="dialog"]')!;
    for (const name of unavailableDestinations) expect(dialog.textContent).not.toContain(name + " · Unavailable");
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
    expect(document.body.textContent).not.toContain("Unavailable for publishing");
    expect(document.body.textContent).not.toContain("Schedule");
  } finally {
    page.close();
  }
});

it("keeps the edited trial on the reviewed cut through account, time and video changes", async () => {
  const page = await show(true);
  try {
    const dialog = document.querySelector('[role="dialog"]')!;
    const button = (text: string) => [...dialog.querySelectorAll("button")].find((b) => b.textContent?.trim() === text)!;
    const account = dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(dialog.querySelector("video")?.getAttribute("src")).toBe("/api/library/media/v1/play");
    const caption = dialog.querySelector("textarea")!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(caption, "My trial");
    await act(async () => {
      caption.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button("Cancel").click());
    expect(button("Discard")).toBeTruthy();
    await act(async () => button("Keep editing").click());
    expect(dialog.querySelector("textarea")?.value).toBe("My trial");
    await act(async () => account.click());
    await act(async () => account.click());
    await act(async () => button("Now").click());
    const choose = async (index: number) => {
      await act(async () => button("Change video").click());
      const options = dialog.querySelectorAll<HTMLButtonElement>("[data-video-choice]");
      expect(options[index]?.querySelector("img")).toBeTruthy();
      await act(async () => options[index]!.click());
    };
    await choose(0);
    expect(dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked).toBe(false);
    await choose(1);
    expect(dialog.querySelector("video")?.getAttribute("src")).toBe("/api/library/media/v1/play");
    expect(dialog.querySelector("textarea")?.value).toBe("My trial");
    expect(dialog.querySelector<HTMLSelectElement>('select[aria-label="Reel type"]')?.value).toBe("manual");
  } finally {
    page.close();
  }
});

const planned = {
  ...home.videos[1]!,
  id: "job",
  at: +new Date("2090-01-03T08:00"),
  account: "instagram:ig",
  handle: "tiny",
  platform: "instagram",
  state: "scheduled",
  trial: "manual",
  revision: "first",
  caption: "Scheduled copy",
} as const;
async function queue(editable = true, posts: SocialHome["posts"] = [planned]) {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const refresh = vi.fn();
  await act(async () =>
    root.render(
      <MemoryRouter initialEntries={["/scheduler"]}>
        <Calendar home={{ ...home, posts }} account="instagram:ig" queue editable={editable} refresh={refresh} />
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
async function click(label: string) {
  const button = [...document.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === label || b.getAttribute("aria-label") === label,
  );
  expect(button, label).toBeDefined();
  await act(async () => button!.click());
}

it("shows trial status and live links without exposing posting actions to a viewer", async () => {
  const page = await queue(false, [
    planned,
    { ...planned, id: "live", state: "done", url: "/reel/roll" },
    { ...planned, id: "old", state: "cancelled" },
  ]);
  try {
    expect(document.querySelectorAll("article")).toHaveLength(2);
    expect(document.body.textContent).toContain("Manual trial");
    expect(document.querySelector("a[href='/reel/roll']")).toBeTruthy();
    await act(async () => document.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());
    expect(document.body.textContent).toContain("Scheduled copy");
    expect(document.body.textContent).not.toMatch(/New post|Plan series|Publish now|Cancel schedule/);
  } finally {
    page.close();
  }
});

it("publishes the reviewed trial now only after confirmation and replaces its schedule", async () => {
  const sent: unknown[] = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)));
    return Response.json({ accounts: [], publications: [] });
  });
  const page = await queue();
  try {
    await act(async () => document.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());
    await click("Publish now");
    expect(sent).toHaveLength(0);
    const confirm = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(
      (b) => b.textContent === "Publish now",
    );
    await act(async () => confirm!.click());
    expect(sent).toEqual([
      {
        accounts: ["instagram:ig"],
        versionId: "v1",
        destinations: {
          "instagram:ig": {
            trial: "manual",
            caption: "Scheduled copy",
            previous: null,
            pending: { action: "replace", revisions: ["first"] },
          },
        },
      },
    ]);
    expect(page.refresh).toHaveBeenCalledOnce();
  } finally {
    page.close();
  }
});

it("plans a series in the reviewed order using each video's own description", async () => {
  const sent: unknown[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    sent.push([url, JSON.parse(String(init.body))]);
    return Response.json({ results: [{ id: "one" }, { id: "two" }] });
  });
  const page = await queue(true, []);
  try {
    await click("Plan series");
    expect(document.getElementById("bulk-scope")?.textContent).toContain("2 available");
    await click("Add available");
    await click("Cancel");
    await click("Keep editing");
    await click("Undo bulk add");
    expect(document.getElementById("bulk-scope")?.textContent).toContain("2 available");
    await click("Add available");
    await click("Move up Hook A");
    const select = document.querySelector<HTMLSelectElement>('[role="dialog"] select[aria-label="Reel type"]')!;
    await act(async () => {
      select.value = "manual";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(sent).toHaveLength(0);
    await click("Schedule 2 posts");
    expect(sent).toEqual([
      [
        "/api/library/social/batch",
        {
          confirm: true,
          plans: [
            {
              itemId: "item",
              versionId: "v1",
              pieceId: "piece",
              handle: "tiny",
              account: "instagram:ig",
              trial: "manual",
              caption: "Hello",
              at: expect.any(Number),
            },
            {
              itemId: "alt",
              versionId: "v2",
              pieceId: "piece",
              handle: "tiny",
              account: "instagram:ig",
              trial: "manual",
              caption: "Alternative",
              at: expect.any(Number),
            },
          ],
        },
      ],
    ]);
    expect(page.refresh).toHaveBeenCalledOnce();
  } finally {
    page.close();
  }
});
