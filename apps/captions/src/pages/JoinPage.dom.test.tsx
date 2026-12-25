// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { InviteInfo } from "@contracts/workspaces";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { JoinPage } = await import("./JoinPage");

const token = "a".repeat(40);
let root: Root;
let host: HTMLElement;
const show = async (over: Partial<InviteInfo>) => {
  const info: InviteInfo = { workspace: "Team", target: "Tiny Acrobatics", server: "tools.example.com", invitedBy: "Ann", expired: false, used: false, signedInAs: null, member: false, ...over };
  vi.stubGlobal("fetch", async (url: string) => Response.json(url.includes("/providers") ? { apple: true, google: true, github: false, password: true } : info));
  window.history.replaceState(null, "", `/join/${token}`);
  await act(async () => root.render(<JoinPage token={token} />));
  await act(async () => new Promise((r) => setTimeout(r, 0)));
};
const link = (text: string) => [...host.querySelectorAll("a")].find((a) => a.textContent === text);
const button = (text: string) => [...host.querySelectorAll("button")].find((b) => b.textContent === text);

beforeEach(() => {
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("offers the server's sign-ins first, coming back to the invite, with the password form behind a press", async () => {
  await show({});
  expect(link("Continue with Google")?.getAttribute("href")).toContain(`next=${encodeURIComponent(`/join/${token}`)}`);
  expect(host.querySelector("input")).toBeNull();
  act(() => button("Use a password instead")!.click());
  expect(host.querySelector("input[type=password]")).toBeTruthy();
});

it("shows only the sign-ins the team takes", async () => {
  await show({ signInWith: ["google"] });
  expect(link("Continue with Google")).toBeTruthy();
  expect(link("Continue with Apple")).toBeUndefined();
  expect(button("Use a password instead")).toBeUndefined();
});

it("tells a member who opens the used link again that they are in", async () => {
  await show({ used: true, member: true, signedInAs: "bo" });
  expect(host.querySelector("h1")?.textContent).toBe("You're in Tiny Acrobatics");
  expect(host.textContent).not.toContain("already used");
});

it("a used link, signed out: sign in if it was you, and no new account", async () => {
  await show({ used: true });
  expect(host.querySelector("h1")?.textContent).toBe("This invite was already used");
  expect(link("Continue with Google")).toBeTruthy();
  expect(button("Use a password instead")).toBeUndefined();
});
