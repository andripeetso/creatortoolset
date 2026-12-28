// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import type { CalendarPost, SocialHome } from "@contracts/social";
import { Insights } from "./Insights";
import { Reports } from "./Reports";

vi.mock("@/lib/auth", () => ({ canChange: () => true, useMe: () => ({}) }));
vi.mock("@/lib/workshop", () => ({}));
vi.mock("@/lib/library", () => ({}));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});
const videos = ["A", "B"].map((label) => ({
  label,
  itemId: label,
  versionId: label,
  pieceId: "p",
  libraryId: "l",
  title: "Tiny rolls",
  caption: "",
  winner: 0,
}));
const home: SocialHome = { accounts: [], posts: [], rules: [], videos };
const props = { home, account: "ig", editable: true, refresh: vi.fn() };
const button = (label: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === label);
const show = async (node: React.ReactNode) => act(async () => root.render(<MemoryRouter>{node}</MemoryRouter>));

it("only passes the selected group’s local suggestions to the editor and hides the action without edit access", async () => {
  const slot = { weekday: 0, time: "00:00", samples: 3, medianViews: 100 };
  const trial = { ...slot, weekday: 1 };
  const report = {
    regular: { samples: 10, hours: [slot] },
    trials: { samples: 11, hours: [trial] },
    recommendations: [slot],
    trialRecommendations: [trial],
    repeats: [],
    recycle: [],
    warnings: [],
  };
  vi.stubGlobal("fetch", async () => Response.json(report));
  root = createRoot(document.body.appendChild(document.createElement("div")));
  const suggestTimes = vi.fn();
  await show(<Insights {...props} suggestTimes={suggestTimes} />);
  expect(document.querySelector("table button")?.getAttribute("aria-label")).toContain("Sun 00:00");
  await act(async () => button("Trials · 11")!.click());
  expect(document.querySelector("details li")?.textContent).toContain("Mon 00:00");
  await act(async () => button("Review weekly times")!.click());
  expect(suggestTimes).toHaveBeenCalledWith([{ weekday: 1, time: "00:00" }]);
  await show(<Insights {...props} editable={false} suggestTimes={suggestTimes} />);
  expect(button("Review weekly times")).toBeUndefined();
});

it("shows a leader only for distinct mature cuts with comparable ages, complete results and a clear difference", async () => {
  const now = Date.now();
  const hour = 3600000;
  const posts: CalendarPost[] = videos.map((v, i) => ({
    ...v,
    account: "ig",
    platform: "instagram",
    handle: "tiny",
    trial: "manual",
    id: v.label,
    mediaId: v.label,
    state: "done",
    at: now - (50 + i) * hour,
  }));
  const results = [
    { id: "A", views: 12, checkedAt: now },
    { id: "B", views: 40, checkedAt: now },
  ];
  vi.stubGlobal("fetch", async () => Response.json(results));
  root = createRoot(document.body.appendChild(document.createElement("div")));
  const render = (rows = posts) => show(<Reports {...props} page="trials" home={{ ...home, posts: rows }} />);
  await render();
  expect(document.body.textContent).toContain("B leads 2 cuts on views");
  expect(document.querySelector("video")).toBeNull();
  await act(async () => document.querySelector<HTMLButtonElement>("article button[aria-label]")!.click());
  expect(document.querySelector("video")?.getAttribute("src")).toContain("B/play#t=0,5");
  await render([posts[0]!, { ...posts[1]!, at: now - 47 * hour }]);
  expect(document.body.textContent).toContain("at least 48 hours");
  await render([posts[0]!, { ...posts[1]!, at: now - 70 * hour }]);
  expect(document.body.textContent).toContain("differ in age");
  await render([...posts, { ...posts[1]!, id: "repeat" }]);
  expect(document.body.textContent).toContain("ran more than once");
  await render([posts[0]!, { ...posts[1]!, mediaId: undefined }]);
  expect(document.body.textContent).toContain("Waiting for complete results");
  await render([posts[0]!, { ...posts[1]!, mediaId: "A" }]);
  expect(document.body.textContent).toContain("tied on views");
});

it("reveals contributing ads without combining currencies or treating missing revenue as zero", async () => {
  const ad = { video: "same", account: "tiny", spend: 5, impressions: 90, purchases: 1, currency: "USD" };
  const rows = [
    { ...ad, id: "a", name: "Morning", value: 30 },
    { ...ad, id: "b", name: "Afternoon" },
    { ...ad, id: "c", name: "Evening", currency: "EUR", value: 0 },
  ];
  vi.stubGlobal("fetch", async () => Response.json({ rows, warnings: [] }));
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await show(<Reports {...props} page="ads" />);
  expect(document.querySelectorAll("tbody tr")).toHaveLength(2);
  const group = document.querySelector("td details")!;
  expect(group.textContent).toContain("2 contributing ads");
  expect(group.textContent).toContain("Afternoon");
  expect(group.textContent).not.toContain("Evening");
  expect(group.closest("tr")?.lastElementChild?.textContent).toContain("—");
  await act(async () => button("By ad")!.click());
  expect(document.querySelectorAll("tbody tr")).toHaveLength(3);
});
