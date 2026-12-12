import { describe, expect, it } from "vitest";
import type { ProvidersView } from "@contracts/providers";
import { macSettingsBlocks, macSettingsDestination, providerSearchHits } from "./mac-settings";
import { navListFor, resolveSection } from "./nav";
import { searchSettings } from "./search";

describe("Mac settings navigation", () => {
  const mac = { mac: true, team: true, admin: true };

  it("groups every available page once and keeps Assistant on the Mac", () => {
    const list = navListFor(mac, []);
    const blocks = macSettingsBlocks(list);
    const ids = (heading: string) => blocks.find((b) => b.heading === heading)?.items.map((item) => item.id);
    expect(ids("AI")).toEqual(["assistant", "providers"]);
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

  it("searches the editable provider list by computer, driver and name", () => {
    const instance = { id: "one", name: "Writing", driver: "claude", device: "mac" };
    const view = {
      devices: [{ id: "mac", name: "Studio" }],
      workspace: { settings: { instances: [instance] } },
      own: null,
    } as unknown as ProvidersView;
    expect(providerSearchHits("studio CLAUDE", view, true)).toEqual([
      { section: "providers", sub: "one", title: "Writing", sectionTitle: "Providers › Studio" },
    ]);
    expect(providerSearchHits("writing", view, false)).toEqual([]);
    view.own = { instances: [{ ...instance, name: "Personal" }] } as ProvidersView["own"];
    expect(providerSearchHits("writing", view, true)).toEqual([]);
    expect(providerSearchHits("personal", view, false)[0].sub).toBe("one");
  });
});
