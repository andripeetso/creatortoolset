import { createHash } from "node:crypto";
import { Hono } from "hono";
import { checkPack, compareVersions, isPackSlot, SLOT_TOOL } from "../contracts/packs";
import type { CatalogDetail, CatalogInstallResult, UpdateRow } from "../contracts/pack-catalog";
import type { AuthVars } from "./auth";
import { env } from "./lib/env";
import { installCatalogPack, listInstalled, markDelisted, parseProjectIds, sameListing, setPackAutoUpdate } from "./lib/packs";
import { announce } from "./lib/sync";
import { mayChange } from "./users";

/**
 * The community catalog, read side: browse, install and update notices from the shared catalog at PACK_CATALOG_URL
 * (a list to read, like a plugin directory). This server keeps no catalog of its own; publishing answers with a link
 * to the catalog's site, where packs are submitted and reviewed. An empty PACK_CATALOG_URL turns the catalog off.
 */

const SAFE_ID = /^[a-z0-9][a-z0-9-]{1,47}$/;
const OFF = { error: "The community catalog is off on this server (PACK_CATALOG_URL is empty)" };
const DOWN = { error: "The community catalog can't be reached" };

const base = () => env.packCatalogUrl.replace(/\/+$/, "");
/** GET on the shared catalog's public routes. Throws when it can't be reached. */
const catalogGet = (suffix: string, query = ""): Promise<Response> =>
  fetch(`${base()}/api/pack-catalog/public${suffix}${query}`, { signal: AbortSignal.timeout(8000) });

// Keep the origin on the installation without recording private server URLs in account data.
const fingerprint = (id: string) => createHash("sha256").update(id).digest("hex");
type Resolved = { listed: CatalogDetail; catalog: { site: string; publisher: string } } | { delisted: string };

/** One id from the shared catalog: its listed latest version, or that it was delisted. Throws when it's down. */
async function resolve(id: string): Promise<Resolved | null> {
  if (!SAFE_ID.test(id) || !env.packCatalogUrl) return null;
  const site = fingerprint(base());
  const r = await catalogGet(`/${id}`);
  if (r.status === 404) return null;
  if (r.status === 410) {
    const body = (await r.json().catch(() => null)) as { reason?: string } | null;
    return { delisted: body?.reason || "Delisted" };
  }
  if (!r.ok) throw new Error(`The community catalog answered ${r.status}`);
  const listed = (await r.json()) as CatalogDetail;
  if (listed?.entry?.id !== id || listed.pack?.id !== id || typeof listed.entry.version !== "string" || listed.entry.version !== listed.pack.version)
    throw new Error("The catalog returned a different pack or version");
  const { publisherId, author } = listed.entry;
  const publisher = fingerprint(publisherId ? "id:" + publisherId : JSON.stringify([author, listed.pack.author]));
  return { listed, catalog: { site, publisher } };
}

// a share-link visitor reads what was shared with them and keeps nothing
const cantSave = (u: AuthVars["user"]) => u.role === "visitor" || u.viewOnly;

/** Mounted behind the account gate at /api/pack-catalog (api/boot.ts). */
export const packCatalogApp = new Hono<{ Variables: AuthVars }>()
  .get("/public", async (c) => {
    if (!env.packCatalogUrl) return c.json(OFF, 404);
    const q = (c.req.query("q") ?? "").trim();
    const slot = c.req.query("slot") ?? "";
    if (slot && !isPackSlot(slot)) return c.json({ error: `Unknown slot "${slot}"` }, 400);
    const r = await catalogGet("", `?${new URLSearchParams({ q, slot })}`).catch(() => null);
    if (!r) return c.json(DOWN, 502);
    return new Response(await r.text(), { status: r.status, headers: { "Content-Type": "application/json" } });
  })
  .get("/public/:id", async (c) => {
    if (!env.packCatalogUrl) return c.json(OFF, 404);
    const r = await resolve(c.req.param("id")).catch(() => "down" as const);
    if (r === "down") return c.json(DOWN, 502);
    if (!r) return c.json({ error: "Not in the catalog" }, 404);
    if ("delisted" in r) return c.json({ error: "This pack was removed from the catalog", reason: r.delisted }, 410);
    return c.json(r.listed);
  })
  /** GET is a preview. A writable app uses POST to apply confirmed removals during the same check. */
  .on(["GET", "POST"], "/updates", async (c) => {
    const rows: UpdateRow[] = [];
    const reconcile = c.req.method === "POST";
    if (reconcile && cantSave(c.get("user"))) return c.json({ error: "Sign in to change packs" }, 403);
    if (!env.packCatalogUrl) return c.json(rows);
    const username = c.get("user").username;
    const filter = c.req.query("skills");
    const site = fingerprint(base());
    const installed = (await listInstalled(username)).filter(p =>
      p.source !== "file" && (!p.catalog || p.catalog.site === site) &&
      (filter === "1" ? p.skills?.length : filter === "0" ? !p.skills?.length : true));
    // in parallel, so a slow catalog costs one timeout, not one per pack
    const found = await Promise.all(installed.map((p) => resolve(p.id).catch(() => null)));
    for (const [i, p] of installed.entries()) {
      const r = found[i];
      if (!r) continue;
      if ("delisted" in r) {
        // A removal has no author to verify against an old, unlinked file.
        if (!p.catalog) continue;
        if (reconcile && !p.delisted) {
          if (!await markDelisted(username, p.id, r.delisted, p)) continue;
          announce(username, "packs");
        }
        rows.push({ id: p.id, installed: p.version, latest: null, delisted: r.delisted });
      } else if (compareVersions(r.listed.entry.version, p.version) > 0) {
        // Older installs have no source field. Don't match an unrelated publisher's pack by id alone.
        if (!sameListing(p, r.listed.pack, r.catalog)) continue;
        const skill = p.skills?.length ? {
          name: p.skills.length === 1 ? p.skills[0].name : p.name,
          slots: p.skills.map(s => s.slot), autoUpdate: !!p.catalog && !!p.autoUpdate && !p.delisted,
        } : undefined;
        rows.push({ id: p.id, installed: p.version, latest: r.listed.entry.version, skill });
      }
    }
    return c.json(rows);
  })
  .put("/:id/auto-update", async (c) => {
    const user = c.get("user");
    if (cantSave(user)) return c.json({ error: "Sign in to change packs" }, 403);
    const { on, from } = (await c.req.json().catch(() => null)) ?? {};
    if (typeof on !== "boolean" || typeof from !== "string") return c.json({ error: "Choose automatic updates for an installed version" }, 400);
    const id = c.req.param("id");
    const pack = (await listInstalled(user.username)).find(p => p.id === id);
    if (pack?.skills?.some(s => !mayChange(user, SLOT_TOOL[s.slot]))) return c.json({ error: "Read-only skill" }, 403);
    const r = on ? await resolve(id).catch(() => null) : null;
    const verified = r && "listed" in r ? { pack: r.listed.pack, catalog: r.catalog } : undefined;
    if (on && !verified) return c.json({ error: "Could not verify this Community download" }, 409);
    const saved = await setPackAutoUpdate(user.username, id, from, on, verified);
    return saved ? c.json(saved) : c.json({ error: "The installed skill has changed. Refresh and try again." }, 409);
  })
  /** Install or update from an approved listing. Both paths run exactly the same checks. */
  .on("POST", ["/:id/install", "/:id/update"], async (c) => {
    const user = c.get("user");
    if (cantSave(user)) return c.json({ error: "Sign in to install packs" }, 403);
    if (!env.packCatalogUrl) return c.json(OFF, 404);
    const r = await resolve(c.req.param("id")).catch(() => "down" as const);
    if (r === "down") return c.json(DOWN, 502);
    if (!r) return c.json({ error: "Not in the catalog" }, 404);
    if ("delisted" in r) return c.json({ error: "This pack was removed from the catalog", reason: r.delisted }, 410);
    const check = checkPack(r.listed.pack);
    if (!check.ok || !check.pack) return c.json({ error: "This pack didn't pass the checks", problems: check.problems }, 400);
    // what the community shares is text and settings, never code: whatever the catalog lists, a pack with drawing
    // code (level 1) is not installed from it
    if (check.level) return c.json({ error: "This pack carries code, and packs from the community never do" }, 400);
    const body = await c.req.json().catch(() => null);
    const admin = user.role === "admin";
    const updating = c.req.path.endsWith("/update");
    if (updating && (typeof body?.from !== "string" || body.latest !== check.pack.version))
      return c.json({ error: "The Community version has changed. Refresh and try again." }, 409);
    if (check.pack.skills?.some(s => !mayChange(user, SLOT_TOOL[s.slot]))) return c.json({ error: "Read-only skill" }, 403);
    const out = await installCatalogPack(user.username, check.pack, r.catalog, admin, updating
      ? { from: body.from, automatic: body.automatic === true }
      : { projectIds: parseProjectIds(body) });
    if (!out) return c.json({ error: "The installed version or update setting has changed." }, 409);
    const result: CatalogInstallResult = { installed: out.installed, kept: out.kept };
    return c.json(result, 201);
  })
  /** Publishing happens on the catalog's own site: answer with where. */
  .post("/submit", (c) => {
    if (cantSave(c.get("user"))) return c.json({ error: "Sign in to publish packs" }, 403);
    return c.json({ error: "This server only reads the community catalog. Publish on the catalog's site.", publishAt: base() || "https://creatortoolset.com" }, 409);
  })
  /** The author's own submissions are kept on the catalog's site (where they're published and reviewed): answer with where. */
  .get("/mine", (c) => {
    if (!env.packCatalogUrl) return c.json(OFF, 404);
    if (cantSave(c.get("user"))) return c.json({ error: "Sign in to see your packs" }, 403);
    return c.json({ error: "Your submissions are on the catalog's site.", publishAt: base() || "https://creatortoolset.com" }, 409);
  });
