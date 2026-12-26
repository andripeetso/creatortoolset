// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAuth } from "@/lib/auth";
import type { ConnectorsView } from "@/lib/connectors";
import { useWorkspace } from "@/lib/workspace";
import { ConnectorsSection } from "./ConnectorsSection";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), dismiss: vi.fn() }) }));

let root: Root;
let view: ConnectorsView;
let writes: { url: string; method: string; body?: unknown }[];
const url = "https://signin.test/start/once";
const writeText = vi.fn();
const page = { platform: "facebook" as const, platformId: "page", handle: "tinyacrobatics", name: "Tiny Acrobatics" };
const render = () => act(async () => {
  root.render(<MemoryRouter><ConnectorsSection projectId="new" back="/?setup=social" /></MemoryRouter>);
});
const click = async (name: string) => {
  const button = Array.from(document.querySelectorAll("button")).find((b) => (b.getAttribute("aria-label") || b.textContent) === name);
  expect(button, name).toBeTruthy();
  await act(async () => button!.click());
};

beforeEach(() => {
  useAuth.setState({ me: { username: "ana", role: "admin", cloud: false, off: [] } });
  useWorkspace.setState({ currentProjectId: "new", projects: [{ id: "old", name: "Original" }, { id: "new", name: "Studio" }] as ReturnType<typeof useWorkspace.getState>["projects"] });
  view = {
    logins: { meta: true, google: true, tiktok: true }, apify: { configured: true, valid: true }, instagram: [], extras: { sessions: [] },
    accounts: [], elsewhere: [{ ...page, key: "facebook:page", projectId: "old" }],
  };
  writes = [];
  writeText.mockReset().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    if (path === "/api/connectors?projectId=new&manage=1" || path === "/api/connectors?projectId=new&all=1") return Response.json(view);
    writes.push({ url: path, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return Response.json({ url });
  });
  root = createRoot(document.body.appendChild(document.createElement("div")));
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

it("uses the row's workspace for a copied link in All workspaces", async () => {
  view.accounts = [{ ...page, key: "facebook:page", via: "apify", connectedAt: 1, projectId: "old" }];
  await act(async () => root.render(<MemoryRouter><ConnectorsSection /></MemoryRouter>));
  expect(document.body.textContent).toContain("Original");
  await click("Copy sign-in link");
  expect(writes[0]?.url).toContain("projectId=old&platform=facebook");
});

it("distinguishes an old Page login from verified publishing access", async () => {
  view.accounts = [{ ...page, key: "facebook:page", via: "login", connectedAt: 1, projectId: "new", loginStatus: "connected" }];
  await render();
  expect(document.body.textContent).toContain("Publishing permission unverified");
  expect(document.body.textContent).toContain("Sign in again");
});

it.each(["facebook", "instagram"] as const)("offers a new sign-in for an already connected %s account in its own workspace", async (platform) => {
  const key = platform + ":page";
  view.accounts = [{ ...page, platform, key, via: "login", connectedAt: 1, projectId: "old", loginStatus: "connected", publishingPermission: "missing" }];
  await act(async () => root.render(<MemoryRouter><ConnectorsSection /></MemoryRouter>));
  expect(document.body.textContent).toContain("No publishing permission");
  const link = document.querySelector<HTMLAnchorElement>('a[href*="/login/meta"]')!;
  expect(link.textContent).toBe("Sign in again");
  expect(new URL(link.href).searchParams.get("projectId")).toBe("old");
  expect(new URL(link.href).searchParams.get("reconnect")).toBe(key);
  await click("Copy sign-in link");
  expect(writes[0]?.url).toBe(link.getAttribute("href"));
});

it("offers a Page from another workspace before sign-in and only moves the chosen Page", async () => {
  await render();
  await click("Add Facebook");
  expect(document.body.textContent).toContain("Connected to Original");
  expect(document.body.textContent).toContain("Move to Studio");
  expect(writes).toEqual([]);
  await click("Move Tiny Acrobatics to Studio");
  expect(writes).toEqual([{ url: "/api/connectors/accounts/facebook%3Apage", method: "PATCH", body: { projectId: "new", moveFrom: "old" } }]);
});

it("shows both workspaces and lets the person retry or explicitly move an existing Page after sign-in", async () => {
  view.choose = { id: "pick", platform: "facebook", projectId: "new", options: [page, { ...page, platformId: "other", name: "Other Page" }] };
  await render();
  expect(document.body.textContent).toContain("Choose a Page");
  expect(document.body.textContent).toContain("Connected to Original");
  expect(document.body.textContent).toContain("Sign in again");
  expect(document.querySelector('[aria-label="Add Other Page"]')).toBeTruthy();
  await click("Copy sign-in link");
  expect(writeText).toHaveBeenCalledWith(url);
  expect(writes[0].url).toContain("platform=facebook");
  await click("Move Tiny Acrobatics to Studio");
  expect(writes[1]).toEqual({ url: "/api/connectors/choose?choice=pick&projectId=new", method: "POST", body: { key: "facebook:page", moveFrom: "old" } });
});

it.each([["YouTube", "google"], ["Instagram", "meta"], ["Facebook", "meta"], ["TikTok", "tiktok"]])("copies the %s sign-in for the original workspace without navigating", async (label, kind) => {
  await render();
  await click("Add " + label);
  await click("Copy sign-in link");
  expect(writes).toEqual([{ method: "POST", url: `/api/connectors/login/${kind}?projectId=new&platform=${label.toLowerCase()}&back=%2F%3Fsetup%3Dsocial` }]);
  expect(writeText).toHaveBeenCalledWith(url);
});

it("keeps the link selectable when clipboard access is refused", async () => {
  writeText.mockRejectedValue(new Error("denied"));
  await render();
  await click("Add Facebook");
  await click("Copy sign-in link");
  expect(document.querySelector<HTMLInputElement>('[aria-label="Sign-in link"]')?.value).toBe(url);
});
