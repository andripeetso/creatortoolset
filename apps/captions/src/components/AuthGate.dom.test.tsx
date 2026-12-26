// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// A server that asks for a sign-in: a plain browser gets the sign-in form too, and a share link needs none (AGENTS.md,
// "The browser is for viewing").

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { AuthGate } = await import("./AuthGate");
const { webPlugins } = await import("@/plugins.gen");

const MAC_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";
const setBrowser = (userAgent: string, maxTouchPoints = 0) => {
  Object.defineProperty(navigator, "userAgent", { value: userAgent, configurable: true });
  Object.defineProperty(navigator, "maxTouchPoints", { value: maxTouchPoints, configurable: true });
};

let root: Root;
let host: HTMLElement;
beforeEach(() => {
  setBrowser(MAC_UA, 0);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) =>
      Response.json(
        url.startsWith("/api/auth/check")
          ? { required: true, authed: false, user: null, kind: "server", viewedBy: null, mustLink: null }
          : url.startsWith("/api/auth/login")
            ? { error: "Wrong password" }
            : { apple: false, google: true, github: false, password: true },
        { status: url.startsWith("/api/auth/login") ? 401 : 200 },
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

it("loads sign-in options once for the invite page", async () => {
  const text = await open(`/join/${"a".repeat(40)}`);
  expect(text).toContain("Continue with Google");
  expect(vi.mocked(fetch).mock.calls.filter(([url]) => url === "/api/account/providers?login=1")).toHaveLength(1);
});

it("gives a Mac browser the sign-in form and an Open in Creator Toolset link that remembers the choice", async () => {
  const text = await open("/review/11111111-2222-3333-4444-555555555555?v=2");
  expect(text).toContain("Continue with Google");
  expect(text).toContain("Use a password instead");
  expect(text).toContain("Open in Creator Toolset");
  expect(text).not.toContain("tool pages");
  const appLink = [...host.querySelectorAll("a")].find((a) => a.textContent?.includes("Open in Creator Toolset"));
  expect(appLink?.getAttribute("href")).toBe(
    `creatortoolset://open?link=${encodeURIComponent(`${window.location.origin}/review/11111111-2222-3333-4444-555555555555?v=2`)}`,
  );
  act(() => {
    appLink?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
  expect(localStorage.getItem("ct-open-in-app")).toBe("1");
});

it("hides Open in Creator Toolset inside the Mac app", async () => {
  document.documentElement.dataset.macThisMac = "1";
  expect(await open("/review/11111111-2222-3333-4444-555555555555")).not.toContain("Open in Creator Toolset");
});

it("hides Open in Creator Toolset during AI app sign-in", async () => {
  expect(await open("/?next=%2Foauth%2Fauthorize%3Fclient_id%3Dabc")).not.toContain("Open in Creator Toolset");
});

it("hides Open in Creator Toolset and skips auto-open on iPhone, iPad, and Windows browsers", async () => {
  const assign = vi.spyOn(window.location, "assign").mockImplementation(() => {});
  localStorage.setItem("ct-open-in-app", "1");
  for (const [ua, touch] of [
    ["Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15", 5],
    [MAC_UA, 5],
    ["Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36", 0],
  ] as const) {
    setBrowser(ua, touch);
    act(() => root.unmount());
    root = createRoot(host);
    expect(await open("/review/11111111-2222-3333-4444-555555555555")).not.toContain("Open in Creator Toolset");
  }
  expect(assign).not.toHaveBeenCalled();
});

it("does not auto-open on a plug-in's public product site", async () => {
  const assign = vi.spyOn(window.location, "assign").mockImplementation(() => {});
  localStorage.setItem("ct-open-in-app", "1");
  webPlugins.push({
    id: "tiny-site",
    name: "Tiny site",
    about: "Public front page",
    site: { hosts: [window.location.hostname], claims: (p) => p === "/", element: <p>public site</p> },
  });
  try {
    expect(await open("/")).toContain("public site");
    expect(assign).not.toHaveBeenCalled();
  } finally {
    webPlugins.pop();
  }
});

it("auto-opens in Creator Toolset once remembered, and clears on provider or password sign-in", async () => {
  const assign = vi.spyOn(window.location, "assign").mockImplementation(() => {});
  localStorage.setItem("ct-open-in-app", "1");
  await open("/review/11111111-2222-3333-4444-555555555555");
  expect(assign).toHaveBeenCalledTimes(1);
  expect(assign).toHaveBeenCalledWith(
    `creatortoolset://open?link=${encodeURIComponent(`${window.location.origin}/review/11111111-2222-3333-4444-555555555555`)}`,
  );
  // choosing a provider sign-in clears the auto-open flag
  const google = [...host.querySelectorAll("a")].find((a) => a.textContent?.includes("Continue with Google"));
  act(() => {
    google?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
  expect(localStorage.getItem("ct-open-in-app")).toBeNull();
  // submitting the password form clears the auto-open flag too
  localStorage.setItem("ct-open-in-app", "1");
  const pwBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("Use a password instead"));
  act(() => {
    pwBtn?.click();
  });
  const form = host.querySelector("form");
  await act(async () => {
    form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  expect(localStorage.getItem("ct-open-in-app")).toBeNull();
});

it("leaves a share link open to a plain browser", async () => {
  expect(await open("/r/11111111-2222-3333-4444-555555555555")).toContain("tool pages");
});
