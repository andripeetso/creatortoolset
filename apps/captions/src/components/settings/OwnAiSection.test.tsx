import { describe, expect, it } from "vitest";
import type { LocalAiRow } from "@contracts/local-ai";
import { commandFor, nextStep, NEEDS_MAC_APP, UPDATE_MAC_APP, installOutcome, webRowState, aiAppsShown, WEB_APPS, remoteApps } from "./OwnAiSection";


const url = "https://studio.example.com/api/mcp";
const key = "ctk_" + "a".repeat(48);
const row = (over: Partial<LocalAiRow>): LocalAiRow => ({ id: "claude", name: "Claude Code", kind: "cli", found: true, signedIn: true, connected: false, mcp: "off", ...over });

it("on this computer the button does the next thing: sign in, update, install", () => {
  expect(nextStep(row({ signedIn: false }))).toBe("signin");
  expect(nextStep(row({ id: "codex", mcp: "update" }))).toBe("update");
  expect(nextStep(row({}))).toBe("connect");
  expect(nextStep(row({ mcp: "added" }), {})).toBe("connected");
  // written into the CLI once, but its key was removed: Install again
  expect(nextStep(row({ mcp: "added" }))).toBe("connect");
  // a command shown but never run is not installed; run and used, it is
  expect(nextStep(row({}), {})).toBe("connect");
  expect(nextStep(row({}), { usedAt: 1 })).toBe("connected");
});

it("Claude Code: one paste replaces an earlier entry and adds this server with its key", () => {
  const cmd = commandFor("claude", url, key);
  expect(cmd).toContain("claude mcp remove --scope user creator-toolset");
  expect(cmd).toContain(`claude mcp add --transport http --scope user creator-toolset ${url} --header "Authorization: Bearer ${key}"`);
});

it("Codex: the entry goes into its config with the key as a header", () => {
  const cmd = commandFor("codex", url, key);
  expect(cmd).toContain("[mcp_servers.creator-toolset]");
  expect(cmd).toContain(`url = "${url}"`);
  expect(cmd).toContain(`http_headers = { Authorization = "Bearer ${key}" }`);
  expect(cmd.trim().endsWith("EOF")).toBe(true);
});

it("another app gets the address and the header", () => {
  expect(commandFor("other", url, key)).toBe(`Address: ${url}\nHeader:  Authorization: Bearer ${key}`);
});

describe("how Install ends on a server that is not this computer", () => {
  it("in the Mac app the click does the work, or says what to do: never a line to run", () => {
    expect(installOutcome(true, { macApp: true, commands: true })).toBe("installed");
    expect(installOutcome("Claude Code isn't on this Mac.", { macApp: true, commands: true })).toEqual({ failed: "Claude Code isn't on this Mac." });
    // a Mac app from before it could install (the owner: "why is it giving me Terminal commands, just run them")
    expect(installOutcome(undefined, { macApp: true, commands: true })).toEqual({ failed: UPDATE_MAC_APP });
    expect(installOutcome(undefined, { macApp: true, commands: false })).toEqual({ failed: UPDATE_MAC_APP });
  });

  it("a line to run shows only in a plain browser, and never on a screen that shows none (setup)", () => {
    expect(installOutcome(undefined, { macApp: false, commands: true })).toBe("command");
    expect(installOutcome(undefined, { macApp: false, commands: false })).toEqual({ failed: NEEDS_MAC_APP });
  });
});



it("ChatGPT and Claude rows: only on a linked computer, once that store lists Creator Toolset or while that app asks", () => {
  const apps = [{ name: "ChatGPT", listing: "" }, { name: "Claude", listing: "https://claude.ai/directory/creator-toolset" }];
  expect(aiAppsShown(true, apps, null).map((a) => a.name)).toEqual(["Claude"]);
  expect(aiAppsShown(true, apps, "chatgpt").map((a) => a.name)).toEqual(["ChatGPT", "Claude"]);
  expect(aiAppsShown(false, apps, "chatgpt")).toEqual([]);
  // neither store lists it today: a linked computer shows a row only while that app asks
  expect(aiAppsShown(true, WEB_APPS, null)).toEqual([]);
});

it("a ChatGPT or Claude row is installed once the app has used the connection, not when the computer got ready", () => {
  expect(webRowState()).toBe("install");
  expect(webRowState({})).toBe("finish");
  expect(webRowState({ usedAt: 1 })).toBe("installed");
});

it("an admin of a Server gets Install for the apps the box itself doesn't have; This Mac shows only its own", () => {
  expect(remoteApps({ local: false, rows: [] }, "server")).toEqual(["claude", "codex"]);
  expect(remoteApps({ local: true, rows: [] }, "server")).toEqual(["claude", "codex"]);
  expect(remoteApps({ local: true, rows: [row({})] }, "server")).toEqual(["codex"]);
  expect(remoteApps({ local: true, rows: [] }, "mac")).toEqual([]);
});
