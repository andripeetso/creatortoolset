// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { toast } from "sonner";
import { afterEach, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS, type ProvidersView } from "@contracts/providers";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useAuth } from "@/lib/auth";
import { clearLocalCache } from "@/lib/local-cache";
import SettingsPage from "./SettingsPage";

let root: Root;
const button = (name: string) => [...document.querySelectorAll("button")].find((el) => el.textContent?.trim() === name)!;
const account = (id: string) => document.querySelector<HTMLAnchorElement>(`a[href="/settings/providers/${id}"]`)!;
const computer = (id: string, online = true): ProvidersView["devices"][number] => ({
  id, name: id, online, owner: "sam", createdAt: 1,
  report: { at: 2, drivers: [{ driver: "codex", installed: true, signedIn: false }], homes: [] },
});

async function openSettings(path = "/settings/providers", { empty = false, member = false } = {}) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  document.documentElement.dataset.macThisMac = "1";
  useAuth.setState({ required: true, kind: "server", me: { username: "sam", role: member ? "team" : "admin", cloud: false, off: [] } });
  const instances = empty ? [] : [
    { id: "work", name: "Codex", device: "Studio" },
    { id: "other", name: "Other", device: "Studio" },
    { id: "edit", name: "Editing", device: "Laptop" },
    { id: "away", name: "Away", device: "Away" },
  ].map((i) => ({ ...i, enabled: true, driver: "codex" as const }));
  const view: ProvidersView = {
    devices: [computer("Studio"), computer("Laptop"), computer("Away", false)],
    workspace: member ? null : { editable: true, settings: { ...DEFAULT_SETTINGS, instances } }, own: null, using: "workspace",
    checks: { "workspace:work": { ok: true, at: 1, ms: 10 }, "workspace:other": { ok: true, at: 1, ms: 10 } },
    models: {}, limits: [], usage: [],
  };
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    calls.push(`${init?.method ?? "GET"} ${url}`);
    if (url === "/api/providers") return Response.json(view);
    if (url === "/api/providers/workspace" && init?.method === "PUT") {
      view.workspace!.settings = JSON.parse(String(init.body));
      return Response.json(view.workspace!.settings);
    }
    if (url === "/api/providers/workspace/work/models/refresh") {
      view.devices[0].report!.drivers[0].signedIn = true;
      return Response.json({ requestedRemote: true, models: [], modelInfo: [] });
    }
    if (url === "/api/providers/workspace/edit/models/refresh") return Response.json({ error: "No reply" }, { status: 503 });
    if (url === "/api/edit-steps") return Response.json({ steps: [], canAdd: false });
    if (url === "/api/my-keys") return Response.json([]);
    return Response.json({ local: false, rows: [] });
  });
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(
    <MemoryRouter initialEntries={[path]}>
      <TooltipProvider><SettingsPage onClose={() => {}} /></TooltipProvider>
    </MemoryRouter>,
  ));
  return { calls, view };
}

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  delete document.documentElement.dataset.macThisMac;
  clearLocalCache();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("shows the account directly and labels the active settings scope", async () => {
  await openSettings("/settings/assistant");
  expect(document.querySelector('nav a[href="/settings/account"]')?.textContent).toContain("sam");
  expect(document.querySelector(".settings-heading")?.textContent).toContain("Your account");
});

it("opens the exact provider on Return, restores focus on Back and saves a switch without opening the editor", async () => {
  const { view } = await openSettings("/settings/assistant");
  const search = document.querySelector<HTMLInputElement>('input[aria-label="Search settings"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "Codex");
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => void search.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  expect(document.querySelector<HTMLInputElement>('.mac-provider-detail input[aria-label="Name"]')?.value).toBe("Codex");
  await act(async () => document.querySelector<HTMLAnchorElement>(".mac-provider-detail a")!.click());
  expect(document.activeElement).toBe(account("work"));
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Use Other"]')!.click());
  expect(view.workspace!.settings.instances.find((i) => i.id === "other")?.enabled).toBe(false);
  expect(account("other")).toBeTruthy();
});

it("requests one report per online computer and shows fresh results even if another computer fails", async () => {
  const { calls } = await openSettings();
  const error = vi.spyOn(toast, "error");
  expect(account("work").textContent).toContain("Needs sign-in");
  calls.length = 0;
  await act(async () => button("Refresh status").click());
  expect(calls.filter((url) => url.includes("/api/providers"))).toEqual([
    "POST /api/providers/workspace/work/models/refresh",
    "POST /api/providers/workspace/edit/models/refresh",
    "GET /api/providers",
  ]);
  expect(account("work").textContent).not.toContain("Needs sign-in");
  expect(error).toHaveBeenCalledWith("No new report from Laptop.");
});

it("explains how to set up an unavailable job picker from an old link", async () => {
  await openSettings("/settings/providers#tool-ai", { empty: true });
  expect(document.body.textContent).toContain("Add a provider to choose which AI handles each job.");
  await act(async () => document.querySelector<HTMLAnchorElement>('[data-settings-row="tool-ai"] a')!.click());
  expect(button("Add provider")).toBeTruthy();
});

it("explains the missing usage tab to a member without their own provider", async () => {
  await openSettings("/settings/providers#your-plan", { member: true });
  expect(document.body.textContent).toContain("Add a provider to see your plan and usage.");
  expect(document.querySelector('[data-settings-row="your-plan"] a')?.getAttribute("href")).toBe("/settings/providers");
});

it("offers only one way back to the list for a removed provider", async () => {
  await openSettings("/settings/providers/removed");
  expect(document.body.textContent).toContain("Provider not found");
  expect(document.querySelectorAll('.mac-provider-detail a[href="/settings/providers"]')).toHaveLength(1);
});
