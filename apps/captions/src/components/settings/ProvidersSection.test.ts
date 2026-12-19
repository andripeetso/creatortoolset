// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProviderInstance, ProvidersView } from "@contracts/providers";
import { clearUpdates } from "./provider-updates";
import { useAuth } from "@/lib/auth";
import { clearLocalCache, putCached } from "@/lib/local-cache";
import { formatInstallProgress, ProvidersSection, shortVersion } from "./ProvidersSection";

describe("formatInstallProgress", () => {
  it("formats downloading, unpacking, verifying, and fallback phases", () => {
    expect(formatInstallProgress(null)).toBe("Installing…");
    expect(formatInstallProgress({ done: 0, total: 0 })).toBe("Installing…");
    expect(formatInstallProgress({ done: 42, total: 100, phase: "downloading" })).toBe("Downloading 42%");
    expect(formatInstallProgress({ done: 100, total: 100, phase: "downloading" })).toBe("Unpacking…");
    expect(formatInstallProgress({ done: 100, total: 100, phase: "extracting" })).toBe("Unpacking…");
    expect(formatInstallProgress({ done: 100, total: 100, phase: "checking" })).toBe("Verifying…");
  });
});

describe("shortVersion", () => {
  it("keeps the number a person reads from what each tool prints", () => {
    expect(shortVersion("2.1.321 (Claude Code)")).toBe("2.1.321");
    expect(shortVersion("codex-cli 0.39.0")).toBe("0.39.0");
    expect(shortVersion("grok 1.0.4 (d846eb93d94d)")).toBe("1.0.4");
    expect(shortVersion("1.18.31")).toBe("1.18.31");
  });
});

describe("/settings/providers?add=1 (the address of the Add provider dialog)", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  let root: Root | undefined;
  let search = "";
  let writes: string[] = [];
  const Where = () => ((search = useLocation().search), null);
  const mac = { id: "d1", owner: "sam", name: "Sam's Mac", createdAt: 0, lastSeen: 0, online: true, report: { at: 1, drivers: [], homes: [] } };

  /** Opens the address as `sam` with these computers; an admin edits the team's set, a member with no set of their own only reads. */
  async function follow(role: "admin" | "team", devices: unknown[]) {
    const view = { workspace: { settings: { instances: [], default: { instance: "" }, jobs: {} }, editable: role === "admin" }, own: null, using: "none", devices, checks: {}, models: {}, usage: [], limits: [] } as unknown as ProvidersView;
    writes = [];
    useAuth.setState({ required: true, me: { username: "sam", role, cloud: false, off: [] } });
    putCached("sam", "/api/providers", view);
    putCached("sam", "/api/setup/ai", { local: false, rows: [] });
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (init?.method && init.method !== "GET") writes.push(`${init.method} ${url}`);
      // the Plan row reads the setup answer
      const setup = { tools: null, plan: null, detected: null, done: true, have: [], mcpTo: [] };
      const body = String(url) === "/api/providers" ? view : String(url) === "/api/setup/ai" ? { local: false, rows: [] } : String(url) === "/api/setup" ? setup : { drivers: [] };
      return new Response(JSON.stringify(body), { status: 200 });
    });
    root = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => {
      root!.render(createElement(MemoryRouter, { initialEntries: ["/settings/providers?add=1"] }, createElement(ProvidersSection, {}), createElement(Where)));
      await new Promise((done) => setTimeout(done, 0));
    });
  }
  const dialog = () => document.body.querySelector('[role="dialog"]')?.textContent ?? "";

  afterEach(() => {
    act(() => root?.unmount());
    clearUpdates();
    delete document.documentElement.dataset.macThisMac;
    delete document.documentElement.dataset.macDevice;
    document.body.innerHTML = "";
    clearLocalCache();
    vi.unstubAllGlobals();
  });

  it("opens Add provider on the computer, drops the parameter and adds nothing by itself", async () => {
    await follow("admin", [mac]);
    expect(dialog()).toContain("Add provider");
    expect(search).toBe("");
    expect(writes).toEqual([]);
  });

  it("with no computer shows the page as it is and stays on it", async () => {
    await follow("admin", []);
    expect(document.body.textContent).toContain("Needs a computer");
    expect(dialog()).toBe("");
    expect(search).toBe("");
  });

  it("opens nothing for a member who only has the team budget", async () => {
    await follow("team", [mac]);
    expect(dialog()).toBe("");
    expect(search).toBe("");
  });

  async function openSettings(role: "team" | "admin", overrides: object, respond: (url: string, init?: RequestInit) => Promise<Response | undefined>) {
    const view = {
      workspace: null, own: null, using: "none", checks: {}, models: {}, usage: [], limits: [],
      devices: [{ ...mac, report: { ...mac.report, drivers: [{ driver: "codex", installed: true, signedIn: false }] } }],
      ...overrides,
    };
    const setup = { local: true, rows: [] };
    const catalog = { drivers: [{ id: "codex", label: "Codex", featured: true, runs: true, devices: [] }] };
    useAuth.setState({ required: true, me: { username: "sam", role, cloud: false, off: [] }, kind: "mac" });
    putCached("sam", "/api/providers", view);
    putCached("sam", "/api/setup/ai", setup);
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) =>
      await respond(url, init) ?? Response.json(url === "/api/providers" ? view : url === "/api/setup/ai" ? setup :
        url === "/api/providers/drivers" ? catalog : { tools: null, plan: null, detected: null, done: true, have: [], mcpTo: [] }));
    root = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => {
      root!.render(createElement(MemoryRouter, { initialEntries: ["/settings/providers"] }, createElement(ProvidersSection, {})));
    });
    return view;
  }

  const clickButton = (text: string) => act(async () => {
    Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.trim() === text || (text === "Codex" && b.textContent?.includes(text)))!.click();
  });

  const typeIn = (label: string, value: string) => act(async () => {
    const input = document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
    input.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });

  it("keeps a member's first Add and sign in open through the save, then signs in once", async () => {
    let finish!: () => void;
    const saving = new Promise<void>((resolve) => { finish = resolve; });
    const login = vi.fn();
    const view = await openSettings("team", {}, async (url, init) => {
      if (url === "/api/providers/own") {
        await saving;
        return Response.json({ ...view, own: JSON.parse(String(init?.body)), using: "own" });
      }
      if (url === "/api/setup/ai/signin") {
        login(JSON.parse(String(init?.body)));
        return Response.json({ ok: true });
      }
    });
    for (const step of ["Add provider", "Codex", "Next", "Next", "Add and sign in"]) await clickButton(step);
    expect(dialog()).toContain("Saving");
    expect(login).not.toHaveBeenCalled();
    await act(async () => { finish(); });
    expect(dialog()).toBe("");
    expect(login).toHaveBeenCalledExactlyOnceWith({ id: "codex" });
  });

  it("rechecks the selected sign-in on return even when the default account was already signed in", async () => {
    const inst = { id: "work", driver: "codex", name: "Work", enabled: true, device: mac.id, home: "/Users/me/.codex-work" };
    const settings = { instances: [inst], default: { instance: inst.id, model: "work-model", effort: "high" }, jobs: {} };
    const calls: string[] = [];
    await openSettings("admin", {
      workspace: { settings, editable: true }, using: "workspace",
      devices: [{ ...mac, report: { at: Date.now(), drivers: [{ driver: "codex", installed: true, signedIn: true }], homes: [] } }],
      checks: { "workspace:work": { at: Date.now(), ok: false, model: "work-model", error: "Not signed in", ms: 1 } },
    }, async (url, init) => {
      if (url === "/api/setup/ai/signin") {
        calls.push(JSON.parse(String(init?.body)).home);
        return Response.json({ ok: true });
      }
      if (url.endsWith("/check")) {
        calls.push(url);
        return Response.json({ at: Date.now(), model: "work-model", ok: true, ms: 10 });
      }
    });
    await clickButton("Sign in");
    expect(calls).toEqual([inst.home]);
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(calls).toEqual([inst.home, "/api/providers/workspace/work/check"]);
    expect(document.querySelector(".provider-editor")?.textContent).not.toContain("Needs sign-in");
  });

  it("tests each enabled login in order, keeps going after a failure and skips offline computers", async () => {
    const first = { id: "one", driver: "codex", name: "First", enabled: true, device: mac.id, model: "" };
    const offline = { ...mac, id: "d2", name: "Other", online: false };
    const instances = [first, { ...first, id: "off", enabled: false }, { ...first, id: "two", name: "Second" }, { ...first, id: "away", device: offline.id }];
    const own = { instances, default: { instance: first.id, model: "", effort: "high" }, jobs: {} };
    const calls: string[] = [];
    let finish!: () => void;
    const report = { ...mac.report, drivers: [{ driver: "codex", installed: true, signedIn: false }] };
    await openSettings("team", { own, using: "own", devices: [{ ...mac, report }, offline] }, async (url) => {
      if (!url.endsWith("/check")) return;
      calls.push(url);
      if (url.includes("/one/")) {
        await new Promise<void>((done) => { finish = done; });
        return Response.json({ ok: false, ms: 40, at: Date.now(), error: "Authentication required", model: "" });
      }
      return Response.json({ ok: true, ms: 40, at: Date.now(), model: "" });
    });
    await clickButton("Test all");
    expect(calls).toEqual(["/api/providers/sam/one/check"]);
    expect(document.body.textContent).toContain("Testing First");
    expect(Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.includes("Test all"))?.disabled).toBe(true);
    await act(async () => finish());
    expect(calls).toEqual(["/api/providers/sam/one/check", "/api/providers/sam/two/check"]);
    expect(document.body.textContent).toContain("1 passed · 1 failed · 1 skipped");
    expect(document.body.textContent).toContain("First · Authentication required");
  });

  it.each([true, false])("updates each program once on this Mac, without touching custom or remote programs (local server %s)", async (local) => {
    document.documentElement.dataset.macThisMac = "1";
    document.documentElement.dataset.macDevice = mac.id;
    const first = { id: "one", driver: "codex", name: "First", enabled: true, device: mac.id };
    const instances = [first, { ...first, id: "two" }, { ...first, id: "other", driver: "opencode" },
      { ...first, id: "custom", driver: "claude", binaryPath: "/custom/claude" }, { ...first, id: "away", device: "d2", driver: "gemini" }];
    const own = { instances, default: { instance: first.id, model: "", effort: "high" }, jobs: {} };
    const report = { ...mac.report, drivers: ["codex", "opencode", "claude", "gemini"].map((driver) => ({ driver, installed: true, signedIn: false })) };
    const calls: string[] = [];
    const refreshed: string[] = [];
    const outcomes: string[] = [];
    let retry = false;
    const answer = (id: string) => id === "codex" && !retry ? { ok: false, message: "Retry later", problem: "Retry later" }
      : { ok: true, manager: "Homebrew", before: "0.1.0", after: "0.2.0" };
    vi.stubGlobal("webkit", { messageHandlers: { thisMac: { postMessage: async (ask: string) => {
      if (ask === "ai-install-progress") return { done: 0, total: 0, canUpdate: !local };
      calls.push(ask);
      return answer(ask.split(":")[1]!);
    } } } });
    await openSettings("team", { own, using: "own", devices: [{ ...mac, report }, { ...mac, id: "d2", name: "Other", report }] }, async (url, init) => {
      if (url === "/api/setup/ai") return Response.json({ local, rows: [] });
      if (url.endsWith("/models/refresh")) { refreshed.push(url); return Response.json({ models: [] }); }
      if (url.endsWith("/provider-update")) { outcomes.push(JSON.parse(String(init?.body)).outcome); return new Response(null, { status: 204 }); }
      if (init?.method !== "POST") return;
      const id = JSON.parse(String(init.body)).id;
      calls.push(`${url}:${id}`);
      return Response.json(answer(id));
    });
    await clickButton("Update all");
    const prefix = local ? "/api/setup/ai/update" : "ai-update";
    expect(calls).toEqual([`${prefix}:codex`, `${prefix}:opencode`]);
    expect(document.body.textContent).toContain("1 up to date · 1 failed");
    expect(document.body.textContent).toContain("Codex · Retry later");
    expect(document.body.textContent).toContain("Homebrew · 0.1.0 → 0.2.0");
    expect(refreshed).toEqual(["/api/providers/sam/other/models/refresh"]);
    expect(outcomes).toEqual(["started", "updater", "started", "updated"]);
    retry = true;
    await clickButton("Retry failed");
    expect(calls).toEqual([`${prefix}:codex`, `${prefix}:opencode`, `${prefix}:codex`]);
    expect(refreshed.slice(1)).toEqual(["/api/providers/sam/one/models/refresh", "/api/providers/sam/two/models/refresh"]);
    expect(document.body.textContent).not.toContain("Retry failed");
  });

  it("tests distinct job selections once and keeps the default status", async () => {
    const inst = { id: "one", driver: "codex", name: "First", enabled: true, device: mac.id };
    const main = { instance: inst.id, model: "main", effort: "high" };
    const editor = { ...main, model: "video" };
    // Removing a key leaves the switch saved. Both jobs now use the Mac again.
    const own = { instances: [inst], default: main, jobs: { notes: main, editor, library: editor }, keyJobs: ["editor", "library"] };
    const calls: string[] = [];
    await openSettings("team", { own, using: "own" }, async (url) => {
      if (!url.includes("/check")) return;
      calls.push(url);
      return Response.json(url.includes("?job=") ? { ok: false, model: "video", error: "Unavailable", ms: 5, at: 5 }
        : { ok: true, model: "main", ms: 5, at: 5 });
    });
    await clickButton("Test all");
    expect(calls).toEqual(["/api/providers/sam/one/check", "/api/providers/sam/one/check?job=editor"]);
    expect(document.body.textContent).toContain("Editor · video · Unavailable");
    expect(document.body.textContent).toContain("1 passed · 1 failed");
  });

  it("keeps updating across closing and reopening Settings and names the containing app", async () => {
    document.documentElement.dataset.macThisMac = "1";
    document.documentElement.dataset.macDevice = mac.id;
    const inst = { id: "one", driver: "codex", name: "One", enabled: true, device: mac.id };
    const own = { instances: [inst], default: { instance: inst.id, model: "", effort: "high" }, jobs: {} };
    let finish!: () => void;
    const pause = new Promise<void>((resolve) => { finish = resolve; });
    const calls: string[] = [];
    vi.stubGlobal("webkit", { messageHandlers: { thisMac: { postMessage: async (ask: string) => {
      if (ask === "ai-install-progress") return { done: 0, total: 0, canUpdate: true };
      calls.push(ask);
      await pause;
      return { ok: true, manager: "App", skipped: "Tiny.app", message: "Update Tiny.app" };
    } } } });
    const open = () => openSettings("team", { own, using: "own" }, async () => undefined);
    await open();
    await clickButton("Update all");
    act(() => root?.unmount());
    await open();
    expect(document.body.textContent).toContain("Updating");
    await act(async () => finish());
    expect(calls).toEqual(["ai-update:codex"]);
    expect(document.body.textContent).toContain("1 skipped");
    expect(document.body.textContent).toContain("Tiny.app");
    expect(document.body.textContent).not.toContain("1 failed");
  });

  it("separates a reachable login at its plan limit from passing tests and connection failures", async () => {
    const inst = { id: "codex", driver: "codex", name: "Codex", enabled: true, device: mac.id };
    const settings = { instances: [inst], default: { instance: inst.id, model: "one", effort: "high" }, jobs: {} };
    await openSettings("admin", { workspace: { settings, editable: true }, using: "workspace" }, async (url) => {
      if (url.endsWith("/check")) return Response.json({ ok: true, ms: 35, at: Date.now(), model: "one", note: "Weekly limit reached" });
    });
    await clickButton("Test all");
    expect(document.body.textContent).toContain("0 passed · 1 at limit · Codex · Weekly limit reached");
  });

  it("offers a manual test for a custom command missing from the built-in tool report", async () => {
    const inst = { id: "custom", driver: "acp", name: "Agent", enabled: true, device: mac.id, acp: { command: "agent", args: [] } };
    const settings = { instances: [inst], default: { instance: inst.id, model: "", effort: "high" }, jobs: {} };
    const tests: string[] = [];
    await openSettings("admin", { workspace: { settings, editable: true }, using: "workspace" }, async (url) => {
      if (url.endsWith("/check")) {
        tests.push(url);
        return Response.json({ at: Date.now(), model: "", ok: true, ms: 10 });
      }
    });
    expect(document.querySelector(".provider-editor")?.textContent).not.toContain("Not installed");
    expect(tests).toEqual([]);
    await clickButton("Test");
    expect(tests).toEqual(["/api/providers/workspace/custom/check"]);
  });

  it("ignores a late test result after the program changes", async () => {
    const inst = { id: "work", driver: "opencode", name: "Work", enabled: true, device: mac.id, binaryPath: "/opt/bin/one" };
    const settings = { instances: [inst], default: { instance: inst.id, model: "m", effort: "high" }, jobs: {} };
    let finish!: (reply: Response) => void;
    const reply = new Promise<Response>((resolve) => { finish = resolve; });
    let saved = settings;
    const view = { workspace: { settings, editable: true }, using: "workspace",
      devices: [{ ...mac, report: { at: 1, drivers: [{ driver: inst.driver, installed: true }], homes: [] } }],
      checks: { "workspace:work": { at: 2, ok: true, model: "m", ms: 1 } }, models: { "workspace:work": ["m"] } };
    await openSettings("admin", view, async (url, init) => {
      if (url.endsWith("/check")) return reply;
      if (url === "/api/providers/workspace" && init?.method === "PUT") {
        saved = JSON.parse(String(init.body));
        return Response.json(saved);
      }
      if (url === "/api/providers") return Response.json({ ...view, workspace: { settings: saved, editable: true }, checks: {}, usage: [], limits: [] });
    });
    await clickButton("Test");
    expect(document.body.textContent).toContain("Testing…");
    await clickButton("Advanced");
    await typeIn("Program", "/opt/bin/two");
    await act(async () => { document.querySelector<HTMLInputElement>('input[aria-label="Program"]')!.blur(); });
    expect(saved.instances[0]?.binaryPath).toBe("/opt/bin/two");
    await act(async () => { finish(Response.json({ at: 3, ok: false, model: "m", ms: 1, error: "Old program failed" })); });
    expect(document.body.textContent).not.toContain("Old program failed");
  });

  it("merges a slow install's add into the latest provider set instead of overwriting a provider added meanwhile", async () => {
    const dev = {
      ...mac,
      report: {
        at: 1,
        drivers: [
          { driver: "antigravity", installed: false },
          { driver: "codex", installed: true },
        ],
        homes: [],
      },
    };
    let saved = { instances: [] as Array<{ id: string; driver: string }>, default: { instance: "", model: "", effort: "xhigh" }, jobs: {} };
    const view = () =>
      ({ workspace: { settings: saved, editable: true }, own: null, using: "workspace", devices: [dev], checks: {}, models: {}, usage: [], limits: [] }) as unknown as ProvidersView;
    const puts: Array<Array<{ id: string; driver: string }>> = [];
    let finishInstall!: () => void;
    const installDone = new Promise<void>((r) => (finishInstall = r));

    useAuth.setState({ required: true, me: { username: "sam", role: "admin", cloud: false, off: [] }, kind: "mac" });
    putCached("sam", "/api/providers", view());
    putCached("sam", "/api/setup/ai", { local: true, rows: [] });
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (u === "/api/setup/ai/install") {
        await installDone;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (u === "/api/providers/workspace" && init?.method === "PUT") {
        saved = JSON.parse(String(init.body));
        puts.push(saved.instances);
        return new Response(JSON.stringify(saved), { status: 200 });
      }
      const catalog = {
        drivers: [
          { id: "antigravity", label: "Antigravity", featured: true, runs: true, devices: [] },
          { id: "codex", label: "Codex", featured: true, runs: true, devices: [] },
        ],
      };
      const setup = { tools: null, plan: null, detected: null, done: true, have: [], mcpTo: [] };
      const body = u === "/api/providers" ? view() : u === "/api/setup/ai" ? { local: true, rows: [] } : u === "/api/setup/ai/progress" ? { done: 50, total: 100 } : u === "/api/setup" ? setup : catalog;
      return new Response(JSON.stringify(body), { status: 200 });
    });

    root = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => {
      root!.render(createElement(MemoryRouter, { initialEntries: ["/settings/providers?add=1"] }, createElement(ProvidersSection, {})));
      await new Promise((done) => setTimeout(done, 0));
    });

    const dlg = () => document.body.querySelector('[role="dialog"]')!;
    const button = (text: string) => Array.from(dlg().querySelectorAll("button")).find((b) => b.textContent?.trim() === text);
    const tile = (text: string) => Array.from(dlg().querySelectorAll("button")).find((b) => b.textContent?.includes(text));

    const click = async (text: string) => act(async () => { button(text)!.click(); });
    // start installing Antigravity (held open)
    await act(async () => {
      tile("Antigravity")!.click();
    });
    await click("Next");
    await click("Next");
    await click("Install and add");

    // while Antigravity is installing, switch to Codex and add it
    await click("Provider");
    await act(async () => {
      tile("Codex")!.click();
    });
    await click("Next");
    await click("Next");
    await act(async () => {
      button("Add provider")!.click();
      await new Promise((done) => setTimeout(done, 0));
    });
    expect(puts).toHaveLength(1);
    expect(puts[0]!.map((i) => i.driver)).toEqual(["codex"]);

    // now Antigravity finishes installing and saves: both Codex and Antigravity must remain
    await act(async () => {
      finishInstall();
      await new Promise((done) => setTimeout(done, 0));
    });
    expect(puts).toHaveLength(2);
    expect(puts[1]!.map((i) => i.driver)).toEqual(["codex", "antigravity"]);
  });

  async function renderWork(view: { workspace: { settings: unknown } }) {
    useAuth.setState({ required: true, me: { username: "sam", role: "admin", cloud: false, off: [] } });
    putCached("sam", "/api/providers", view);
    putCached("sam", "/api/setup/ai", { local: false, rows: [] });
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (url === "/api/providers/workspace" && init?.method === "PUT") {
        view.workspace.settings = JSON.parse(String(init.body));
        return Response.json(view.workspace.settings);
      }
      return Response.json(url === "/api/providers" ? view : { local: false, rows: [], drivers: [] });
    });
    root = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => {
      root!.render(createElement(MemoryRouter, {}, createElement(ProvidersSection, { sub: "work" })));
    });
  }

  it("can reorder a full catalog and replace a favorite at the limit", async () => {
    const models = Array.from({ length: 200 }, (_, i) => `m${i}`);
    const work: ProviderInstance = {
      id: "work", driver: "opencode", name: "Work", enabled: true, device: mac.id,
      customModels: ["custom"], favoriteModels: models.slice(0, 50),
    };
    const settings = { instances: [work], default: { instance: "work", model: "m0", effort: "high" }, jobs: {} };
    const view = {
      workspace: { settings, editable: true }, own: null, using: "workspace",
      devices: [{ ...mac, report: { at: 1, drivers: [{ driver: work.driver, installed: true }], homes: [] } }],
      checks: { "workspace:work": { ok: true, at: 2, ms: 1, model: "m0" } },
      models: { "workspace:work": [...models, "custom"] }, usage: [], limits: [],
    };
    await renderWork(view);
    const button = (label: string) => document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
    const saved = () => view.workspace.settings.instances[0]!;
    await act(async () => { button("Move m0 down").click(); });
    expect(saved().modelOrder).toHaveLength(201);
    expect(saved().modelOrder?.slice(0, 2)).toEqual(["m1", "m0"]);
    await typeIn("Filter models", "0"); // keep both m0 and m50 in view for the star changes
    expect(button("Favorite m50").disabled).toBe(true);
    await act(async () => { button("Remove m0 from favorites").click(); });
    expect(button("Favorite m50").disabled).toBe(false);
    await act(async () => { button("Favorite m50").click(); });
    expect(saved().favoriteModels).toEqual(models.slice(1, 51));
  });

  it("clears the provider's mode when the default picker returns to Default", async () => {
    const work = { id: "work", driver: "opencode", name: "Work", enabled: true, device: mac.id, mode: "plan" };
    const settings = { instances: [work], default: { instance: "work", model: "first", effort: "high", mode: "plan" }, jobs: {} };
    const view = {
      workspace: { settings, editable: true }, own: null, using: "workspace",
      devices: [{ ...mac, report: { at: 1, drivers: [{ driver: work.driver, installed: true }], homes: [] } }],
      checks: { "workspace:work": { ok: true, at: 2, ms: 1, model: "first" } },
      models: { "workspace:work": ["first"] },
      modelInfo: { "workspace:work": [{ id: "first", modes: [{ id: "plan", label: "Plan" }] }] },
      usage: [], limits: [],
    };
    await renderWork(view);
    await act(async () => { document.querySelector<HTMLButtonElement>('button[aria-label="Default: AI provider"]')!.click(); });
    const reset = Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.trim() === "Default" && b.parentElement?.textContent?.includes("Mode"))!;
    await act(async () => { reset.click(); });
    expect(view.workspace.settings.default.mode).toBeUndefined();
    expect(view.workspace.settings.instances[0]!.mode).toBeUndefined();
  });

  it("edits the selected login independently of the default and only shows a check for its tested model", async () => {
    const primary = { id: "personal", driver: "codex", name: "Personal", enabled: true, device: mac.id };
    const work = { ...primary, id: "work", name: "Work", home: "/Users/me/.codex-work", model: "first", effort: "high" };
    const settings = { instances: [primary, work], default: { instance: "personal", model: "other", effort: "medium" }, jobs: {} };
    const view = {
      workspace: { settings, editable: true }, own: null, using: "workspace",
      devices: [{ ...mac, report: { at: 1, drivers: [{ driver: "codex", installed: true, signedIn: false }], homes: [] } }],
      checks: { "workspace:work": { ok: false, at: 2, ms: 0, model: "first", error: "First model failed" } },
      models: { "workspace:work": ["first", "second"] },
      modelInfo: { "workspace:work": [{ id: "second", name: "Second model", efforts: ["low"] }] },
      usage: [], limits: [],
    };
    await renderWork(view);
    const editor = document.querySelector(".provider-editor")!;
    expect(document.querySelector('a[aria-current="page"]')?.getAttribute("aria-label")).toBe("Select Work");
    expect(editor.textContent).toContain("First model failed");
    expect(editor.textContent).not.toContain("Needs sign-in");
    const pick = editor.querySelector<HTMLButtonElement>('button[aria-label="Use model Second model"]')!;
    await act(async () => { pick.click(); });
    expect(view.workspace.settings.default.instance).toBe("personal");
    expect(view.workspace.settings.instances[1]).toMatchObject({ model: "second", effort: "recommended" });
    expect(editor.textContent).not.toContain("Test failed");
    expect(editor.textContent).toContain("Not tested");
    expect(pick.getAttribute("aria-pressed")).toBe("true");
    const makeDefault = Array.from(editor.querySelectorAll("button")).find((b) => b.textContent === "Make default")!;
    await act(async () => { makeDefault.click(); });
    expect(view.workspace.settings.default).toMatchObject({ instance: "work", model: "second", effort: "recommended" });
  });

  it("falls back to workspace Server providers for an admin whose own provider list is empty", async () => {
    const view = {
      workspace: {
        settings: {
          instances: [{ id: "ws_claude", driver: "claude", name: "Server Claude", enabled: true, device: mac.id }],
          default: { instance: "ws_claude", model: "claude-opus-5-5", effort: "xhigh" },
          jobs: {},
        },
        editable: true,
      },
      own: { instances: [], default: { instance: "", model: "", effort: "xhigh" }, jobs: {} },
      using: "workspace",
      devices: [mac],
      checks: {},
      models: {},
      usage: [],
      limits: [],
    } as unknown as ProvidersView;
    useAuth.setState({ required: true, me: { username: "sam", role: "admin", cloud: false, off: [] } });
    putCached("sam", "/api/providers", view);
    putCached("sam", "/api/setup/ai", { local: false, rows: [] });
    vi.stubGlobal("fetch", async (url: string) => {
      const setup = { tools: null, plan: null, detected: null, done: true, have: [], mcpTo: [] };
      const body = String(url) === "/api/providers" ? view : String(url) === "/api/setup/ai" ? { local: false, rows: [] } : String(url) === "/api/setup" ? setup : { drivers: [] };
      return new Response(JSON.stringify(body), { status: 200 });
    });
    root = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => {
      root!.render(createElement(MemoryRouter, { initialEntries: ["/settings/providers"] }, createElement(ProvidersSection, {})));
      await new Promise((done) => setTimeout(done, 0));
    });
    expect(document.body.textContent).toContain("Server Claude");
    const defaultPicker = document.body.querySelector('button[aria-label="Default: AI provider"]');
    expect(defaultPicker).not.toBeNull();
    expect(defaultPicker?.textContent).toContain("Claude Opus 5.5");
    expect(defaultPicker?.querySelector("svg")).not.toBeNull();
  });
});
