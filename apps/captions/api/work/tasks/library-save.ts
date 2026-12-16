import { homedir } from "node:os";
import { existsSync } from "node:fs";
import { lstat, open, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import type { Blur, Sound } from "../../../contracts/library";
import type { SaveAfter } from "../../library/routes";
import { probe } from "../../library/media/probe";
import { makeThumb } from "../../library/media/thumb";
import { keepIn, quickPrint } from "../files";
import { TASK_EXPIRED, taskKind, TaskWaits, type TaskRow } from "../tasks";

/**
 * A save into a library whose Upload is none (api/library/routes.ts saveToLibrary): the file goes to the workspace's
 * Source media folder (a finished video: its Final exports folder) on one of the asker's computers, and is indexed there
 * in place. Never run on the server, its video work on or not: with no computer online it waits for one. The server holds
 * the bytes only until a computer has fetched them (`staged`), never in the library, and for WAIT_DAYS at most: then the
 * save is dropped, its bytes deleted, and the person told (in the chat whose card is about it, else the inbox).
 * A file to blur that came from a phone or a browser takes the same road to the main computer (`held`, library/held.ts):
 * its bytes are the server's held file, which is never dropped for its age and stays until the clip is blurred or decided.
 */

const WAIT_DAYS = 7;

export const LIBRARY_SAVE_TASK = "library-save";

export interface LibrarySaveInput {
  lib: string;
  filename: string;
  /** the server's copy until a computer has it */
  staged: string;
  /** each computer that may take it: its folder for this save (id and path there); `media`: the Media folder whose
   *  Imports/ `path` is (the import rule), which must be there before anything is written */
  folders: Record<string, { id: string; path: string; media?: string }>;
  footage: boolean;
  sound?: Sound;
  sources: string[];
  /** the new clip's blur answer (saveToLibrary's): a chat's file is kept as filmed */
  blur?: Blur;
  /** a blurred render of the original with this full SHA-256 (saveToLibrary's): indexed as that clip's version */
  blurredOf?: string;
  /** what runs once it is there */
  after?: SaveAfter;
  /** the version this is the held file of (library/held.ts): `staged` is that file, kept after the computer has it */
  held?: string;
  /** the version whose stored original this copies to the main computer for its blur (library/held.ts pullStored); `staged` unused */
  pull?: string;
  phone?: { id: string; sha256: string; verify?: string };
}

interface Saved {
  sha256?: string;
  path: string;
  folder: string;
  size: number;
  quick: string;
  duration?: number;
  width?: number;
  height?: number;
  thumb?: string;
}

taskKind<LibrarySaveInput, Saved>(LIBRARY_SAVE_TASK, {
  onComputer: true,
  // a held file waits for the main computer as long as it takes: nothing of it goes for its age
  ttlMs: (t) => (t.input.held || t.input.pull || t.input.phone ? undefined : WAIT_DAYS * 86_400_000),
  can: (d, t) => !!t.input.folders[d.id],
  async serve(t, name) {
    const input = t.input as LibrarySaveInput;
    if (name !== "file") return undefined;
    if (input.phone) return (await import("../../library/phone")).phoneFile(input, t.held_by ?? "");
    // a held file goes to the computer that pulls it, and only until its master is there (upload-gate.ts mayPull)
    if (input.held && !(await import("../../library/upload-gate")).mayPull(input.held).ok) return undefined;
    if (input.pull) {
      const v = (await import("../../library/held")).storedToPull(input.pull);
      return v ? (await import("../../library/db")).blobs.localCopy(v.key) : undefined;
    }
    return input.staged;
  },
  async run(input, ctx) {
    const folder = (await ctx.call("folder", null)) as { id: string; path: string; media?: string } | null;
    if (!folder) throw new Error("This computer has no folder for it");
    const home = (p: string) => (p === "~" || p.startsWith("~/") ? path.join(homedir(), p.slice(1)) : p);
    // the Media folder's drive away: the save waits for it, before the file is fetched (nothing on the internal disk)
    if (folder.media && !existsSync(home(folder.media))) throw new TaskWaits(`Waiting for ${path.basename(folder.media)}: its drive isn't connected`);
    const dir = home(folder.path);
    const at = input.phone?.verify ?? await keepIn(dir, input.filename, await ctx.file("file"), input.phone?.sha256);
    let sha256: string | undefined;
    if (input.phone) {
      if (path.dirname(path.resolve(at)) !== path.resolve(dir)) throw new Error("This file is outside the selected folder");
      if (!(await lstat(at)).isFile()) throw new Error("Could not verify the saved file");
      const handle = await open(at, "r");
      try { await handle.sync(); } finally { await handle.close(); }
      sha256 = await (await import("../../lib/uploads")).sha256File(at);
      if (sha256 !== input.phone.sha256) throw new Error("The saved original does not match the phone upload");
    }
    const quick = await quickPrint(at);
    if (!quick) throw new Error(`Could not read ${at}`);
    const p = input.phone ? null : await probe(at).catch(() => null);
    let thumb: string | undefined;
    if (p?.vcodec) {
      const out = path.join(ctx.dir, "thumb.jpg");
      thumb = await makeThumb(at, out, p.duration, !!p.cover, p.turn).then(() => readFile(out, "base64"), () => undefined);
    }
    return {
      result: {
        path: at,
        ...(sha256 ? { sha256 } : {}),
        folder: folder.id,
        size: (await stat(at)).size,
        quick,
        ...(p?.duration ? { duration: p.duration } : {}),
        ...(p?.width && p.height ? { width: p.width, height: p.height } : {}),
        ...(thumb ? { thumb } : {}),
      },
    };
  },
  calls: {
    folder: async (t) => {
      if (!t.held_by) return null;
      if (t.input.phone) return (await import("../../library/phone")).phoneTarget(t.input, t.held_by);
      const selected = t.input.folders[t.held_by];
      if (selected?.media && !t.input.held && !t.input.pull) {
        const current = (await (await import("../../library/helpers")).foldersFor(t.actor, t.input.lib, "media"))[t.held_by];
        if (!current || current.id !== selected.id || current.media !== selected.media) throw new Error("The import folder changed. Choose the folder again.");
      }
      return selected ?? null;
    },
  },
  async apply(t, r) {
    const { parseOnMac, indexOnMac } = await import("../../library/on-mac");
    const { fileSaved, soundFolder } = await import("../../library/routes");
    const { libraryDb } = await import("../../library/db");
    const device = t.held_by ?? "";
    const folder = t.input.folders[device];
    // what the computer says is checked as any index from it (a JPEG under its cap, a full path in the folder it was given)
    const x = parseOnMac({ ...r, name: t.input.filename, frames: [] });
    if (typeof x === "string") throw new Error(x);
    if (!folder || r.folder !== folder.id) throw new Error("Not the folder this save was given");
    if (t.input.phone) return (await import("../../library/phone")).phoneLanded(t.input, device, { ...x, sha256: r.sha256 });
    // a held file: its version is there already and takes this place; the server's copy stays until it is blurred or decided
    if (t.input.held) return (await import("../../library/held")).heldLanded(t.input.held, device, folder.id, x);
    // the library's own stored file: its copy is now on that computer too; the server's stays where it is
    if (t.input.pull) return (await import("../../library/held")).storedLanded(t.input.pull, device, folder.id, x);
    const d = libraryDb();
    const collectionId = t.input.sound ? soundFolder(d, t.input.lib, t.input.sound, t.actor) : undefined;
    const output = !t.input.footage && !t.input.sound && !t.input.blurredOf;
    const { saveOutput, outputMatch } = await import("../../library/outputs");
    const done = output
      ? (outputMatch(d, t.input.lib, r.sha256, x.quick, x.size) ??
        saveOutput(d, t.input.lib, t.actor, {
          name: t.input.filename,
          sha: r.sha256 ?? "mac:" + x.quick,
          size: x.size,
          quick: x.quick,
          device,
          path: x.path,
          sources: t.input.sources,
          probe: { width: x.width, height: x.height, duration: x.duration },
        }))
      : await indexOnMac(t.input.lib, t.actor, {
          ...x,
          device,
          folder: folder.id,
          ...(collectionId ? { collectionId } : {}),
          ...(t.input.blur ? { blur: t.input.blur } : {}),
          ...(t.input.blurredOf ? { blurredOf: t.input.blurredOf } : {}),
        });
    if (output && "versionId" in done) {
      const now = Date.now();
      d.prepare(
        `INSERT OR REPLACE INTO version_places
        (version_id,device,folder_id,path,state,bytes,quick,sha256,source,confirmed_at,checked_at,verified_at)
        VALUES (?,?,?,?,'verified',?,?,?,'save',?,?,?)`,
      ).run(done.versionId, device, folder.id, x.path, x.size, x.quick, r.sha256 ?? null, now, now, now);
      if (x.thumb && !d.prepare("SELECT 1 FROM output_files WHERE version_id = ? AND kind = 'thumb'").get(done.versionId)) {
        const { randomUUID } = await import("node:crypto");
        const { mkdir, writeFile } = await import("node:fs/promises");
        const { env } = await import("../../lib/env");
        const { blobs } = await import("../../library/db");
        const scratch = path.join(env.dataDir, "library", "staging");
        await mkdir(scratch, { recursive: true });
        const thumbFile = path.join(scratch, `${done.versionId}-thumb-${randomUUID()}.jpg`);
        try {
          await writeFile(thumbFile, Buffer.from(x.thumb, "base64"));
          const key = `libraries/${t.input.lib}/outputs/${done.versionId}/thumb.jpg`;
          const { bytes } = await blobs.put(key, thumbFile);
          d.prepare("INSERT OR IGNORE INTO output_files (version_id, kind, storage_key, bytes) VALUES (?, 'thumb', ?, ?)").run(done.versionId, key, bytes);
        } finally {
          await rm(thumbFile, { force: true }).catch(() => {});
        }
      }
    }
    if (!output && "versionId" in done) fileSaved(d, done.assetId, done.versionId, t.actor, t.input);
    await rm(t.input.staged, { force: true });
    const asset = "assetId" in done ? done.assetId : "duplicateOf" in done ? done.duplicateOf : null;
    const version = asset && (d.prepare("SELECT current_version_id AS v FROM delivery_items WHERE id = ?").get(asset) as { v: string } | undefined)?.v;
    if (asset && version && t.input.after) await followUp(t.actor, t.input, asset, version);
    // a chat's card for it (use_file) ends: it is there now
    const { workEnded } = await import("../../assistant");
    workEnded(t.actor, `library-save:${t.ref}`, { status: "done", detail: "Saved", ...(asset ? { href: `/library?library=${t.input.lib}&asset=${asset}` } : {}) });
  },
  // a held or stored file is never dropped (pullStored asks again): a held one stays held, and its clip says why it was not copied (GET /api/library/:id/intake)
  failed: (t, error) => (t.input.held || t.input.pull || t.input.phone ? undefined : void dropped(t, error).catch((e: unknown) => console.warn("[library-save] not told:", e instanceof Error ? e.message : e))),
});

/** What the save was for, once the file is there: its Finals piece, a sound effect's tags, the voice's edit. */
async function followUp(actor: string, input: LibrarySaveInput, assetId: string, versionId: string): Promise<void> {
  const a = input.after!;
  if ("finals" in a) {
    const { addToFinals, linkFinalsPiece } = await import("../../library/finals");
    const out = await addToFinals(a.finals, { versionId });
    if (out.ok && a.session) await linkFinalsPiece(out.pieceId, a.session, a.doc, a.finals.owner, a.finals.pieceKind ?? null);
    if (out.ok && a.export) await (await import("../../exports")).finalsLanded(a.export, out.pieceId);
    if (!out.ok) console.warn(`[library-save] ${input.filename} not put in Finals: ${out.error}`);
  } else if ("sfx" in a) {
    const { libraryDb } = await import("../../library/db");
    const d = libraryDb();
    d.prepare("INSERT OR IGNORE INTO asset_tags (asset_id, tag, source) VALUES (?, ?, 'ai')").run(assetId, a.sfx.type);
    d.prepare("INSERT OR IGNORE INTO asset_sources (asset_id, url, license, author, at) VALUES (?, ?, ?, ?, ?)").run(assetId, a.sfx.source, a.sfx.license, a.sfx.author, Date.now());
  } else {
    if ("alignment" in a) (await import("../../editor/voice-alignment")).saveAlignment(versionId, a.alignment);
    if (a.edit) await (await import("../../editor/voice")).editFromVoice(actor, versionId, a.edit, a.projectId);
  }
}

/** It failed for good or waited too long: its bytes go, and the person hears it was dropped, naming the file. */
async function dropped(t: TaskRow & { input: LibrarySaveInput }, error: string): Promise<void> {
  await rm(t.input.staged, { force: true });
  const say = `“${t.input.filename}” was not saved to your Media Library: ${error === TASK_EXPIRED ? `no computer of yours was online within ${WAIT_DAYS} days` : error.replace(/\.$/, "")}. Save it again when your computer is on.`;
  const { workEnded } = await import("../../assistant");
  if (workEnded(t.actor, `library-save:${t.ref}`, { status: "failed", detail: "Not saved", say })) return;
  const { notifyWorkshopOwner } = await import("../../review");
  await notifyWorkshopOwner(t.actor, { kind: "failed", by: "Media Library", name: t.input.filename, text: say, href: "/library", ref: `library-save:${t.ref}` });
}
