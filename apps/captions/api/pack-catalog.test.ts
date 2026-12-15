import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// The community catalog's read side: browse, detail, install, update and delisting notices come from the shared
// catalog (fetch stubbed here), publishing answers with its address, and an empty PACK_CATALOG_URL turns it off.
process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "pack-catalog-"));
process.env.PACK_CATALOG_URL = "https://catalog.example";

const { Hono } = await import("hono");
// a job on the API key: an AI with no tools
const API = { only: ["anthropic" as const] };
const { env } = await import("./lib/env");
const { announceWrites, currentSeq } = await import("./lib/sync");
const { packCatalogApp } = await import("./pack-catalog");
const { installPack, listInstalled, packInstructions, removePack, setPackOn, setPackProjects } = await import("./lib/packs");

let me: Record<string, unknown> = { username: "tinyacrobatics", role: "user", cloud: true, off: [] };
const app = new Hono<{ Variables: { user: unknown } }>();
app.use("*", async (c, next) => { c.set("user", me); await next(); });
app.use("/api/*", announceWrites as never);
app.route("/api/pack-catalog", packCatalogApp as never);
const call = (method: string, url: string, body?: unknown) =>
  app.request(url, { method, headers: { "Content-Type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });

const pack = (version: string) => ({
  format: 1, id: "punchy-hooks", name: "Punchy Hooks", version, author: "Tiny Acrobatics", license: "CC-BY-4.0",
  description: "Short hooks for fitness reels.", instructions: { "workshop.write": "Open on the result, then show the work." },
});
const detail = (version: string) => ({
  entry: { id: "punchy-hooks", name: "Punchy Hooks", version, author: "Tiny Acrobatics", license: "CC-BY-4.0", description: "Short hooks.",
    level: 0, official: false, installs: 3, publishedAt: 1, contains: { instructions: ["workshop.write"], frameworks: 0, captionStyles: 0, designSystems: 0 } },
  pack: pack(version),
  versions: [version],
});

/** The shared catalog: answers per path, everything else 404. */
let hosted: Record<string, () => Response | Promise<Response>> = {};
const seen: string[] = [];
vi.stubGlobal("fetch", async (url: string) => {
  const u = new URL(url);
  seen.push(u.origin + u.pathname);
  return hosted[u.pathname]?.() ?? new Response("{}", { status: 404 });
});
afterEach(() => {
  me = { username: "tinyacrobatics", role: "user", cloud: true, off: [] };
  env.packCatalogUrl = "https://catalog.example";
});

describe("community catalog", () => {
  it("browse and detail come from the shared catalog", async () => {
    hosted = {
      "/api/pack-catalog/public": () => Response.json([detail("1.0.0").entry]),
      "/api/pack-catalog/public/punchy-hooks": () => Response.json(detail("1.0.0")),
    };
    const list = (await (await call("GET", "/api/pack-catalog/public?q=hooks")).json()) as Array<{ id: string }>;
    expect(list.map((e) => e.id)).toEqual(["punchy-hooks"]);
    expect(seen).toContain("https://catalog.example/api/pack-catalog/public");
    expect((await call("GET", "/api/pack-catalog/public/punchy-hooks")).status).toBe(200);
    expect((await call("GET", "/api/pack-catalog/public/nope-pack")).status).toBe(404);
  });

  it("installs the listed version, then shows a newer one as an update", async () => {
    const res = await call("POST", "/api/pack-catalog/punchy-hooks/install");
    expect(res.status).toBe(201);
    expect((await listInstalled("tinyacrobatics")).map((p) => p.version)).toEqual(["1.0.0"]);

    hosted["/api/pack-catalog/public/punchy-hooks"] = () => Response.json(detail("1.1.0"));
    expect(await (await call("GET", "/api/pack-catalog/updates")).json()).toEqual([{ id: "punchy-hooks", installed: "1.0.0", latest: "1.1.0" }]);
  });

  it("a delisted pack is flagged and its instructions stop", async () => {
    expect(await packInstructions("tinyacrobatics", "workshop.write", null, { ai: API })).toContain("Punchy Hooks");
    hosted["/api/pack-catalog/public/punchy-hooks"] = () => Response.json({ error: "gone", reason: "Copied text" }, { status: 410 });
    const rows = (await (await call("GET", "/api/pack-catalog/updates")).json()) as Array<{ delisted?: string }>;
    expect(rows[0].delisted).toBe("Copied text");
    expect((await listInstalled("tinyacrobatics"))[0].delisted).toBeUndefined();
    const before = seen.length;
    const seq = currentSeq();
    expect((await call("POST", "/api/pack-catalog/updates")).status).toBe(200);
    expect(seen.length - before).toBe(1);
    expect(currentSeq()).toBe(seq + 1);
    await call("POST", "/api/pack-catalog/updates");
    expect(currentSeq()).toBe(seq + 1);
    expect((await listInstalled("tinyacrobatics"))[0].delisted).toBe("Copied text");
    expect(await packInstructions("tinyacrobatics", "workshop.write", null, { ai: API })).toBe("");
    expect((await call("POST", "/api/pack-catalog/punchy-hooks/install")).status).toBe(410);
  });

  it("installs no pack that carries code, whatever the catalog lists", async () => {
    const kit = { ...pack("1.0.0"), permissions: ["motion-kit"], designSystems: [{ name: "tiny-look", title: "Tiny look", tokens: {}, guide: "Soft.", kit: "export const draw = () => {}" }] };
    hosted = { "/api/pack-catalog/public/punchy-hooks": () => Response.json({ ...detail("1.0.0"), pack: kit }) };
    const res = await call("POST", "/api/pack-catalog/punchy-hooks/install");
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/carries code/);
  });

  it("installs no pack with a skill for the assistant, whatever the catalog lists", async () => {
    const dock = { ...pack("1.0.0"), skills: [{ slot: "assistant", name: "Hooks", text: "Open on the result." }] };
    hosted = { "/api/pack-catalog/public/punchy-hooks": () => Response.json({ ...detail("1.0.0"), pack: dock }) };
    const res = await call("POST", "/api/pack-catalog/punchy-hooks/install");
    expect(res.status).toBe(400);
    expect(((await res.json()) as { problems: string[] }).problems).toContain("skills[0].slot: a shared skill never goes to the assistant");
    expect((await listInstalled("tinyacrobatics")).some((p) => p.skills?.length)).toBe(false);
  });

  it("publishing answers with the catalog's address; share-link visitors can't install or publish", async () => {
    const res = await call("POST", "/api/pack-catalog/submit", { pack: pack("2.0.0"), rights: true });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { publishAt: string }).publishAt).toBe("https://catalog.example");
    me = { username: "visitor", role: "visitor", cloud: true, off: [] };
    expect((await call("POST", "/api/pack-catalog/punchy-hooks/install")).status).toBe(403);
    expect((await call("POST", "/api/pack-catalog/submit", { pack: pack("2.0.0") })).status).toBe(403);
  });

  const path = "/api/pack-catalog/punchy-hooks";
  const listing = "/api/pack-catalog/public/punchy-hooks";
  const download = (version: string) => ({
    ...detail(version),
    pack: { ...pack(version), skills: [{ slot: "editor.script" as const, name: "Openings", text: "Start here " + version }] },
  });
  const offer = (version: string) => { hosted = { [listing]: () => Response.json(download(version)) }; };
  const toggle = (from: string, on: boolean) => call("PUT", path + "/auto-update", { from, on });
  const update = (from: string, latest: string, automatic = false) => call("POST", path + "/update", { from, latest, automatic });
  const pending = async () => (await call("GET", "/api/pack-catalog/updates?skills=1")).json();

  it("offers a manual skill update by default, then keeps account choices across automatic updates", async () => {
    me.username = "one";
    offer("1.0.0");
    expect((await call("POST", path + "/install")).status).toBe(201);
    offer("1.1.0");
    expect(await pending()).toEqual([{ id: "punchy-hooks", installed: "1.0.0", latest: "1.1.0",
      skill: { name: "Openings", slots: ["editor.script"], autoUpdate: false } }]);
    expect((await update("1.0.0", "1.1.0", true)).status).toBe(409);
    expect((await update("1.0.0", "1.1.0")).status).toBe(201);
    expect(await pending()).toEqual([]);
    expect((await toggle("1.1.0", true)).status).toBe(200);
    offer("1.2.0");
    expect(await pending()).toMatchObject([{ skill: { autoUpdate: true } }]);
    await setPackProjects("one", "punchy-hooks", ["studio"]);
    await setPackOn("one", "punchy-hooks", false);
    expect((await update("1.1.0", "1.2.0", true)).status).toBe(201);
    expect(await listInstalled("one")).toMatchObject([{ version: "1.2.0", autoUpdate: true, projectIds: ["studio"], off: ["*"],
      skills: [{ text: "Start here 1.2.0" }] }]);
    expect((await listInstalled("tinyacrobatics"))[0].autoUpdate).toBeUndefined();
  });

  it("checks only downloaded skills alongside the default packs", async () => {
    me.username = "local";
    offer("1.0.0");
    await call("POST", path + "/install");
    expect((await listInstalled("local")).length).toBeGreaterThan(1);
    offer("1.1.0");
    seen.length = 0;
    expect(await (await call("POST", "/api/pack-catalog/updates?skills=1")).json()).toMatchObject([{ latest: "1.1.0" }]);
    expect(seen).toEqual(["https://catalog.example" + listing]);
  });

  it("leaves a replacement file alone if a removal arrives after the download was replaced", async () => {
    me.username = "replaced";
    offer("1.0.0");
    await call("POST", path + "/install");
    const { checkPack } = await import("../contracts/packs");
    const replacement = checkPack(download("1.0.0").pack).pack!;
    hosted[listing] = async () => {
      await installPack("replaced", replacement, 0, { source: "file" });
      return Response.json({ reason: "Removed" }, { status: 410 });
    };
    expect(await (await call("POST", "/api/pack-catalog/updates?skills=1")).json()).toEqual([]);
    const [installed] = await listInstalled("replaced");
    expect(installed.source).toBe("file");
    expect(installed.delisted).toBeUndefined();
  });

  it("ties consent to the original catalog and publisher even if the display name stays the same", async () => {
    me.username = "origin";
    const publish = (version: string, publisherId: string) => {
      const d = download(version);
      hosted = { [listing]: () => Response.json({ ...d, entry: { ...d.entry, publisherId } }) };
    };
    publish("1.0.0", "original");
    expect((await call("POST", path + "/install")).status).toBe(201);
    expect((await toggle("1.0.0", true)).status).toBe(200);
    publish("1.1.0", "other");
    expect(await pending()).toEqual([]);
    expect((await update("1.0.0", "1.1.0", true)).status).toBe(409);
    expect((await call("POST", path + "/install")).status).toBe(409);
    publish("1.1.0", "original");
    env.packCatalogUrl = "https://other.example";
    seen.length = 0;
    expect(await pending()).toEqual([]);
    expect(seen).toEqual([]);
    expect((await update("1.0.0", "1.1.0", true)).status).toBe(409);
    expect((await toggle("1.0.0", true)).status).toBe(409);
    expect((await listInstalled("origin"))[0].version).toBe("1.0.0");
    env.packCatalogUrl = "";
    expect((await toggle("1.0.0", false)).status).toBe(200);
  });

  it("rechecks consent, the installed version and the published data before applying a download", async () => {
    me.username = "two";
    offer("2.0.0");
    await call("POST", path + "/install");
    me.viewOnly = true;
    expect((await toggle("2.0.0", true)).status).toBe(403);
    delete me.viewOnly;
    await toggle("2.0.0", true);
    const apply = () => update("2.0.0", "2.1.0", true);
    const d = download("2.1.0");
    for (const change of [{ id: "another-pack" }, { version: "2.0.0" }, { skills: [{ ...d.pack.skills[0], slot: "assistant" }] }]) {
      hosted[listing] = () => Response.json({ ...d, pack: { ...d.pack, ...change } });
      expect((await apply()).ok).toBe(false);
    }
    offer("1.4.0");
    expect((await update("2.0.0", "1.4.0", true)).status).toBe(409);
    offer("2.1.0");
    expect((await update("1.9.0", "2.1.0")).status).toBe(409);
    // The opt-out happens while the catalog is still sending the update.
    hosted[listing] = async () => {
      await toggle("2.0.0", false);
      return Response.json(d);
    };
    expect((await apply()).status).toBe(409);
    offer("2.1.0");
    expect((await listInstalled("two"))[0].version).toBe("2.0.0");
    await removePack("two", "punchy-hooks");
    expect((await update("2.0.0", "2.1.0")).status).toBe(409);
    expect(await listInstalled("two")).toEqual([]);
  });

  it("keeps older downloads eligible but skips file imports even with an identical catalog id", async () => {
    const { checkPack } = await import("../contracts/packs");
    const local = checkPack(download("1.0.0").pack).pack!;
    me.username = "older";
    await installPack("older", local, 0);
    const d = download("1.1.0");
    hosted[listing] = () => Response.json({ ...d, pack: { ...d.pack, author: "Other" } });
    expect(await pending()).toEqual([]);
    expect((await toggle("1.0.0", true)).status).toBe(409);
    offer("1.1.0");
    expect(await pending()).toMatchObject([{ latest: "1.1.0" }]);
    expect((await toggle("1.0.0", true)).status).toBe(200);
    await installPack("older", local, 0, { source: "file" });
    expect(await pending()).toEqual([]);
    expect((await toggle("1.0.0", true)).status).toBe(409);
    expect((await update("1.0.0", "1.1.0", true)).status).toBe(409);
  });

  it("the author's own submissions are on the catalog's site, with its address", async () => {
    me = { username: "tinyacrobatics", role: "user", cloud: true, off: [] };
    const res = await call("GET", "/api/pack-catalog/mine");
    expect(res.status).toBe(409);
    expect(((await res.json()) as { publishAt: string }).publishAt).toBe("https://catalog.example");
  });

  it("an empty PACK_CATALOG_URL turns it off and asks nothing", async () => {
    env.packCatalogUrl = "";
    seen.length = 0;
    expect((await call("GET", "/api/pack-catalog/public")).status).toBe(404);
    expect((await call("POST", "/api/pack-catalog/punchy-hooks/install")).status).toBe(404);
    expect(await (await call("GET", "/api/pack-catalog/updates")).json()).toEqual([]);
    expect(seen).toEqual([]);
  });

  it("a catalog that can't be reached is a 502", async () => {
    vi.stubGlobal("fetch", async () => { throw new Error("offline"); });
    expect((await call("GET", "/api/pack-catalog/public")).status).toBe(502);
    expect((await call("GET", "/api/pack-catalog/public/punchy-hooks")).status).toBe(502);
  });
});
