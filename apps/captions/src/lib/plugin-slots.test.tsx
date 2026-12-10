import { describe, expect, it } from "vitest";
import { Hand, Star } from "lucide-react";
import type { Me } from "./auth";
import { accountItemsFor, defineWebPlugin, devicesSectionsFor, itemActionsFor, replacementFor, reviewSlotsFor, settingsWithPlugins, visibleSettings, webPluginAdds, type WebPlugin } from "./plugin";
import { shownTools, withPluginTiles } from "./tools";
import hello from "../../plugin-examples/hello/web";

const member = (off: string[] = []): Me => ({ username: "member", role: "user", cloud: false, off });
const admin = (off: string[] = []): Me => ({ username: "owner", role: "admin", cloud: false, off });

const tiny = defineWebPlugin({
  id: "tiny",
  tiles: [
    { stage: "Make", to: "/tiny-make", icon: Star, name: "Tiny Make", desc: "a make tile", gate: "tiny-gate" },
    { stage: "Tools", to: "/tiny-tools", icon: Star, name: "Tiny Tools", desc: "a quiet tile", gate: "tiny-gate" },
  ],
  settings: [{ id: "tiny", title: "Tiny", icon: Star, adminOnly: true, body: null }],
  accountMenu: [
    { label: "Tiny account", to: "/tiny", icon: Star, gate: "tiny-gate" },
    { label: "Everyone", to: "/everyone", icon: Star },
  ],
});

describe("Home tiles", () => {

  it("puts a plug-in tile at the end of the stage it names, or in the Tools row", () => {
    const { workflow, other } = withPluginTiles([tiny]);
    expect(workflow[1].tools.map((t) => t.name)).toEqual(["Editor", "Review", "Tiny Make"]);
    expect(other.map((t) => t.name).at(-1)).toBe("Tiny Tools");
  });

  it("hides the example plug-in's Hello tile when its gate is switched off", () => {
    const { other } = withPluginTiles([hello]);
    const hidden = (me: Me) => !shownTools(other, me).some((t) => t.to === "/hello");
    expect(hidden(member())).toBe(false);
    expect(hidden(member(["hello"]))).toBe(true);
    expect(hidden(admin(["hello"]))).toBe(false);
  });

  it("refuses a tile that names no stage", () => {
    const bad = defineWebPlugin({ id: "bad", tiles: [{ stage: "Nope" as "Make", to: "/x", icon: Hand, name: "Bad", desc: "", gate: "bad" }] });
    expect(() => withPluginTiles([bad])).toThrow('names no stage "Nope"');
  });
});

describe("Settings sections", () => {
  const builtin = [
    { id: "general", title: "General", icon: Hand },
    { id: "providers", title: "Providers", icon: Hand, group: "You" },
    { id: "keys", title: "API keys", icon: Hand, adminOnly: true, group: "Server" },
  ];

  it("places a plug-in section inside its group, and a server-wide one (adminTab) in Plug-ins", () => {
    const grouped = defineWebPlugin({
      id: "grouped",
      settings: [
        { id: "ai-extra", title: "AI extra", icon: Hand, group: "You", body: null },
        { id: "footage", title: "Footage", icon: Hand, adminOnly: true, adminTab: true, body: null },
      ],
    });
    expect(settingsWithPlugins(builtin, [grouped]).map((s) => s.id)).toEqual(["general", "providers", "ai-extra", "keys", "footage"]);
  });

  it("shows an adminOnly plug-in section to admins only", () => {
    const sections = settingsWithPlugins(builtin, [tiny]);
    expect(visibleSettings(sections, member()).map((s) => s.id)).toEqual(["general", "providers"]);
    expect(visibleSettings(sections, admin()).map((s) => s.id)).toEqual(["general", "providers", "keys", "tiny"]);
  });

  it("refuses a plug-in section that reuses a built-in id", () => {
    const clash = defineWebPlugin({ id: "clash", settings: [{ id: "general", title: "x", icon: Hand, body: null }] });
    expect(() => settingsWithPlugins(builtin, [clash])).toThrow('"general" is already a built-in section');
  });
});

describe("account menu items", () => {
  it("shows a gated plug-in item only where its gate is on, and an ungated one to everyone", () => {
    const plugins: WebPlugin[] = [tiny];
    expect(accountItemsFor(member(), plugins).map((i) => i.label)).toEqual(["Tiny account", "Everyone"]);
    expect(accountItemsFor(member(["tiny-gate"]), plugins).map((i) => i.label)).toEqual(["Everyone"]);
    expect(accountItemsFor(admin(["tiny-gate"]), plugins).map((i) => i.label)).toEqual(["Tiny account", "Everyone"]);
    expect(accountItemsFor(null, plugins).map((i) => i.label)).toEqual(["Everyone"]);
  });
});

describe("Review slots", () => {
  const Panel = () => null;
  const review = defineWebPlugin({
    id: "review-test",
    review: {
      panels: [
        { id: "gated", gate: "tiny-gate", panel: Panel },
        { id: "open", panel: Panel },
      ],
      actions: [
        { label: "Gated action", icon: Star, gate: "tiny-gate", onRun: () => {} },
        { label: "Open action", onRun: () => {} },
      ],
    },
  });

  it("adds nothing when no plug-in fills the Review slots", () => {
    expect(reviewSlotsFor(member(), [tiny])).toEqual({ panels: [], actions: [] });
  });

  it("shows a gated panel or button only where its gate is on, and an open one to everyone", () => {
    const slots = reviewSlotsFor(member(), [review]);
    expect(slots.panels.map((p) => p.id)).toEqual(["gated", "open"]);
    expect(slots.actions.map((a) => a.label)).toEqual(["Gated action", "Open action"]);
    const off = reviewSlotsFor(member(["tiny-gate"]), [review]);
    expect(off.panels.map((p) => p.id)).toEqual(["open"]);
    expect(off.actions.map((a) => a.label)).toEqual(["Open action"]);
    expect(reviewSlotsFor(admin(["tiny-gate"]), [review]).actions).toHaveLength(2);
  });
});

describe("replaced pages", () => {
  const Mine = () => null;
  const Other = () => null;

  it("lets a plug-in's storage replacement stand in for the Storage folders, and only that", () => {
    const folders = defineWebPlugin({ id: "folders", replaces: { storage: Mine } });
    expect(replacementFor([tiny, folders], "storage")).toBe(Mine);
    expect(replacementFor([tiny, folders], "media")).toBeUndefined();
    expect(replacementFor([tiny], "storage")).toBeUndefined();
  });

  it("refuses two plug-ins replacing the same page", () => {
    const a = defineWebPlugin({ id: "a", replaces: { editor: Mine } });
    const b = defineWebPlugin({ id: "b", replaces: { editor: Other } });
    expect(() => replacementFor([a, b], "editor")).toThrow("more than one plug-in replaces the editor page: a, b");
  });
});

describe("item actions", () => {
  const open = defineWebPlugin({
    id: "open",
    itemActions: {
      session: [
        { label: "Open in tool", icon: Star, gate: "tiny-gate", onRun: () => {} },
        { label: "Always", onRun: () => {} },
      ],
    },
  });

  it("a button on the project open in Caption Studio gets that project's id, and Community names where it is", () => {
    const got: string[] = [];
    const clips = defineWebPlugin({ id: "clips", itemActions: { captions: [{ label: "Tiny edit", gate: "tiny-gate", onRun: (id) => void got.push(id) }] } });
    expect(itemActionsFor(member(), [open], "captions")).toEqual([]);
    void itemActionsFor(member(), [clips], "captions")[0]!.onRun("p1");
    expect(got).toEqual(["p1"]);
    expect(itemActionsFor(member(["tiny-gate"]), [clips], "captions")).toEqual([]);
    expect(webPluginAdds(clips, { me: member(), team: false })).toEqual([{ text: "Button on Caption Studio projects: Tiny edit", to: "/captions" }]);
  });
});

describe("Devices sections", () => {

  it("puts a section on Devices only when it says page: computers", () => {
    const plugin = defineWebPlugin({
      id: "editor-boxes",
      devices: [
        { id: "boxes", title: "AI Editor computers", page: "computers", adminOnly: true, body: null },
        { id: "nas", title: "Network storage", adminOnly: true, body: null },
      ],
    });
    expect(devicesSectionsFor(admin(), [plugin], "computers").map((s) => s.id)).toEqual(["boxes"]);
    expect(devicesSectionsFor(admin(), [plugin]).map((s) => s.id)).toEqual(["nas"]);
    expect(devicesSectionsFor(member(), [plugin], "computers")).toEqual([]);
  });
});
