// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import type { BatchPlan, SocialHome, SocialVideo } from "@contracts/social";
import BatchReview, { type Start } from "./BatchReview";
import { draftOf, loadReview, type Review } from "./review";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const topics = vi.hoisted(() => new Map<string, () => void>());
vi.mock("@/lib/sync", () => ({
  onTopic: (topic: string, refresh: () => void) => {
    topics.set(topic, refresh);
    return () => topics.delete(topic);
  },
  whenVisible: (_key: string, refresh: () => void) => refresh(),
}));

vi.mock("../FinalsReviewPlayer", () => ({
  FinalsReviewPlayer: ({
    video,
    onNote,
    onCut,
    cuts,
  }: {
    video: SocialVideo;
    onNote: (at: number) => void;
    onCut: (v: SocialVideo) => void;
    cuts: SocialVideo[];
  }) => (
    <div>
      <span id="current">{video.itemId}</span>
      <button onClick={() => onNote(4)}>Timestamp</button>
      <button onClick={() => onCut(cuts.find((c) => c.itemId !== video.itemId)!)}>Other cut</button>
    </div>
  ),
}));

const home = (): SocialHome => ({
  accounts: [{ key: "ig", platform: "instagram", handle: "tinyacrobatics", here: true, publishingPermission: "granted" }],
  videos: ["1a", "1b", "2a", "3a"].map((itemId) => ({
    libraryId: "lib",
    pieceId: itemId[0],
    itemId,
    versionId: "v" + itemId,
    title: "Video " + itemId[0],
    label: itemId,
    caption: "Text " + itemId,
    winner: itemId[1] === "a" ? 1 : 0,
  })),
  posts: [],
  rules: [],
});

let root: Root;
beforeEach(() => {
  const saved = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => saved.get(k) ?? null,
    setItem: (k: string, v: string) => saved.set(k, v),
    clear: () => saved.clear(),
  });
});
const current = () => document.getElementById("current")?.textContent;
const button = (name: string) => [...document.querySelectorAll("button")].find((b) => b.textContent?.trim().startsWith(name))!;
const click = async (name: string) => act(async () => button(name).click());
const key = async (k: string, target: EventTarget = window) =>
  act(async () => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true }));
  });
const saved = () => JSON.parse(localStorage.getItem("batch")!) as Review;
const draw = async (start: Start = { ids: ["1", "2", "3"] }) => {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(<BatchReview storageKey="batch" start={start} cards={[]} close={vi.fn()} />));
};
afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
  localStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("resumes at the last video, keeps the chosen cut, notes and flag, and sends only after a separate confirmation", async () => {
  const requests: { plans: BatchPlan[]; confirm?: boolean }[] = [];
  const data = home();
  vi.stubGlobal("fetch", async (path: string, init: RequestInit) => {
    if (path.endsWith("/batch")) {
      const input = JSON.parse(String(init.body));
      requests.push(input);
      return Response.json({ results: input.plans.map(() => (input.confirm ? { id: "post" } : {})) });
    }
    return Response.json(data);
  });
  await draw();
  await click("Other cut");
  await click("Timestamp");
  expect(current()).toBe("1b");
  await key("r", document.querySelector("textarea")!);
  expect(current()).toBe("1b");
  await key("r");
  expect(current()).toBe("2a");
  await key("f");
  expect(current()).toBe("3a");
  await key("z");
  expect(current()).toBe("2a");
  await key("f");
  await key("l");
  expect(requests).toEqual([]);
  const progress = saved();
  expect(Object.values(progress.entries[0].drafts).some((d) => d.note.includes("0:04"))).toBe(true);
  act(() => root.unmount());
  await draw({ ids: ["1", "2", "3"], saved: progress });
  expect(current()).toBe("3a");
  await click("Check plan");
  expect(requests).toHaveLength(1);
  expect(requests[0]).toEqual({
    plans: [{ account: "ig", handle: "tinyacrobatics", pieceId: "1", itemId: "1b", versionId: "v1b", caption: "Text 1b", at: 0 }],
  });
  await click("Publish 1 now");
  expect(requests).toEqual([requests[0], { ...requests[0], confirm: true }]);
  expect(saved().entries[0].sent).toEqual([{ account: "ig", id: "post" }]);
  expect(button("Check plan").disabled).toBe(true);
});

it("opens a prepared trial without approval, displays a stale check and lets the reviewer fix the row", async () => {
  const data = home();
  const at = Date.now() + 86400000;
  const requests: unknown[] = [];
  vi.stubGlobal("fetch", async (path: string, init: RequestInit) => {
    if (path.endsWith("/review/idea"))
      return Response.json({
        videos: [
          {
            pieceId: "1",
            itemId: "1b",
            versionId: "v1b",
            destinations: [{ account: "ig", trial: "manual", at, caption: "Trial caption" }],
          },
        ],
        unavailable: 1,
      });
    if (path.endsWith("/batch")) {
      requests.push(JSON.parse(String(init.body)));
      return Response.json({ results: [{ error: "Already scheduled here" }] });
    }
    return Response.json(data);
  });
  await draw({ ids: [], prepared: "idea" });
  expect(current()).toBe("1b");
  expect(button("Check plan").disabled).toBe(true);
  await key("r");
  await click("Check plan");
  expect(button("Schedule 1").disabled).toBe(true);
  expect(document.body.textContent).toContain("Already scheduled here");
  expect(requests).toMatchObject([{ plans: [{ at, trial: "manual", caption: "Trial caption" }] }]);
  await click("Video 1");
  expect(current()).toBe("1b");
  await click("Other cut");
  expect(button("Check plan").disabled).toBe(true);
  await key("r");
  await click("Check plan");
  expect(requests[1]).toMatchObject({ plans: [{ itemId: "1a", trial: "manual", at, caption: "Text 1a" }] });
});

it("walks the Later filter in sequence, including when keeping the same decision", async () => {
  vi.stubGlobal("fetch", async () => Response.json(home()));
  await draw();
  for (let i = 0; i < 3; i++) await key("l");
  const filter = document.querySelector<HTMLSelectElement>("nav select")!;
  await act(async () => {
    filter.value = "later";
    filter.dispatchEvent(new Event("change", { bubbles: true }));
  });
  for (const expected of ["1a", "2a", "3a", "1a"]) {
    await key("l");
    expect(current()).toBe(expected);
  }
});

it("undoes approval of a different video without reverting a later timestamp or cut", async () => {
  vi.stubGlobal("fetch", async () => Response.json(home()));
  await draw();
  await key("r");
  await click("Timestamp");
  await key("z");
  expect(current()).toBe("1a");
  expect(saved().entries[0].decision).toBeUndefined();
  expect(draftOf(saved().entries[1]).note).toContain("0:04");
  await key("f");
  await key("ArrowUp");
  await click("Other cut");
  expect(button("Undo").disabled).toBe(true);
});

it("refreshes just submitted ids on library changes and when scheduled posts become due", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const data = home();
  const at = Date.now() + 60_000;
  const review = loadReview(data, ["1"]).review;
  review.entries[0].sent = [{ account: "ig", id: "scheduled" }];
  const post = { ...data.videos[0], ...data.accounts[0], account: "ig", id: "scheduled", at, state: "scheduled" };
  const requests: unknown[] = [];
  vi.stubGlobal("fetch", async (path: string, init: RequestInit) => {
    expect(path).toBe("/api/library/social/review-data");
    const body = JSON.parse(String(init.body));
    requests.push(body);
    return Response.json(body.posts ? { accounts: data.accounts, posts: [post] } : data);
  });
  await draw({ ids: ["1"], saved: review });
  expect(requests).toEqual([{ pieces: ["1"] }, { posts: ["scheduled"] }]);
  expect(document.querySelector("aside")?.textContent).toContain("Scheduled");
  post.state = "running";
  await act(async () => {
    await vi.advanceTimersByTimeAsync(60_000);
  });
  expect(document.querySelector("aside")?.textContent).toContain("Publishing");
  post.state = "failed";
  await act(async () => {
    topics.get("library")!();
  });
  expect(document.querySelector("aside")?.textContent).toContain("Not published");
  expect(requests.slice(2)).toEqual([{ posts: ["scheduled"] }, { posts: ["scheduled"] }]);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(30_000);
  });
  expect(requests).toHaveLength(4);
});

it("keeps tracking Instagram while Facebook is reopened and can recover both failures", async () => {
  const data = home();
  data.accounts.push({ key: "fb", platform: "facebook", handle: "tinyclub", here: true });
  const review = loadReview(data, ["1"]).review;
  const entry = review.entries[0];
  const draft = draftOf(entry);
  draft.destinations = data.accounts.map((a) => ({ account: a.key, handle: a.handle, at: 0, caption: "For " + a.key }));
  entry.sent = data.accounts.map((a) => ({ account: a.key, id: "out-" + a.key }));
  data.posts = data.accounts.map((a) => ({
    ...data.videos[0],
    platform: a.platform,
    handle: a.handle,
    account: a.key,
    at: 0,
    id: "out-" + a.key,
    state: a.key === "ig" ? "running" : "failed",
  }));
  let plans: BatchPlan[] = [];
  vi.stubGlobal("fetch", async (path: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (path.endsWith("/batch")) {
      plans = body.plans;
      return Response.json({ results: plans.map(() => ({})) });
    }
    return Response.json(body.posts ? { accounts: data.accounts, posts: data.posts.filter((p) => body.posts.includes(p.id)) } : data);
  });
  await draw({ ids: ["1"], saved: review });
  await click("Review failed posts");
  expect(saved().entries[0].tracking).toEqual([{ account: "ig", id: "out-ig" }]);
  expect(document.querySelector("aside")?.textContent).toContain("Publishing");
  expect(draftOf(saved().entries[0]).destinations.map((d) => d.account)).toEqual(["fb"]);
  data.posts[0].state = "failed";
  await act(async () => {
    topics.get("library")!();
  });
  expect(document.querySelector("nav")?.textContent).toContain("Needs attention (1)");
  await click("Review failed posts");
  await key("r");
  await click("Check plan");
  expect(plans.map((p) => p.caption)).toEqual(["For fb", "For ig"]);
});

it("retains Instagram timing across a toggle and reopens only the failed destination after a mixed result", async () => {
  const data = home();
  data.accounts.push({ key: "fb", platform: "facebook", handle: "tinyacrobatics", here: false, publishingPermission: "granted" });
  const at = Date.now() + 3600000;
  const requests: { plans: BatchPlan[]; confirm?: boolean }[] = [];
  vi.stubGlobal("fetch", async (path: string, init: RequestInit) => {
    if (path.endsWith("/review/mixed"))
      return Response.json({
        videos: [
          { pieceId: "1", itemId: "1a", versionId: "v1a", destinations: [{ account: "ig", trial: "manual", at }, { account: "fb" }] },
        ],
      });
    if (path.endsWith("/batch")) {
      const input = JSON.parse(String(init.body));
      requests.push(input);
      if (input.confirm) {
        data.posts = input.plans.map((p: BatchPlan) => ({
          ...p,
          id: "out-" + p.account,
          state: p.account === "fb" ? "failed" : "scheduled",
          title: "One",
          label: "One",
          platform: p.account === "ig" ? "instagram" : "facebook",
        }));
      }
      return Response.json({ results: input.plans.map((p: BatchPlan) => (input.confirm ? { id: "out-" + p.account } : {})) });
    }
    return Response.json(data);
  });
  await draw({ ids: [], prepared: "mixed" });
  const ig = document.querySelector<HTMLInputElement>('input[aria-label^="Instagram"]')!;
  await act(async () => ig.click());
  await act(async () => ig.click());
  await key("r");
  await click("Check plan");
  expect(requests[0].plans.find((p) => p.account === "ig")).toMatchObject({ at, trial: "manual" });
  await click("Publish 1 now and schedule 1");
  expect(document.querySelector("nav")?.textContent).toContain("Needs attention (1)");
  await act(async () => document.querySelector<HTMLButtonElement>("aside button")!.click());
  await key("r");
  await click("Check plan");
  expect(requests.at(-1)?.plans.map((p) => p.account)).toEqual(["fb"]);
});
