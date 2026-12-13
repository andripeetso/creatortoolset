import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, type ProvidersView } from "@contracts/providers";
import { macSearchIndex, macSettingsBlocks, macSettingsDestination } from "./mac-settings";
import { navListFor, resolveSection } from "./nav";
import { searchSettings, SETTINGS_SEARCH_INDEX } from "./search";

describe("Mac settings navigation", () => {
  const mac = { mac: true, team: true, admin: true };

  it("groups every available page once and keeps Assistant on the Mac", () => {
    const list = navListFor(mac, []);
    const blocks = macSettingsBlocks(list);
    const ids = (heading: string) => blocks.find((b) => b.heading === heading)?.items.map((item) => item.id);
    expect(ids("AI")).toEqual(["assistant", "skills", "providers"]);
    expect(ids("Connections")).toEqual(["devices", "servers", "own-ai"]);
    expect(blocks.flatMap((b) => b.items.map((item) => item.id)).sort()).toEqual(list.map((item) => item.id).sort());
    expect(resolveSection("assistant", { ...mac, mac: false }, [])).toEqual({ kind: "redirect", to: "/settings/general" });
  });

  it("opens moved controls from search and from old links", () => {
    const pages = new Map([["general", "General"], ["assistant", "Assistant"]]);
    expect(searchSettings("command approvals", pages, undefined, false, true)[0]).toMatchObject({
      section: "assistant", id: "mac-permissions", sectionTitle: "Assistant",
    });
    expect(searchSettings("command approvals", pages)[0].section).toBe("general");
    expect(macSettingsDestination("general", "#mac-permissions")).toBe("/settings/assistant");
    expect(macSettingsDestination("providers", "#tool-ai")).toBe("/settings/providers?view=jobs");
    expect(macSettingsDestination("providers", "#usage-page")).toBe("/settings/providers?view=usage");
    expect(macSettingsDestination("general", "#confirm-deletes")).toBeNull();
  });

  const search = (query: string, view: ProvidersView | null, admin: boolean) =>
    searchSettings(query, new Map([["providers", "Providers"]]), macSearchIndex(SETTINGS_SEARCH_INDEX, view, admin), false, true);

  it("ranks account names ahead of keywords and searches only the editable list", () => {
    const instance = { id: "one", name: "Writing", driver: "claude", device: "mac", enabled: true } as const;
    const view = {
      devices: [{ id: "mac", name: "Studio" }],
      workspace: { settings: { instances: [instance] } },
      own: null,
    } as unknown as ProvidersView;
    expect(search("studio CLAUDE", view, true)).toEqual([
      { section: "providers", sub: "one", title: "Writing", sectionTitle: "Providers › Studio" },
    ]);
    expect(search("writing", view, false)).toEqual([]);
    view.own = { ...DEFAULT_SETTINGS, instances: [{ ...instance, name: "Claude" }] };
    expect(search("writing", view, true)).toEqual([]);
    expect(search("claude", view, false)[0].sub).toBe("one");
    expect(search("claude", view, false).some((hit) => hit.id === "add-provider")).toBe(true);
  });

  it("only offers the provider tabs this account can open", () => {
    const view = { devices: [], own: null, workspace: { settings: DEFAULT_SETTINGS } } as unknown as ProvidersView;
    for (const query of ["AI by job", "Default", "Usage", "Plan"]) {
      expect(search(query, view, true)).toEqual([]);
    }
    view.devices.push({ id: "mac", name: "Studio", online: true, owner: "sam", createdAt: 1, lastSeen: 1 });
    expect(search("usage", view, false)).toEqual([]);
    expect(search("usage", view, true)[0].id).toBe("usage-page");
    expect(search("AI by job", view, true)).toEqual([]);
    view.own = { ...DEFAULT_SETTINGS, instances: [{ id: "one", name: "Claude", driver: "claude", enabled: true }] };
    expect(search("AI by job", view, false)[0].id).toBe("tool-ai");
    expect(search("default", view, false)[0].id).toBe("default-ai");
  });
});
