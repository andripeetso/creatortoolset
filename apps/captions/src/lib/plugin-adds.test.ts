import { describe, expect, it } from "vitest";
import { Star } from "lucide-react";
import type { Me } from "./auth";
import { defineWebPlugin, mergePluginInfo, webPluginAdds } from "./plugin";
import { resolveSection, type NavContext } from "../components/settings/nav";
import hello from "../../plugin-examples/hello/web";

const member = (off: string[] = []): Me => ({ username: "member", role: "user", cloud: false, off });
const admin: Me = { username: "owner", role: "admin", cloud: false, off: [] };

const tiny = defineWebPlugin({
  id: "tiny",
  name: "Tiny Tools",
  about: "A small example",
  tiles: [{ stage: "Tools", to: "/tiny", icon: Star, name: "Tiny", desc: "tile", gate: "tiny-gate" }],
  settings: [
    { id: "tiny-admin", title: "Tiny admin", icon: Star, adminTab: true, body: null },
    { id: "tiny-section", title: "Tiny section", icon: Star, group: "Workspace", body: null },
    // a block the sidebar no longer has: placed and named as a section with no group
    { id: "tiny-old", title: "Tiny old", icon: Star, group: "AI", body: null },
  ],
  devices: [{ id: "tiny-drive", title: "Tiny drive", adminOnly: true, body: null }],
  replaces: { media: () => null },
  routes: [{ path: "/tiny/:id", element: null }],
});

describe("webPluginAdds", () => {

  it("gives every Settings link a page this install and person can open", () => {
    const plugins = [hello, tiny];
    const contexts: Array<[NavContext, Me]> = [
      [{ team: true, admin: true, mac: false }, admin],
      [{ team: true, admin: false, mac: false }, member()],
      [{ team: false, admin: true, mac: false }, admin],
      [{ team: false, admin: false, mac: false }, member()],
    ];
    for (const [ctx, me] of contexts) {
      for (const p of plugins) {
        for (const a of webPluginAdds(p, { me, team: ctx.team })) {
          if (!a.to?.startsWith("/settings/")) continue;
          const section = a.to.split("/")[2];
          expect(resolveSection(section, ctx, plugins).kind, `${a.text} (${section})`).toBe("page");
        }
      }
    }
  });
});

describe("mergePluginInfo", () => {
  it("merges web and server by id, keeps server-only plug-ins, and does not repeat an add", () => {
    const merged = mergePluginInfo(
      [tiny],
      [
        { id: "tiny", name: "tiny", about: "server line", adds: [{ text: "Connector: Tiny reader", to: "/settings/connectors" }] },
        { id: "server-only", name: "Server only", about: "no web part", adds: [{ text: "1 tool for your own AI", to: "/settings/own-ai" }] },
      ],
      { me: admin, team: false },
    );
    expect(merged.map((p) => [p.id, p.name])).toEqual([
      ["tiny", "Tiny Tools"],
      ["server-only", "Server only"],
    ]);
    expect(merged[0].about).toBe("A small example");
    expect(merged[0].adds.map((a) => a.text)).toContain("Connector: Tiny reader");
    expect(merged[1].adds).toEqual([{ text: "1 tool for your own AI", to: "/settings/own-ai" }]);
  });
});
