// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { InstalledPack } from "@contracts/packs";
import type { CatalogEntry } from "@contracts/pack-catalog";
import { useAuth } from "@/lib/auth";
import { SkillCatalog } from "./CatalogViews";
import { SkillsView } from "./SkillsView";
import { SkillUpdateNotices } from "./SkillUpdateNotices";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const toast = vi.hoisted(() => Object.assign(vi.fn(), { dismiss: vi.fn() }));
vi.mock("sonner", () => ({ toast }));
const pack: InstalledPack = {
  id: "openings", name: "Openings", version: "1.0.0", author: "Tiny Acrobatics", description: "Short openings.", license: "MIT",
  source: "catalog", installedAt: 1, updatedAt: 1, level: 0, off: [], instructions: {}, items: { frameworks: [], presets: [] },
  skills: [{ slot: "editor.script", name: "Openings", text: "Open on the result." }],
};
const offer = { id: pack.id, installed: pack.version, latest: "1.1.0", skill: { name: pack.name, slots: ["editor.script" as const], autoUpdate: false } };
const entry: CatalogEntry = { ...pack, version: offer.latest, official: false, installs: 1, publishedAt: 2,
  contains: { instructions: [], skills: 1, frameworks: 0, captionStyles: 0, designSystems: 0 } };
const refresh = vi.fn(async () => {});
vi.mock("@/lib/local-cache", () => ({
  refreshCached: (_key: string, load: () => Promise<unknown>) => load(),
  useCachedLoad: (url: string | null) => ({
    data: url === "/api/packs" ? [pack] : url?.includes("pack-catalog/updates") ? [offer] : url === "/api/skills" ? {
      skills: [], shared: [
        { id: "pack:openings:openings", name: "Openings", source: "community", from: pack.name, place: "editor.script" },
        { id: "plugin:other:openings", name: "Openings", source: "plugin", from: "Other", place: "editor.script" },
      ],
    } : null, refreshAfterWrite: refresh, refresh,
  }),
}));
const me = { username: "ada", role: "user" as const, cloud: false, off: [] };
let host: HTMLElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  useAuth.setState({ me });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.useRealTimers();
});

it("shows the empty search message only when no skill group has a match", async () => {
  const search = (q: string) => act(async () => root.render(<MemoryRouter>
    <SkillCatalog entries={[entry]} installed={[pack]} updates={[]} q={q} reload={refresh} />
  </MemoryRouter>));
  await search("Opening");
  expect(host.textContent).toContain("Installed skills");
  expect(host.textContent).not.toContain("No skills found");
  await search("Unrelated");
  expect(host.textContent).toContain("No skills found");
});

it("offers one-click updates in Settings for the Community download only, including Editor skills", async () => {
  const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({ installed: pack, kept: 0 }));
  await act(async () => root.render(<SkillsView places={["editor.script"]} />));
  const buttons = [...host.querySelectorAll("button")].filter(b => b.textContent === "Update skill");
  expect(buttons).toHaveLength(1);
  expect(host.textContent).toContain("v1.0.0 → v1.1.0");
  expect(host.querySelectorAll('[aria-label="Automatic updates for Openings"]')).toHaveLength(1);
  await act(async () => buttons[0].click());
  expect(fetch).toHaveBeenCalledWith("/api/pack-catalog/openings/update", expect.objectContaining({
    body: JSON.stringify({ from: "1.0.0", latest: "1.1.0", automatic: false }),
  }));
  expect(refresh).toHaveBeenCalled();
});

it("puts waiting downloads first in Community and applies a waiting version as soon as automatic updates are on", async () => {
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ installed: pack }));
  await act(async () => root.render(<MemoryRouter>
    <SkillCatalog entries={[entry]} installed={[pack]} updates={[offer]} q="Opening" reload={refresh} />
  </MemoryRouter>));
  expect(host.querySelector("h2")?.textContent).toBe("Skill updates");
  expect(host.textContent).toContain("Update skill");
  expect(host.textContent).not.toContain("No skills found");
  const toggle = host.querySelector<HTMLButtonElement>('[aria-label="Automatic updates for Openings"]')!;
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  await act(async () => toggle.click());
  expect(fetch.mock.calls.map(([url]) => url)).toEqual(["/api/pack-catalog/openings/auto-update", "/api/pack-catalog/openings/update"]);
  expect(fetch.mock.calls[1][1]?.body).toContain('"automatic":true');
});

it("notifies once per version and silently installs opted-in downloads without opening Community", async () => {
  const automatic = { ...offer, id: "pacing", skill: { ...offer.skill, name: "Pacing", autoUpdate: true } };
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async url =>
    Response.json(String(url).includes("?skills") ? [offer, automatic] : { installed: pack }));
  await act(async () => root.render(<MemoryRouter><SkillUpdateNotices /></MemoryRouter>));
  expect(fetch.mock.calls.map(([url]) => url)).toEqual(["/api/pack-catalog/updates?skills=1", "/api/pack-catalog/pacing/update"]);
  expect(toast).toHaveBeenCalledWith("Community skill update available", expect.objectContaining({ description: "Openings" }));
  await act(async () => { window.dispatchEvent(new Event("online")); });
  expect(toast).toHaveBeenCalledTimes(1);
  act(() => useAuth.setState({ me: { ...me, viewOnly: true } }));
  fetch.mockClear();
  await act(async () => { window.dispatchEvent(new Event("online")); });
  expect(fetch).not.toHaveBeenCalled();
});

it("shows manual notices before a slow automatic update and only then records them", async () => {
  const automatic = { ...offer, id: "slow", skill: { ...offer.skill, autoUpdate: true } };
  const key = "ct:skill-update:ada:openings";
  const seen: (string | null)[] = [];
  toast.mockImplementationOnce(() => { seen.push(localStorage.getItem(key)); });
  let finish!: (response: Response) => void;
  vi.spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json([automatic, offer]))
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await act(async () => root.render(<MemoryRouter><SkillUpdateNotices /></MemoryRouter>));
  expect(seen).toEqual([null]);
  expect(localStorage.getItem(key)).toBe(offer.latest);
  await act(async () => { finish(Response.json({ installed: pack })); });
});

it("retries a failed automatic update on the next hourly check without asking for confirmation", async () => {
  vi.useFakeTimers();
  const automatic = { ...offer, skill: { ...offer.skill, autoUpdate: true } };
  const fetch = vi.spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json([automatic]))
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(Response.json([automatic]))
    .mockResolvedValueOnce(Response.json({ installed: pack }));
  await act(async () => root.render(<MemoryRouter><SkillUpdateNotices /></MemoryRouter>));
  expect(fetch).toHaveBeenCalledTimes(2);
  await act(async () => { await vi.advanceTimersByTimeAsync(60 * 60 * 1000); });
  expect(fetch).toHaveBeenCalledTimes(4);
  expect(toast).not.toHaveBeenCalled();
});
