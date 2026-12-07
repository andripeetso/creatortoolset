// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// A server that asks for a sign-in: a plain browser gets the sign-in form too, and a share link needs none (AGENTS.md,
// "The browser is for viewing").

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { AuthGate } = await import("./AuthGate");

let root: Root;
let host: HTMLElement;
beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) =>
      Response.json(
        url.startsWith("/api/auth/check")
          ? { required: true, authed: false, user: null, kind: "server", viewedBy: null, mustLink: null }
          : { apple: false, google: true, github: false, password: true },
      ),
    ),
  );
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  delete document.documentElement.dataset.macThisMac;
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const open = async (path: string) => {
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={[path]}>
        <AuthGate>
          <p>tool pages</p>
        </AuthGate>
      </MemoryRouter>,
    );
  });
  await act(async () => void (await new Promise((r) => setTimeout(r, 0))));
  return host.textContent ?? "";
};

it("gives a plain browser the sign-in form and an Open in Creator Toolset link for the route", async () => {
  const text = await open("/review/11111111-2222-3333-4444-555555555555?v=2");
  expect(text).toContain("Continue with Google");
  expect(text).toContain("Use a password instead");
  expect(text).toContain("Open in Creator Toolset");
  expect(text).not.toContain("tool pages");
  const appLink = [...host.querySelectorAll("a")].find((a) => a.textContent?.includes("Open in Creator Toolset"));
  expect(appLink?.getAttribute("href")).toBe(
    `creatortoolset://open?link=${encodeURIComponent(`${window.location.origin}/review/11111111-2222-3333-4444-555555555555?v=2`)}`,
  );
});

it("hides Open in Creator Toolset inside the Mac app", async () => {
  document.documentElement.dataset.macThisMac = "1";
  expect(await open("/review/11111111-2222-3333-4444-555555555555")).not.toContain("Open in Creator Toolset");
});

it("hides Open in Creator Toolset during AI app sign-in", async () => {
  expect(await open("/?next=%2Foauth%2Fauthorize%3Fclient_id%3Dabc")).not.toContain("Open in Creator Toolset");
});

it("auto-opens in Creator Toolset once remembered in this browser, and clears on browser sign-in", async () => {
  const assign = vi.spyOn(window.location, "assign").mockImplementation(() => {});
  localStorage.setItem("ct-open-in-app", "1");
  await open("/review/11111111-2222-3333-4444-555555555555");
  expect(assign).toHaveBeenCalledTimes(1);
  expect(assign).toHaveBeenCalledWith(
    `creatortoolset://open?link=${encodeURIComponent(`${window.location.origin}/review/11111111-2222-3333-4444-555555555555`)}`,
  );
  // choosing a browser sign-in button clears the auto-open flag
  const google = [...host.querySelectorAll("a")].find((a) => a.textContent?.includes("Continue with Google"));
  act(() => {
    google?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
  expect(localStorage.getItem("ct-open-in-app")).toBeNull();
});

it("leaves a share link open to a plain browser", async () => {
  expect(await open("/r/11111111-2222-3333-4444-555555555555")).toContain("tool pages");
});
