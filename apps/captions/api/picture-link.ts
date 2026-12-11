import { createHmac, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { Hono } from "hono";
import { notePicture, pictureType } from "./assistant";
import { innerCall, sessionOf } from "./auth";
import { env, serverKind } from "./lib/env";
import { findUser } from "./users";

/**
 * A picture file the account's own AI made (or found) on the computer it runs on, for the chat or for a design
 * (show_picture and design_update's picture.path, mcp.ts). Where this server is on that computer it reads the file
 * itself. Elsewhere the AI sends it with one curl: the link in the path is its only credential, as an upload link's is
 * (assistant-files.ts), and it names where the one picture goes: under the reply being written (`turn`), or into one
 * of the account's designs (`design`), through that design's own route as the account, gates and all.
 */

const LINK_MS = 3600_000;
const mac = (body: string) => createHmac("sha256", env.appSecret).update(`picture-link:${body}`).digest("base64url");

export type PictureTo = { user: string; name: string; turn?: string; design?: string };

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
    const quoted = `'${p.replaceAll("'", "'\\''")}'`;
    return { command: `curl -sS -X POST -H 'Content-Type: application/octet-stream' --data-binary @${quoted} '${origin}/api/upload/picture/${pictureLink(to)}'` };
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
  app.post("/:token", async (c) => {
    const to = linkTarget(c.req.param("token"));
    const owner = to && findUser(to.user);
    if (!to || !owner) return c.json({ error: "This link has expired: ask for a new one" }, 404);
    const bytes = Buffer.from(await c.req.arrayBuffer());
    try {
      if (!to.design) return c.json({ shown: notePicture(to.user, to.turn ?? "", to.name, bytes).name });
      const r = await innerCall.run(sessionOf(owner), () =>
        call(`/api/designs/${encodeURIComponent(to.design!)}/pictures`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(pictureBody(bytes)) }),
      );
      const said = (await r.json().catch(() => ({}))) as { id?: string; error?: string };
      return r.ok && said.id ? c.json({ picture_added: said.id }) : c.json({ error: said.error ?? "The design did not take the picture" }, 400);
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : String(e) }, 400);
    }
  });
  return app;
}
