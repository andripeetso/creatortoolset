import { describe, expect, it } from "vitest";
import type { ConnectedAccount, ConnectorsView } from "@/lib/connectors";
import { everyRow, platformRows } from "./ConnectorsSection";

const account = (overrides: Partial<ConnectedAccount> & Pick<ConnectedAccount, "key" | "platform" | "handle">): ConnectedAccount => ({
  platformId: overrides.key.split(":")[1] ?? overrides.key,
  via: "login",
  connectedAt: 1,
  stats: { followers: 1200 },
  ...overrides,
});

const emptyView = (accounts: ConnectedAccount[], instagram: ConnectorsView["instagram"] = []): Pick<ConnectorsView, "logins" | "apify" | "accounts" | "instagram"> => ({
  logins: { google: true, meta: true, tiktok: true },
  apify: { configured: false, valid: null },
  accounts,
  instagram,
});

describe("ConnectorsSection platformRows", () => {
  it("shows a single Meta Page in a workspace identically to before", () => {
    const view = emptyView([
      account({ key: "facebook:page-1", platform: "facebook", handle: "tinyacrobatics", projectId: "ws-1" }),
    ]);
    const rows = platformRows(view, "ws-1");
    const fb = rows.filter((r) => r.platform === "facebook");
    expect(fb).toHaveLength(1);
    expect(fb[0]).toMatchObject({
      platform: "facebook",
      label: "Facebook",
      summary: "@tinyacrobatics · 1,200 followers",
    });
    expect(fb[0]!.account?.key).toBe("facebook:page-1");
  });

  it("shows all connected Meta Pages (and multi-account platforms) linked to the same workspace", () => {
    const view = emptyView([
      account({ key: "facebook:page-1", platform: "facebook", handle: "tinyacrobatics", projectId: "ws-1" }),
      account({ key: "facebook:page-2", platform: "facebook", handle: "tinyacrobatics.studio", projectId: "ws-1" }),
      account({ key: "facebook:page-other", platform: "facebook", handle: "otherpage", projectId: "ws-2" }),
      account({ key: "instagram:ig-1", platform: "instagram", handle: "tinyacrobatics", projectId: "ws-1" }),
      account({ key: "instagram:ig-2", platform: "instagram", handle: "tinyacrobatics.clips", projectId: "ws-1" }),
    ]);

    const rows = platformRows(view, "ws-1");
    expect(rows.filter((r) => r.platform === "facebook").map((r) => r.account?.key)).toEqual([
      "facebook:page-1",
      "facebook:page-2",
    ]);
    expect(rows.filter((r) => r.platform === "instagram").map((r) => r.account?.key)).toEqual([
      "instagram:ig-1",
      "instagram:ig-2",
    ]);
    // Other workspaces do not bleed into ws-1
    expect(rows.some((r) => r.account?.key === "facebook:page-other")).toBe(false);
    // Platforms with no account still get their Add button
    expect(rows.find((r) => r.platform === "youtube")?.button).toBe("Add");
  });

  it("falls back to all unassigned accounts when a workspace has none linked yet", () => {
    const view = emptyView([
      account({ key: "facebook:unassigned-1", platform: "facebook", handle: "tinyacrobatics" }),
      account({ key: "facebook:unassigned-2", platform: "facebook", handle: "tinyacrobatics.live" }),
      account({ key: "facebook:ws2", platform: "facebook", handle: "other", projectId: "ws-2" }),
    ]);

    const rows = platformRows(view, "ws-1");
    expect(rows.filter((r) => r.platform === "facebook").map((r) => r.account?.key)).toEqual([
      "facebook:unassigned-1",
      "facebook:unassigned-2",
    ]);
  });

  it("lists every account across all workspaces in everyRow", () => {
    const view = emptyView([
      account({ key: "facebook:page-1", platform: "facebook", handle: "tinyacrobatics", projectId: "ws-1" }),
      account({ key: "facebook:page-2", platform: "facebook", handle: "tinyacrobatics.studio", projectId: "ws-2" }),
    ]);
    expect(everyRow(view).filter((r) => r.platform === "facebook").map((r) => r.account?.key)).toEqual([
      "facebook:page-1",
      "facebook:page-2",
    ]);
  });
});
