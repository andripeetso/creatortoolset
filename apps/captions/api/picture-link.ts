import { createHmac, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { Hono } from "hono";
import type { Design } from "../contracts/design";
import { framesReady } from "../contracts/design";
import { notePicture, noteWork, pictureType } from "./assistant";
import { innerCall, sessionOf } from "./auth";
import { env, serverKind } from "./lib/env";
import { workspaceScope } from "./lib/workspace-scope";
import { findUser } from "./users";

/**
 * A picture file the account's own AI made (or found) on the computer it runs on, for the chat or for a design
 * (show_picture and design_update's picture.path, mcp.ts). Where this server is on that computer it reads the file
 * itself. Elsewhere the AI sends it with one curl: the link in the path is its only credential, as an upload link's is
 * (assistant-files.ts), and it names where the one picture goes: under the reply being written (`turn`), or into one
 * of the account's designs (`design`), through that design's own route as the account, gates and all. The same kind
 * of link carries a design's own Designer document there and back (`native`), for the AI that works on it with the
 * Designer's engine on its computer (mcp-tools/designs.ts design_get and design_file).
 */

const LINK_MS = 3600_000;
const mac = (body: string) => createHmac("sha256", env.appSecret).update(`picture-link:${body}`).digest("base64url");

export type PictureTo = {
  user: string;
  name: string;
  turn?: string;
  design?: string;
  generated?: boolean;
  /**
   * Not a picture for the design but the design's own Designer document (read with GET, replaced with PUT; `since`: the
   * save it was made from), or the drawn picture of its frame at this place among `count` (PUT).
   */
  native?: "doc" | number;
  /** with a frame's place in `native`: not its drawn picture but its video, an MP4 (PUT) */
  video?: true;
  count?: number;
  page?: number;
  revision?: string;
  source?: number;
  workshopVersion?: string;
  create?: boolean;
  workspace?: string;
  since?: number;
  /** the document's link is for reading it (GET), not for replacing it: a command to fetch a design never overwrites it */
  read?: true;
  /** not a picture but a font of the person's own, by its id, to read (GET): for the AI that sets a design's words in it */
  font?: string;
};

/** A path as one word of a POSIX shell's command. */
export const shellQuoted = (p: string): string => `'${p.replaceAll("'", "'\\''")}'`;

/** Signed, not remembered (it works on the process that answers after a restart), and good for an hour. */
export function pictureLink(to: PictureTo): string {
  if (!env.appSecret) throw new Error("APP_SECRET is required to sign picture links");
  const body = Buffer.from(JSON.stringify({ ...to, at: Date.now() })).toString("base64url");
  return `ctp_${body}.${mac(body)}`;
}

function linkTarget(token: string): PictureTo | null {
  if (!env.appSecret) return null;
  const [body = "", sig = ""] = token.replace(/^ctp_/, "").split(".");
  const want = Buffer.from(mac(body));
  if (Buffer.byteLength(sig) !== want.length || !timingSafeEqual(Buffer.from(sig), want)) return null;
  const to = JSON.parse(Buffer.from(body, "base64url").toString()) as PictureTo & { at: number };
  return to.at + LINK_MS > Date.now() ? to : null;
}

/**
 * The picture at `p` on the computer the AI runs on: its bytes where this server is on that computer, else the shell
 * command that sends it to `to`. Throws, in the AI's words, for a path that is none or a file that is no picture.
 */
export async function pictureAt(p: unknown, origin: string, to: PictureTo): Promise<{ bytes: Buffer } | { command: string }> {
  if (typeof p !== "string" || !path.isAbsolute(p) || /[\r\n\0]/.test(p)) throw new Error("Give the picture's full path on the computer you run on, such as /Users/you/Pictures/thumbnail.png.");
  if (serverKind() !== "mac") {
    // shortcut: a POSIX shell's quoting (the assistant's AI runs on a Mac), a PC's shell needs its own as upload_file's command has
    return { command: `curl -sS --fail-with-body -X POST -H 'Content-Type: application/octet-stream' --data-binary @${shellQuoted(p)} '${origin}/api/upload/picture/${pictureLink(to)}'` };
  }
  const bytes = await readFile(p).catch(() => null);
  if (!bytes) throw new Error(`No file at ${p}: give the picture's full path.`);
  return { bytes };
}

/** A design's own route takes a picture as this body. */
export function pictureBody(bytes: Buffer): { type: string; data: string } {
  const type = pictureType(bytes);
  if (!type) throw new Error("That file isn't a PNG, JPEG or WebP picture.");
  return { type, data: bytes.toString("base64") };
}

type Call = (path: string, init?: RequestInit) => Promise<Response>;

/** POST /api/upload/picture/:token, before the account gate: the file's bytes as the body (the server's own body limit caps it). */
export function pictureLinkApp(call: Call) {
  const app = new Hono();
  // A design's own Designer document, read and replaced, and its frames' drawn pictures: through the design's own
  // routes as the account, so their checks (whose design, how large, changed since) are the only ones.
  const native = async (token: string, method: "GET" | "PUT", sent?: ArrayBuffer): Promise<Response> => {
    const gone = () => Response.json({ error: "This link has expired: ask for a new one" }, { status: 404 });
    const to = linkTarget(token);
    const owner = to && findUser(to.user);
    if (!to || !owner || !to.design || to.native === undefined || (method === "GET") !== !!to.read || (method === "GET" && to.native !== "doc")) return gone();
    const at = `/api/designs/${encodeURIComponent(to.design)}/native`;
    const query = new URLSearchParams();
    if (method === "GET") {
      if (to.since !== undefined) query.set("v", String(to.since));
    } else {
      if (!to.revision) return gone();
      query.set("revision", to.revision);
      if (to.native === "doc") {
        query.set("frames", String(to.count));
        if (to.page !== undefined) query.set("page", String(to.page));
        query.set("since", String(to.since));
        if (to.create) query.set("create", "1");
        if (to.name) query.set("name", to.name);
        if (to.source !== undefined) query.set("source", String(to.source));
        query.set("workshopVersion", to.workshopVersion ?? "");
      }
    }
    const where = at + (to.native === "doc" ? "" : `/frames/${to.native}${to.video ? "/video" : ""}`) + "?" + query;
    const request = () => innerCall.run(sessionOf(owner), () => call(where, sent ? { method, headers: { "content-type": "application/octet-stream" }, body: new Uint8Array(sent) } : { method }));
    const r = await (to.workspace ? workspaceScope.run({ id: to.workspace }, request) : request());
    if (method === "GET" && r.status === 409) return Response.json({ error: "The design changed. Run design_get again." }, { status: 409 });
    if (method === "GET") return r.ok ? new Response(r.body, { status: 200, headers: { "content-type": "application/octet-stream" } }) : Response.json({ error: "This design has no Designer document" }, { status: 404 });
    if (r.ok) {
      const saved = await r.json() as Design;
      if (to.turn && saved.native && framesReady(saved.native)) {
        const count = saved.native.frames.length;
        noteWork(to.user, to.turn, { id: `design:${saved.id}`, kind: "link", title: saved.name, href: `/design/${saved.id}`, status: "done", detail: `${count} ${count === 1 ? "frame" : "frames"}` });
      }
      return Response.json({ kept: to.native === "doc" ? "the design's document" : `the ${to.video ? "video" : "picture"} of frame ${to.native + 1}`, saved_at: saved.native?.at });
    }
    const said = (await r.json().catch(() => ({}))) as { error?: string };
    // 409: saved by someone else since this document was got
    return Response.json({ error: r.status === 409 ? "The design or its Workshop piece changed. Use design_get and make your change in the latest version." : (said.error ?? "The design did not take it") }, { status: r.status === 409 ? 409 : 400 });
  };
  app.post("/:token", async (c) => {
    const to = linkTarget(c.req.param("token"));
    const owner = to && findUser(to.user);
    if (!to || !owner) return c.json({ error: "This link has expired: ask for a new one" }, 404);
    // a design's own document or a frame's drawn picture (POST like a picture: PUT under /api/upload is an upload's part)
    if (to.native !== undefined) return native(c.req.param("token"), "PUT", await c.req.arrayBuffer());
    const bytes = Buffer.from(await c.req.arrayBuffer());
    try {
      if (!to.design) return c.json({ shown: notePicture(to.user, to.turn ?? "", to.name, bytes).name });
      const r = await innerCall.run(sessionOf(owner), () =>
        call(`/api/designs/${encodeURIComponent(to.design!)}/pictures`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...pictureBody(bytes), generated: to.generated }) }),
      );
      const said = (await r.json().catch(() => ({}))) as { id?: string; error?: string };
      return r.ok && said.id ? c.json({ picture_added: said.id }) : c.json({ error: said.error ?? "The design did not take the picture" }, 400);
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : String(e) }, 400);
    }
  });
  app.get("/:token", async (c) => {
    const to = linkTarget(c.req.param("token"));
    const owner = to && findUser(to.user);
    if (!to?.font || !owner) return native(c.req.param("token"), "GET");
    const r = await innerCall.run(sessionOf(owner), () => call(`/api/designs/fonts/${encodeURIComponent(to.font!)}`));
    if (!r.ok) return c.json({ error: "This font is no longer among the person's fonts" }, 404);
    const type = r.headers.get("content-type") ?? "font/ttf";
    // named for its family, so the file it is saved as says what it is
    const name = `${to.name.replace(/[^\p{L}\p{N} _-]+/gu, " ").trim() || "font"}.${type.includes("otf") ? "otf" : "ttf"}`;
    return new Response(r.body, { status: 200, headers: { "content-type": type, "content-disposition": `attachment; filename="${name}"` } });
  });
  return app;
}
