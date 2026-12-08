import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { Hono } from "hono";
import type { AuthVars } from "./auth";
import type { PackOrigin } from "../contracts/packs";
import { env } from "./lib/env";
import { DEFAULT_PACKS, ensureDefaults, unseenDefaultPresets } from "./lib/packs";

/**
 * Custom style presets, file-based like users.json:
 * $DATA_DIR/presets.json.
 *
 * Scoping: presets created by an admin are global (everyone sees them);
 * presets created by regular users are private to their account.
 * A global preset with the same name as a built-in overrides it in the
 * client. Admins may update/delete any preset; users only their own.
 */

export interface PresetRecord {
  id: string;
  name: string;
  kind: "caption" | "text";
  scope: "global" | "user";
  owner: string; // username of the creator
  style: Record<string, unknown>;
  createdAt: number;
  /** Installed from a community pack (api/lib/packs.ts); dropped once the person saves over it. */
  from?: PackOrigin;
}

const PRESETS_FILE = path.join(env.dataDir, "presets.json");

function load(): PresetRecord[] {
  try {
    const parsed = JSON.parse(readFileSync(PRESETS_FILE, "utf-8"));
    return Array.isArray(parsed.presets) ? parsed.presets : [];
  } catch {
    return [];
  }
}

const presets: PresetRecord[] = load();

// serialize writes so concurrent saves can't interleave the tmp file
let writeChain: Promise<void> = Promise.resolve();

function persist(): void {
  const snapshot = JSON.stringify({ presets }, null, 2);
  writeChain = writeChain.then(async () => {
    try {
      await mkdir(env.dataDir, { recursive: true });
      const tmp = PRESETS_FILE + ".tmp";
      await writeFile(tmp, snapshot);
      await rename(tmp, PRESETS_FILE);
    } catch (e) {
      console.error("[presets] failed to persist presets.json:", e);
    }
  });
}

/** For api/lib/packs.ts: the live list (install adds to it, remove takes from it) and the writer. */
export const packPresetStore = { all: () => presets, save: persist };

export const presetsApp = new Hono<{ Variables: AuthVars }>();

/** Presets visible to the caller: all global ones + their own + any unseen default pack presets (read-only). */
presetsApp.get("/", async (c) => {
  const user = c.get("user")!;
  const globalKeys = new Set(
    presets
      .filter((p) => p.scope === "global")
      .map((p) => `${p.kind}:${p.name.toLowerCase()}`),
  );
  const visible = presets.filter((p) => {
    if (p.scope === "global") return true;
    if (p.owner !== user.username) return false;
    // A global preset shadows untouched starter pack copies materialized before the override existed.
    if (
      p.from?.pack &&
      DEFAULT_PACKS.includes(p.from.pack) &&
      globalKeys.has(`${p.kind}:${p.name.toLowerCase()}`)
    ) {
      return false;
    }
    return true;
  });
  if (user.role === "visitor") return c.json(visible);
  const defaults = await unseenDefaultPresets(user.username);
  if (!defaults.length) return c.json(visible);
  const seenIds = new Set(visible.map((p) => p.id));
  const seenKeys = new Set(visible.map((p) => `${p.kind}:${p.name.toLowerCase()}`));
  const extra = defaults.filter(
    (p) => !seenIds.has(p.id) && !seenKeys.has(`${p.kind}:${p.name.toLowerCase()}`)
  );
  return c.json([...visible, ...extra]);
});

/**
 * Create (or overwrite by name) a preset. Admin-created presets are
 * global — they apply to everyone and shadow same-named built-ins;
 * everyone else's are account-private.
 */
presetsApp.post("/", async (c) => {
  const user = c.get("user")!;
  if (user.role === "visitor") return c.json({ error: "Sign in to save presets" }, 403);
  const body = await c.req.json().catch(() => null);
  const name = String(body?.name ?? "").trim().slice(0, 40);
  const kind = body?.kind === "text" ? "text" : "caption";
  const style = body?.style;
  if (!name || typeof style !== "object" || style === null) {
    return c.json({ error: "name and style are required" }, 400);
  }
  const scope: PresetRecord["scope"] =
    user.role === "admin" ? "global" : "user";

  const findExisting = () =>
    presets.find(
      (p) =>
        p.kind === kind &&
        p.name.toLowerCase() === name.toLowerCase() &&
        (scope === "global"
          ? p.scope === "global"
          : p.scope !== "global" && p.owner === user.username)
    );

  // same name + kind within the caller's write scope → overwrite
  let existing = findExisting();
  if (!existing && scope !== "global") {
    const matchDefault = (await unseenDefaultPresets(user.username)).find(
      (p) => p.kind === kind && p.name.toLowerCase() === name.toLowerCase()
    );
    if (matchDefault?.from?.pack) {
      await ensureDefaults(user.username, [matchDefault.from.pack]);
      existing = findExisting();
    }
  }
  if (existing) {
    existing.style = style;
    existing.scope = scope;
    existing.owner = user.username;
    delete existing.from;
    persist();
    return c.json(existing);
  }
  const rec: PresetRecord = {
    id: randomBytes(8).toString("hex"),
    name,
    kind,
    scope,
    owner: user.username,
    style,
    createdAt: Date.now(),
  };
  presets.push(rec);
  persist();
  return c.json(rec, 201);
});

/** Delete a preset — admins any, users their own. */
presetsApp.delete("/:id", async (c) => {
  const user = c.get("user")!;
  const id = c.req.param("id");
  let i = presets.findIndex((p) => p.id === id);
  if (i < 0 && user.role !== "visitor") {
    const matchDefault = (await unseenDefaultPresets(user.username)).find((p) => p.id === id);
    if (matchDefault?.from?.pack) {
      await ensureDefaults(user.username, [matchDefault.from.pack]);
      i = presets.findIndex(
        (p) =>
          p.id === id ||
          (p.owner === user.username &&
            p.kind === matchDefault.kind &&
            p.name.toLowerCase() === matchDefault.name.toLowerCase() &&
            p.from?.pack === matchDefault.from!.pack)
      );
    }
  }
  if (i < 0) return c.json({ error: "Not found" }, 404);
  const p = presets[i];
  if (user.role !== "admin" && p.owner !== user.username) {
    return c.json({ error: "Forbidden" }, 403);
  }
  presets.splice(i, 1);
  persist();
  return c.json({ ok: true });
});
