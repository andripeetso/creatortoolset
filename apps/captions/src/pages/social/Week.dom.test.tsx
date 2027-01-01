// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CalendarPost, SocialHome } from "@contracts/social";
import type { PostingTimes } from "@contracts/posting-times";
import { undoRevision } from "@/lib/undo";
import { PostComposer } from "./PostComposer";
import { Calendar } from "./Calendar";
import { weekOf } from "./Week";

vi.mock("@/lib/undo", () => ({ undoable: vi.fn(), undoRevision: vi.fn() }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const monday = new Date(2030, 11, 30, 10, 15);
const tuesday = new Date(2030, 11, 31, 10, 15);
const post: CalendarPost = {
  id: "one",
  revision: "initial",
  state: "scheduled",
  account: "ig",
  platform: "instagram",
  handle: "tiny",
  title: "Rolls",
  label: "Cut A",
  trial: "manual",
  caption: "Roll",
  itemId: "i",
  versionId: "v",
  at: +monday,
};
const home: SocialHome = {
  accounts: [
    { key: "ig", handle: "tiny", platform: "instagram", here: true },
    { key: "second", handle: "tiny2", platform: "instagram", here: true },
  ],
  videos: [{ itemId: "i", versionId: "v", title: "Rolls", label: "Cut A", caption: "Roll", libraryId: "lib", pieceId: "p", winner: 0 }],
  posts: [post],
  rules: [],
};
let root: Root;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2030, 11, 30, 8));
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function show({
  posts = home.posts,
  account = "",
  editable = true,
  schedules = [] as PostingTimes[],
  path = "/scheduler/calendar?view=week",
} = {}) {
  const refresh = vi.fn();
  await act(async () =>
    root.render(
      <MemoryRouter initialEntries={[path]}>
        <Calendar home={{ ...home, posts }} account={account} editable={editable} refresh={refresh} schedules={schedules} />
      </MemoryRouter>,
    ),
  );
  return refresh;
}
const day = (date: Date) => document.querySelector<HTMLElement>('section[aria-label="' + date.toDateString() + '"]')!;
const card = () => document.querySelector<HTMLButtonElement>('button[aria-label^="Cut A"]')!;
const button = (label: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === label)!;
const click = (el: HTMLElement) => act(async () => el.click());
async function drag(to: HTMLElement) {
  const dataTransfer = { setData: vi.fn() };
  for (const [el, type] of [
    [card(), "dragstart"],
    [to, "dragover"],
    [to, "drop"],
  ] as const) {
    await act(async () => {
      el.dispatchEvent(Object.assign(new Event(type, { bubbles: true, cancelable: true }), { dataTransfer }));
    });
  }
}

it("keeps local time on a day drop and restores the original card after a stale revision", async () => {
  let resolve!: (response: Response) => void;
  const send = vi.fn(
    () =>
      new Promise<Response>((done) => {
        resolve = done;
      }),
  );
  vi.stubGlobal("fetch", send);
  await show();
  expect(weekOf(monday).at(-1)).toEqual(new Date(2031, 0, 5));
  expect(day(new Date(2031, 0, 5))).toBeTruthy();
  await drag(day(tuesday));
  expect(day(tuesday).contains(card())).toBe(true);
  expect(send).toHaveBeenCalledWith(
    "/api/library/social/move",
    expect.objectContaining({ body: JSON.stringify({ id: "one", revision: "initial", at: +tuesday }) }),
  );
  expect(card().disabled).toBe(true);
  await act(async () => resolve(Response.json({ error: "Post changed" }, { status: 409 })));
  expect(day(monday).contains(card())).toBe(true);
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("Post changed");
  expect(undoRevision).not.toHaveBeenCalled();
});

it("offers a keyboard move and undoes it with the new revision only", async () => {
  const sent: unknown[] = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)));
    return Response.json({ revision: "new" });
  });
  const refresh = await show();
  await click(card());
  const date = document.querySelector<HTMLInputElement>('input[name="at"]')!;
  date.value = "2030-12-31T10:15";
  await click(button("Move post"));
  expect(sent).toEqual([{ id: "one", revision: "initial", at: +tuesday }]);
  expect(refresh).toHaveBeenCalledOnce();
  const [, before, revision, undo] = vi.mocked(undoRevision).mock.calls[0]!;
  expect(before).toBe("initial");
  await undo(revision);
  expect(sent[1]).toEqual({ id: "one", revision: "new", at: +monday });
});

const schedules: PostingTimes[] = ["ig", "second", "removed"].map((account) => ({
  account,
  slots: [
    { weekday: 1, time: "10:15" },
    { weekday: 2, time: "17:00" },
  ],
  revision: "r",
  timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
}));
it("excludes occupied and disconnected slots and never drags to a different account", async () => {
  const send = vi.fn(async () => Response.json({ revision: "new" }));
  vi.stubGlobal("fetch", send);
  await show({ schedules });
  const slots = document.querySelectorAll<HTMLButtonElement>('button[aria-label^="Open slot"]');
  expect(slots).toHaveLength(3);
  await drag(slots[2]!);
  expect(send).not.toHaveBeenCalled();
  await drag(slots[1]!);
  expect(send).toHaveBeenCalledWith(
    "/api/library/social/move",
    expect.objectContaining({ body: JSON.stringify({ id: "one", revision: "initial", at: +new Date(2030, 11, 31, 17) }) }),
  );
});

it("keeps trial and other accounts' Reels out of the selected grid and allows previewing just published posts", async () => {
  vi.stubGlobal("fetch", async () => Response.json(home));
  await show({
    account: "ig",
    editable: false,
    posts: [
      post,
      { ...post, id: "two", trial: undefined, label: "Public" },
      { ...post, id: "three", trial: undefined, label: "Earlier", state: "done" },
      { ...post, id: "four", account: "second", trial: undefined, label: "Elsewhere" },
    ],
  });
  expect(card().getAttribute("draggable")).toBe("false");
  expect(document.body.textContent).not.toContain("Elsewhere");
  await click(button("Instagram grid"));
  expect(document.querySelectorAll("img")).toHaveLength(2);
  expect(card()).toBeNull();
  await click(button("Now"));
  expect(document.querySelectorAll("img")).toHaveLength(1);
  expect(document.querySelector('button[aria-label^="Earlier"]')).toBeTruthy();
  await click(button("Month"));
  expect(document.querySelector('button[aria-label="Next month"]')).toBeTruthy();
});

it("shows Facebook sharing separately from an unreleased Instagram trial in week, month and day views", async () => {
  await show({ posts: [{ ...post, state: "done", trialStatus: { released: false, crossposted: true } }] });
  function checkRelease(button: HTMLButtonElement) {
    expect(button.getAttribute("aria-label")).toContain("Trial on Instagram · Shared to Facebook through Instagram");
    expect(button.querySelector('span[title="Trial on Instagram"]')?.textContent).toBe("Trial");
    expect(button.querySelector('span[title="Shared to Facebook through Instagram"]')?.textContent).toBe("Shared");
  }
  checkRelease(card());
  await click(button("Month"));
  checkRelease(document.querySelector<HTMLButtonElement>('button[title*="Cut A"]')!);
  await click(document.querySelector<HTMLButtonElement>('button[aria-label="' + monday.toDateString() + ', 1 posts"]')!);
  checkRelease(document.querySelector<HTMLButtonElement>('[role="dialog"] button[aria-label*="Cut A"]')!);
});

it("opens month for a day link and switches to the requested week", async () => {
  await show({ path: "/scheduler/calendar?day=" + +monday });
  expect(button("Month").getAttribute("aria-pressed")).toBe("true");
  await click(button("Week"));
  expect(day(monday).contains(card())).toBe(true);
});

it("submits the original instant even when the local clock repeats a minute", async () => {
  const sent: number[] = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)).plans[0].at);
    return Response.json({ ids: ["scheduled"] });
  });
  // Both instants display 02:30 in Europe/Berlin. Seconds also survive a minute-only field.
  for (const stamp of ["2031-10-26T00:30:15Z", "2031-10-26T01:30:15Z"]) {
    const at = Date.parse(stamp);
    await act(async () =>
      root.render(
        <MemoryRouter key={stamp}>
          <PostComposer
            videos={home.videos}
            accounts={home.accounts}
            initial={home.videos[0]}
            account="ig"
            day={new Date(at)}
            initialAt={at}
            pending={[]}
            history={[]}
            later
            close={() => {}}
          />
        </MemoryRouter>,
      ),
    );
    await click(button("Schedule post"));
    expect(sent.at(-1)).toBe(at);
  }
});

it("prefills the exact time and account of an open slot when a video is chosen", async () => {
  await show({ schedules, posts: [] });
  const slots = day(tuesday).querySelectorAll<HTMLButtonElement>('button[aria-label^="Open slot"]');
  await click(slots[1]!);
  await click(document.querySelector<HTMLButtonElement>("[data-video-choice]")!);
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(dialog.querySelector<HTMLInputElement>('input[type="datetime-local"]')?.value).toBe("2030-12-31T17:00");
  expect(dialog.querySelector('input[type="checkbox"]:checked')?.closest("label")?.textContent).toContain("@tiny2");
});

it("lets a touch user pick a weekday and keeps that date in Month", async () => {
  await show();
  const pick = document.querySelector<HTMLButtonElement>('button[aria-label="' + tuesday.toDateString() + ', 0 posts"]')!;
  await click(pick);
  expect(pick.getAttribute("aria-pressed")).toBe("true");
  await click(button("Month"));
  expect(document.querySelector('button[aria-label="' + tuesday.toDateString() + ', 0 posts"]')?.className).toContain("ring-1");
});

it("intersects the queue day and status filters and clears them together", async () => {
  const posts = [post, { ...post, id: "second", label: "Tuesday cut", at: +tuesday }];
  await act(async () =>
    root.render(
      <MemoryRouter>
        <Calendar queue home={{ ...home, posts }} account="" editable={false} refresh={vi.fn()} />
      </MemoryRouter>,
    ),
  );
  await click(document.querySelector<HTMLButtonElement>('button[aria-label="' + monday.toDateString() + ', 1 posts"]')!);
  await click(button("Trials 1"));
  expect(document.body.textContent).not.toContain("Tuesday cut");
  await click(button("Clear filters"));
  expect(document.body.textContent).toContain("Tuesday cut");
});

it("shows only the next future post and names each destination in the day list", async () => {
  const now = Date.now();
  await show({
    path: "/scheduler/calendar",
    posts: [
      { ...post, id: "past", at: now - 1 },
      { ...post, id: "due", at: now },
      { ...post, id: "later", at: now + 2 },
      { ...post, id: "next", at: now + 1, label: "Next cut", platform: "facebook", trial: undefined },
    ],
  });
  const buttons = [...document.querySelectorAll("button")];
  expect(buttons.find(b => b.textContent?.startsWith("Next post"))?.textContent).toContain("Next cut");
  await click(buttons.find(b => b.getAttribute("aria-label")?.includes("4 posts"))!);
  const labels = [...document.querySelectorAll('[role="dialog"] button')].map(b => b.getAttribute("aria-label"));
  expect(labels).toContainEqual(expect.stringContaining("Facebook · @tiny"));
  expect(labels).toContainEqual(expect.stringContaining("Instagram · @tiny"));
});
