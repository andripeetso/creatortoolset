// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { destinationName } from "@contracts/social";
import type { BatchPlan, CalendarPost, SocialHome } from "@contracts/social";
import SocialPage from "./SocialPage";
import { when } from "./shared";

vi.mock("@/components/AppBar", () => ({ AppBar: () => null }));
vi.mock("@/lib/auth", () => ({ canChange: () => true, useMe: () => ({}) }));
vi.mock("@/lib/workspace", () => ({ useWorkspace: () => "workspace" }));
vi.mock("@/lib/workshop", () => ({}));
vi.mock("@/lib/library", () => ({}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const video = {
  itemId: "first",
  versionId: "v1",
  pieceId: "piece",
  libraryId: "lib",
  title: "Tiny rolls",
  label: "A",
  caption: "First",
  winner: 0,
};
const post: CalendarPost = {
  ...video,
  account: "ig2",
  handle: "second",
  platform: "instagram",
  trial: "manual",
  state: "scheduled",
  at: +new Date("2090-01-01T10:00"),
  id: "post",
  revision: "one",
};
const home: SocialHome = {
  accounts: [
    { key: "ig", handle: "tiny", platform: "instagram", here: true },
    { key: "ig2", handle: "second", platform: "instagram", here: true },
    { key: "fb", handle: "page", platform: "facebook", here: true },
  ],
  videos: [video, { ...video, label: "B", itemId: "second", versionId: "v2", caption: "Second" }],
  posts: [],
  rules: [],
};
async function show(handler: (url: string, body?: string) => unknown, path = "/scheduler/queue") {
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => Response.json(await handler(url, init?.body as string | undefined)));
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () =>
    root.render(
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/scheduler/:tab?" element={<SocialPage />} />
        </Routes>
      </MemoryRouter>,
    ),
  );
}
const button = (label: string) =>
  [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === label || b.getAttribute("aria-label") === label)!;
const click = (element: HTMLElement) => act(async () => element.click());
const press = (name: string) => click(button(name));
const expand = () => click(document.querySelector<HTMLButtonElement>("article button[aria-expanded]")!);
const select = (index: number, value: string) =>
  act(async () => {
    if (index === 0) {
      const profile = home.accounts.find((a) => a.key === value)!;
      document.querySelector<HTMLButtonElement>('[role="dialog"] button[aria-label="' + destinationName(profile) + '"]')!.click();
      return;
    }
    const el = document.querySelector<HTMLSelectElement>('[role="dialog"] select[aria-label="Reel type"]')!;
    el.value = value;
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
const input = (el: HTMLInputElement | HTMLTextAreaElement, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
const refresh = () =>
  act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
  });

it("keeps the requested action exclusive while the actual video list loads", async () => {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  await show(async (url) => {
    if (url.endsWith("tab=composer")) await wait;
    return { ...home, posts: [post] };
  });
  await expand();
  await press("Publish now");
  for (const label of ["Edit", "Plan series", "Cancel schedule", "New post"]) expect(button(label).disabled).toBe(true);
  await press("Edit");
  await act(async () => release());
  expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Publish a Reel");
});

it("uses the clicked trial's account and piece even when a different account comes first", async () => {
  const requests: string[] = [];
  await show((url) => {
    requests.push(url);
    if (url.includes("/trials?")) return [];
    return { ...home, posts: [post] };
  });
  await expand();
  await click(document.querySelector<HTMLAnchorElement>('article a[href*="trials"]')!);
  expect(button("Instagram · @second")).toBeTruthy();
  expect(document.querySelector<HTMLButtonElement>('button[aria-label="Piece to test"]')?.value).toBe("piece");
  expect(requests.at(-1)).toContain("/trials?account=ig2&piece=piece");
});

it("does not substitute another account for a disconnected trial", async () => {
  const requests: string[] = [];
  await show((url) => {
    requests.push(url);
    return { ...home, accounts: home.accounts.slice(0, 1), posts: [post] };
  });
  await expand();
  await click(document.querySelector<HTMLAnchorElement>('article a[href*="trials"]')!);
  expect(document.body.textContent).toContain("no longer connected");
  expect(requests.some((url) => url.includes("/trials?"))).toBe(false);
});

it("keeps audiences separate across accounts and never sends a trial to Facebook", async () => {
  const plans: BatchPlan[] = [];
  await show((url, body) => {
    if (!url.endsWith("/batch")) return home;
    plans.push(...JSON.parse(body!).plans);
    return { results: [{ id: "a" }, { id: "b" }] };
  });
  await press("Plan series");
  await press("Add available");
  await select(1, "manual");
  await select(0, "ig2");
  await select(1, "auto");
  await select(0, "fb");
  expect(document.querySelectorAll('[role="dialog"] select')).toHaveLength(0);
  await select(0, "ig");
  await press("Schedule 2 posts");
  expect(plans.map((p) => [p.account, p.trial])).toEqual([
    ["ig", "manual"],
    ["ig", "manual"],
  ]);
  await press("Plan series");
  await press("Add available");
  await select(1, "manual");
  await select(0, "fb");
  await press("Schedule 2 posts");
  expect(plans.slice(2).map((p) => [p.account, p.trial])).toEqual([
    ["fb", undefined],
    ["fb", undefined],
  ]);
});

it("previews a weekly schedule and saves only on request for the selected account", async () => {
  const writes: unknown[] = [];
  await show((url, body) => {
    if (url.endsWith("/times")) {
      writes.push(JSON.parse(body!));
      return { revision: "saved" };
    }
    return home;
  });
  await click(document.querySelector<HTMLAnchorElement>('a[href*="/scheduler/times"]')!);
  await chooseProfile("tiny");
  await press("Every day");
  await press("Add time");
  expect(document.body.textContent).toContain("Skips times");
  expect(writes).toHaveLength(0);
  await press("Save posting times");
  expect(writes).toEqual([
    {
      account: "ig",
      revision: "",
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      slots: [1, 2, 3, 4, 5, 6, 0].map((weekday) => ({ weekday, time: "09:00" })),
    },
  ]);
});

it("expires openings and refreshes occupied times without losing edits", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const at = +new Date("2090-01-02T09:00");
  vi.setSystemTime(at - 1000);
  let posts: CalendarPost[] = [];
  await show(() => ({ ...home, posts }));
  await click(document.querySelector<HTMLAnchorElement>('a[href*="/scheduler/times"]')!);
  await chooseProfile("tiny");
  await press("Add time");
  const date = () => document.querySelector("aside span")?.textContent;
  const today = date();
  expect(today).toBeTruthy();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1000);
  });
  const tomorrow = date();
  expect(tomorrow).not.toBe(today);
  posts = [{ ...post, account: "ig", at: at + 86400000 }];
  await refresh();
  expect(date()).not.toBe(tomorrow);
  expect(button("Save posting times").disabled).toBe(false);
});

it("uses the saved week and keeps generated copy separate until accepted", async () => {
  const plans: BatchPlan[] = [];
  const times = { account: "ig", timezone: "UTC", revision: "one", slots: [{ weekday: 2, time: "19:00" }] };
  await show((url, body) => {
    if (url.endsWith("/draft")) return { caption: "A different opening" };
    if (url.endsWith("/batch")) {
      plans.push(...JSON.parse(body!).plans);
      return { results: [{ id: "one" }, { id: "two" }] };
    }
    return { ...home, schedules: [times] };
  });
  await press("Plan series");
  await press("Add available");
  await press("Draft with AI");
  await press("Generate");
  expect(document.querySelector("textarea")?.value).toBe("First");
  await input(document.querySelector<HTMLInputElement>('input[aria-label="Writing direction"]')!, "Change the tone");
  expect(button("Use draft")).toBeUndefined();
  await press("Generate");
  await press("Use draft");
  await select(0, "fb");
  expect(document.querySelector("textarea")?.value).toBe("First");
  await select(0, "ig");
  await press("Schedule 2 posts");
  expect(plans.map((p) => p.caption)).toEqual(["A different opening", "Second"]);
  expect(new Date(plans[0]!.at).getUTCDay()).toBe(2);
  expect(new Date(plans[0]!.at).getUTCHours()).toBe(19);
  expect(plans[1]!.at - plans[0]!.at).toBe(7 * 86400000);
});

it("holds reviewed times through a clock change and moves them only on request", async () => {
  const first = +new Date("2090-02-01T09:00");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(first - 1000);
  await show(() => home);
  await press("Plan series");
  await press("Add available");
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(dialog.textContent).toContain(when(first));
  vi.setSystemTime(first);
  await refresh();
  expect(dialog.textContent).toContain(when(first));
  expect(dialog.textContent).toContain("This time has passed");
  expect(button("Schedule 2 posts").disabled).toBe(true);
  await press("Recalculate times");
  expect(dialog.textContent).not.toContain(when(first));
  expect(button("Schedule 2 posts").disabled).toBe(false);
});

it("refreshes all conflicts without losing order, edits or the approved times", async () => {
  let posts: CalendarPost[] = [];
  let submitted: BatchPlan[] = [];
  await show((url, body) => {
    if (!url.endsWith("/batch")) return { ...home, posts };
    const plans: BatchPlan[] = JSON.parse(body!).plans;
    if (!submitted.length) {
      submitted = plans;
      posts = plans.map((plan, i) => ({ ...post, account: "ig", versionId: "other" + i, id: "job" + i, at: plan.at }));
      return { results: [{ error: "Conflict A" }, { error: "Conflict B" }] };
    }
    expect(plans[0]!.at).toBeGreaterThan(submitted[1]!.at);
    submitted = plans;
    return { results: [{ id: "one" }, { id: "two" }] };
  });
  await press("Plan series");
  await press("Add available");
  await press("Move up B");
  await input(document.querySelector<HTMLTextAreaElement>("textarea")!, "Edited");
  await press("Schedule 2 posts");
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(dialog.textContent).toContain("Conflict A");
  expect(dialog.textContent).toContain("Conflict B");
  expect(dialog.textContent).toContain(when(submitted[0]!.at));
  expect(button("Schedule 2 posts").disabled).toBe(true);
  await press("Recalculate times");
  await press("Schedule 2 posts");
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(submitted.map((p) => p.caption)).toEqual(["Edited", "First"]);
});

it("surfaces partial publication and searches older posts without polling history", async () => {
  const calls: string[] = [];
  await show((url) => {
    calls.push(url);
    if (url.endsWith("tab=calendar")) return { ...home, posts: [{ ...post, state: "done", id: "old", label: "Older video" }] };
    return { ...home, moreHistory: true, posts: [{ ...post, state: "done", error: "Missing caption" }] };
  });
  expect(button("Needs attention 1")).toBeTruthy();
  expect(document.body.textContent).toContain("Missing caption");
  expect(document.querySelectorAll("article")).toHaveLength(1);
  expect(calls).toEqual(["/api/library/social?tab=queue"]);
  await input(document.querySelector<HTMLInputElement>('input[type="search"]')!, "Older video");
  expect(document.body.textContent).toContain("Older video");
  await refresh();
  expect(calls.filter((url) => url.endsWith("tab=calendar"))).toHaveLength(1);
  expect(calls.at(-1)).toContain("tab=queue");
});

it("previews the first caption line as a Short title and schedules the full text without trial options", async () => {
  const plans: BatchPlan[] = [];
  await show((url, body) => {
    if (url.endsWith("/batch")) {
      plans.push(...JSON.parse(body!).plans);
      return { results: [{ id: "short" }, { id: "another" }] };
    }
    return { ...home, accounts: [{ key: "yt", handle: "tiny", platform: "youtube", here: true, publishingPermission: "granted" }] };
  });
  await press("Plan series");
  await press("Add available");
  const caption = "First roll\nTry it again";
  await input(document.querySelector<HTMLTextAreaElement>('[aria-label="Post description for A"]')!, caption);
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(dialog.textContent).toContain("YouTube title · First roll");
  expect(dialog.textContent).not.toContain("Manual trial");
  await press("Schedule 2 posts");
  expect(plans[0]).toMatchObject({ account: "yt", caption });
  expect(plans[0]?.trial).toBeUndefined();
});

it("starts on Month and does not carry a tab's automatic account into Calendar", async () => {
  await show(() => ({ ...home, accounts: [...home.accounts].reverse(), posts: [{ ...post, at: Date.now() + 1000 }] }), "/scheduler");
  expect(button("Month").getAttribute("aria-pressed")).toBe("true");
  const event = () => document.querySelector<HTMLButtonElement>('button[title*="Trial"]');
  expect(event()?.querySelector('[data-slot="badge"]')?.textContent).toBe("Trial");
  const menu = button("All platforms");
  await act(async () => menu.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  await click([...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent?.includes("Facebook"))!);
  expect(event()).toBeNull();
  await press("Show all platforms");
  await click(document.querySelector<HTMLAnchorElement>('a[href$="/times"]')!);
  await click(document.querySelector<HTMLAnchorElement>('nav a[href$="/calendar"]')!);
  expect(button("All platforms")).toBeTruthy();
  await click(event()!);
  expect(document.querySelector('[role="dialog"] video')?.getAttribute("src")).toContain("/v1/play");
});

it("changes the calendar day and move field without rewriting a scheduled instant", async () => {
  const at = Date.parse("2090-01-02T01:30Z");
  const writes: string[] = [];
  await show((url, body) => {
    if (body) writes.push(url);
    return { ...home, posts: [{ ...post, at }] };
  }, "/scheduler/calendar?day=" + at);
  await click(document.querySelector<HTMLButtonElement>('button[aria-label^="Time zone,"]')!);
  await click([...document.querySelectorAll("button")].find((b) => b.textContent?.startsWith("America/Costa Rica"))!);
  const event = document.querySelector<HTMLButtonElement>('button[title*="Trial"]')!;
  expect(event.title).toContain("19:30");
  await click(event);
  expect(document.querySelector<HTMLInputElement>('input[name="at"]')?.value).toBe("2090-01-01T19:30");
  expect(writes).toEqual([]);
});

async function chooseProfile(handle: string) {
  const menu = button("Choose a profile");
  await act(async () => menu.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  await click([...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent?.includes("@" + handle))!);
}

it("keeps the sender explicit and restores the calendar scope separately", async () => {
  await show(() => home, "/scheduler/calendar?account=ig2&view=week");
  const visit = (tab: string) => click(document.querySelector<HTMLAnchorElement>('nav a[href^="/scheduler/' + tab + '"]')!);
  await visit("replies");
  expect(button("Try this example")).toBeUndefined();
  await chooseProfile("page");
  expect(button("Try this example")).toBeTruthy();
  await visit("calendar");
  expect(button("Week").getAttribute("aria-pressed")).toBe("true");
  expect(button("Instagram · @second")).toBeTruthy();
  await visit("replies");
  expect(button("Facebook · @page")).toBeTruthy();
});

it("never silently substitutes a disconnected sender", async () => {
  await show(() => home, "/scheduler/replies?account=gone");
  expect(document.body.textContent).toContain("no longer connected");
  expect(button("Try this example")).toBeUndefined();
});

it("shows recent Queue posts immediately during revalidation and replaces them on response", async () => {
  let release!: () => void;
  let slow = false;
  await show(async (url) => {
    if (slow && url.endsWith("tab=queue")) {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return home;
    }
    return { ...home, posts: [post] };
  });
  await click(document.querySelector<HTMLAnchorElement>('nav a[href$="/calendar"]')!);
  slow = true;
  await click(document.querySelector<HTMLAnchorElement>('nav a[href$="/queue"]')!);
  expect(document.querySelector("article")).toBeTruthy();
  expect(button("Refresh").disabled).toBe(true);
  await act(async () => release());
  expect(document.querySelector("article")).toBeNull();
});

it("allows rapid month changes and ignores superseded history responses", async () => {
  const waiting: ((data: SocialHome) => void)[] = [];
  let slow = false;
  await show(url => url.includes("/calendar-history?") ? { posts: [], warnings: [] } :
    (slow ? new Promise<SocialHome>((resolve) => waiting.push(resolve)) : home), "/scheduler");
  slow = true;
  await press("Next month");
  expect(document.body.textContent).toContain("Loading calendar history");
  await press("Next month");
  expect(waiting.length).toBe(2);
  await act(async () => waiting[1]!(home));
  await act(async () => waiting[0]!({ ...home, accounts: [] }));
  expect(button("All platforms")).toBeTruthy();
  expect(document.body.textContent).not.toContain("Loading calendar history");
});

it("can cancel a slow video picker before the library arrives", async () => {
  let release!: () => void;
  await show(async (url) => {
    if (url.endsWith("tab=composer"))
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    return home;
  });
  await press("New post");
  expect(document.querySelector('[role="status"]')?.textContent).toContain("Loading videos");
  await press("Cancel");
  await act(async () => release());
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(button("New post").disabled).toBe(false);
});

it("opens the Facebook ranking without any local trials and keeps uncertain matches separate", async () => {
  const requests: string[] = [];
  await show((url, body) => {
    expect(body).toBe(url.includes("/trial-ranking?") ? "{}" : undefined);
    requests.push(url);
    return url.includes("/trial-ranking?") ? { rows: [
      { id: "old", title: "Older import", views: 92, facebook: "unmatched", inferred: true },
      { id: "other", title: "Similar video", views: 18, facebook: "review", reason: "Same caption on Facebook" },
    ], warnings: [] } : home;
  }, "/scheduler/trials?account=ig2");
  await press("Not shared to Facebook");
  expect(requests.at(-1)).toContain("/trial-ranking?account=ig2");
  expect(document.querySelector("ol")?.textContent).toContain("Older import");
  expect(document.querySelector("ol")?.textContent).not.toContain("Similar video");
  const search = document.querySelector<HTMLInputElement>('input[aria-label="Search trial reels"]')!;
  await input(search, "SIMILAR");
  expect(document.querySelector("ol")?.textContent).toContain("Similar video");
  await input(search, "no matches for this");
  expect(document.querySelector("ol")).toBeNull();
  await press("Clear search");
  await press("Review 1");
  await input(search, "Older import");
  expect(document.querySelector("ol")).toBeNull();
  await input(search, "");
  expect(document.querySelector("ol")?.textContent).toContain("Same caption on Facebook");
  await press("Compare trials");
  expect(button("Compare trials").getAttribute("aria-pressed")).toBe("true");
});

it("hands off the original and only schedules a separate regular Reel after review", async () => {
  const writes: { plans: BatchPlan[] }[] = [];
  const original = { ...post, state: "done", revision: undefined, mediaId: "123", url: "https://www.instagram.com/reel/example/", caption: "Live caption" };
  await show((url, body) => {
    if (body) writes.push(JSON.parse(body));
    if (url.includes("/trials?")) return [{ id: "123", views: 91 }];
    return { ...home, posts: [original] };
  }, "/scheduler/trials?account=ig2");
  await click(document.querySelector<HTMLButtonElement>('button[aria-label="Release or repost"]')!);
  expect(document.querySelector<HTMLAnchorElement>('[role="dialog"] a')?.href).toBe(original.url);
  expect(button("Import and review")).toBeTruthy();
  expect(button("Choose original from Finals")).toBeTruthy();
  await press("Review repost");
  expect(document.querySelector<HTMLTextAreaElement>('[role="dialog"] textarea')?.value).toBe("Live caption");
  expect(document.querySelector('[aria-label="Reel type"]')).toBeNull();
  expect(writes).toEqual([]);
  await press("Schedule");
  const at = document.querySelector<HTMLInputElement>('input[type="datetime-local"]')!;
  await input(at, "2090-01-03T12:00");
  await press("Schedule post");
  expect(writes).toEqual([{ plans: [expect.objectContaining({ account: "ig2", caption: "Live caption", versionId: "v1" })] }]);
  expect(writes[0]?.plans[0]?.trial).toBeUndefined();
});

it("imports an external trial as a draft without publishing it", async () => {
  const writes: unknown[] = [];
  await show((url, body) => {
    if (body && !url.includes("/trial-ranking?")) writes.push(JSON.parse(body));
    if (url.endsWith("/repost-source")) return { ...video, caption: "Imported text" };
    if (url.includes("/trial-ranking?")) return { rows: [{ id: "123", title: "Imported", facebook: "unmatched" }], warnings: [] };
    return { ...home, videos: [] };
  }, "/scheduler/trials?account=ig2&view=facebook");
  await click(document.querySelector<HTMLButtonElement>('button[aria-label="Release or repost"]')!);
  await press("Import and review");
  expect(writes).toEqual([{ account: "ig2", mediaId: "123" }]);
  expect(document.querySelector<HTMLTextAreaElement>('[role="dialog"] textarea')?.value).toBe("Imported text");
  expect(button("Publish now")).toBeTruthy();
});

it.each(["calendar?view=grid", "trials?view=compare"])("keeps a released trial public in %s", async tab => {
  const original = { ...post, state: "done", revision: undefined, at: Date.now(), mediaId: "123", url: "https://www.instagram.com/reel/example/" };
  await show(url => {
    if (url.includes("/grid?")) return [{ id: "123", shared: true, at: original.at }];
    if (url.includes("/trials?")) return [{ id: "123", released: true, views: 91 }];
    return { ...home, posts: [original] };
  }, "/scheduler/" + tab + "&account=ig2");
  if (tab.startsWith("calendar")) {
    await click(document.querySelector<HTMLButtonElement>('button[title*="Published"]')!);
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Public on Instagram");
  }
  await press("Release or repost");
  const dialog = document.querySelectorAll('[role="dialog"]');
  const text = dialog[dialog.length - 1]?.textContent;
  expect(text).toContain("View in Instagram");
  expect(text).not.toContain("Release original");
});

it("checks visibility on return from Instagram without publishing", async () => {
  const original = { ...post, state: "done", revision: undefined, mediaId: "123", url: "https://www.instagram.com/reel/example/" };
  await show((url, body) => {
    expect(body).toBeUndefined();
    if (url.includes("/trial-visibility?")) return { shared: true };
    if (url.includes("/trials?")) return [{ id: "123", views: 91 }];
    return { ...home, posts: [original] };
  }, "/scheduler/trials?account=ig2");
  await press("Release or repost");
  const link = document.querySelector<HTMLAnchorElement>('[role="dialog"] a')!;
  expect(link.textContent).toContain("Release in Instagram");
  link.addEventListener("click", e => e.preventDefault());
  await click(link);
  await refresh();
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Public on Instagram");
});

it("separates inferred trials from confirmed ones and lets the owner correct a caption match", async () => {
  let decision;
  await show((url, body) => {
    if (url.endsWith("/trial-decision")) {
      decision = JSON.parse(body!);
      return { ok: true };
    }
    if (url.includes("/trial-ranking?")) return { rows: [
      { id: "123", title: "Outside", facebook: "review", inferred: true, reason: "Same caption on Facebook" },
      { id: "456", title: "Known", facebook: "review" },
    ], warnings: [] };
    return home;
  }, "/scheduler/trials?account=ig2&view=facebook");
  const choice = document.querySelector<HTMLSelectElement>('select[aria-label="Trial classification"]')!;
  await act(async () => {
    choice.value = "likely";
    choice.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(document.querySelector("ol")?.textContent).not.toContain("Known");
  await press("Release or repost");
  expect(button("Confirm trial")).toBeTruthy();
  await press("Not the same video");
  expect(decision).toEqual({ account: "ig2", mediaId: "123", field: "match", value: "different" });
});

it("merges Instagram history with local trials and keeps imported events read-only", async () => {
  const at = Date.parse("2025-03-11T13:00Z");
  const done = { ...post, state: "done", at, mediaId: "111", label: "Finished", mobile: 1 };
  const remote = { ...done, instagram: { kind: "Reel" }, itemId: "", versionId: "", trial: undefined, mobile: null };
  await show(url => url.includes("/calendar-history?") ? { warnings: [], posts: [
    { ...remote, id: "duplicate", label: "Duplicate", trialStatus: { released: true, crossposted: true } },
    { ...remote, id: "external", mediaId: "222", label: "From Instagram", url: "https://www.instagram.com/reel/sample/" },
  ] } : { ...home, posts: [done] }, "/scheduler/calendar?account=ig2&day=" + at);
  expect(document.querySelector('button[title*="Duplicate"]')).toBeNull();
  const local = document.querySelector<HTMLButtonElement>('button[title*="Finished"]')!;
  expect(local.textContent).toContain("Public");
  expect(local.querySelector('[data-slot="badge"]')).toBeNull();
  expect(local.querySelector('span[title="Shared to Facebook through Instagram"]')?.textContent).toBe("Shared");
  expect(local.textContent).toContain("Publisher · Mobile");
  await click(local);
  const details = document.querySelector('[role="dialog"]')!;
  expect(details.textContent).toContain("Shared to Facebook through Instagram");
  expect(details.textContent).toContain("Public on Instagram");
  await press("Release or repost");
  expect(document.body.textContent).toContain("Public on Instagram");
  expect(document.body.textContent).not.toContain("Release original");
  await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  await click(document.querySelector<HTMLButtonElement>('button[title*="From Instagram"]')!);
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(dialog.textContent).toContain("Instagram import");
  expect(dialog.textContent).toContain("Mark as posted from phone");
  expect(dialog.querySelector("video")).toBeNull();
  expect(dialog.textContent).not.toMatch(/Cancel schedule|Move to|Open in Finals/);
});

it("offers regular publishing immediately or later from the video picker", async () => {
  await show(() => home, "/scheduler/calendar?account=ig2");
  await press("New post");
  await press("Publish now");
  await click(document.querySelector<HTMLButtonElement>("[data-video-choice]")!);
  expect(document.querySelector<HTMLSelectElement>('[aria-label="Reel type"]')?.value).toBe("");
  expect(button("Publish now").disabled).toBe(false);
  await press("Schedule");
  expect(button("Schedule post")).toBeTruthy();
  expect(document.querySelector<HTMLSelectElement>('[aria-label="Reel type"]')?.value).toBe("");
});

it("keeps local posts visible during a month jump and discards late Instagram results", async () => {
  let resolve!: (v: unknown) => void;
  const at = Date.parse("2025-03-11T13:00Z");
  const requests: string[] = [];
  await show(url => {
    if (!url.includes("/calendar-history?")) return { ...home, posts: [{ ...post, at }] };
    requests.push(url);
    if (requests.length === 1) return new Promise(r => { resolve = r; });
    return { warnings: ["Instagram unavailable"], posts: [] };
  }, "/scheduler/calendar?day=" + at);
  expect(document.querySelector('button[title*="Trial"]')).toBeTruthy();
  await press("Jump to month");
  await press("Previous year");
  await press(new Date(2024, 2, 1).toLocaleString(undefined, { month: "short" }));
  expect(requests.at(-1)).toContain("from=" + Date.UTC(2024, 2, -7));
  await act(async () => resolve({ posts: [], warnings: ["Stale result"] }));
  expect(document.body.textContent).toContain("Instagram unavailable");
  expect(document.body.textContent).not.toContain("Stale result");
});
