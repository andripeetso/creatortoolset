import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { Design, DesignPage } from "../../contracts/design";
import { facesOf } from "../../src/lib/design/fonts";
import { textFonts } from "../../src/lib/design/runs";
import { awaitTask, startTask } from "../work/tasks";
import { paintPictures } from "../../src/lib/design/paint";
import { everyLayer } from "../../src/lib/design/tree";

/**
 * A design's pages as small pictures, for the AI that designed them to look at (GET /api/designs/:id/look). They are
 * drawn by the `design-pages` computer task (work/tasks/design-pages.ts) in a headless browser, by the same function
 * as the designer's canvas (src/lib/design/picture.ts), so what the AI sees is what the person sees.
 *
 * Best effort. A drawing that takes too long or a crash give no pictures and one line saying why: the design is saved
 * either way. Drawn on the person's Mac, the answer waits for it (DRAW_WAIT_MS): an AI that is told "look again in a
 * minute" after every change designs without ever seeing a frame. Only a Mac that does not come in that time gives no
 * pictures yet; the next look has them (kept by frame range and design revision).
 */

/**
 * How long a look waits for the person's computer to draw it, in all: over the drawing's own limit (design-pages.ts
 * TIMEOUT_MS), so one that is too slow says so here, and with a frame cut before it (designs.ts FRAME_WAIT_MS) still
 * under the minute an AI's tool call has.
 */
const DRAW_WAIT_MS = 30_000;

export interface PagePicture {
  page: number;
  /** Actual width of a viewing-size preview. */
  width?: number;
  /** base64: a JPEG, or (asked for with `png`) a PNG that keeps what is see-through */
  jpeg?: string;
  png?: string;
  /** the words on the page that do not fit their box, as the AI is told them */
  spills: string[];
  /** what the drawing worked out for each text that shrinks: the size it is drawn at and its lines (left out by an older drawing) */
  drawn?: string[];
}
/** Make a viewing copy from the actual rendered pixels. Never reflow text or change a cached drawing. */
export async function viewingCopy(bytes: Buffer, requested: number): Promise<{ jpeg: string; width: number }> {
  const { createCanvas, loadImage } = await import("@napi-rs/canvas");
  const image = await loadImage(bytes);
  const width = Math.min(image.width, requested);
  const height = Math.max(1, Math.round(image.height * width / image.width));
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "white";
  ctx.fillRect(0, 0, width, height);
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(image, 0, 0, width, height);
  return { jpeg: (await canvas.encode("jpeg", 92)).toString("base64"), width };
}

export interface Look {
  pictures: PagePicture[];
  /** A request still waiting for its drawing. A failed drawing has a reason alone. */
  pending?: string;
  /** why there are none */
  why?: string;
}

/** What the task draws: the pages asked for, their pictures and fonts by name (`files`: name → where the server has it). */
export interface DesignPagesInput {
  width: number;
  height: number;
  pages: Array<{ n: number; page: DesignPage }>;
  fonts: string[];
  files: Record<string, string>;
  /** a PNG of each page at `scale` picture pixels a design pixel, in place of a small JPEG */
  png?: { scale: number };
  key: string;
  to: string;
  revision?: number;
}

export const NO_BROWSER = "No pictures of the pages: this server has no browser to draw them with yet";
export const FETCHING = "No pictures of the pages yet: the browser that draws them is being fetched now (once, about 150 MB, from Playwright's download server; a captioned export uses the same one). Look again in a minute or two";
const DRAWING = "No pictures of the pages yet: your computer is busy with other work and has not drawn them. Carry on designing, and look again (design_get with the frames' ids) before you say it is done";

/**
 * Pictures of the pages numbered in `which` (1 = the first). `dir`: the design's pictures folder. `fonts`: the person's
 * own fonts, each family's file. `png`: each page as a PNG that keeps what is see-through, `scale` picture pixels a
 * design pixel (a UHD frame at 2: 7680 × 4320; PICTURE_SIDE_MAX a side), in place of the AI's small JPEGs. Hidden and
 * reference layers are never drawn, and their pictures never sent.
 */
export async function pagePictures(d: Design, pages: DesignPage[], which: number[], dir: string, fonts: Record<string, string> = {}, png?: { scale: number }): Promise<Look> {
  // a test draws nothing unless it asks to: a browser is not part of a unit test
  if (process.env.NODE_ENV === "test" && !process.env.DESIGN_PICTURES) return { pictures: [], why: NO_BROWSER };
  const asked = which.flatMap((n) => (pages[n - 1] ? [{ n, page: pages[n - 1]! }] : []));
  const files: Record<string, string> = {};
  const families = new Set<string>();
  for (const { page } of asked)
    for (const pic of paintPictures(page)) files[`pic-${pic}`] = path.join(dir, pic);
  for (const { page } of asked)
    for (const l of everyLayer(page.layers)) {
      if (l.type === "image" && !l.hidden && !l.reference) files[`pic-${l.picture}`] = path.join(dir, l.picture);
      // the text's own font and its runs', with every face of their families: a weight or a slant is one of those
      if (l.type === "text")
        for (const face of textFonts(l).flatMap((f) => facesOf(f, Object.keys(fonts))))
          if (fonts[face.family]) {
            families.add(face.family);
            files[`font-${face.family}`] = fonts[face.family]!;
          }
    }
  const input = { revision: d.updatedAt, width: d.width, height: d.height, pages: asked, fonts: [...families], files, ...(png ? { png } : {}) };
  const key = createHash("sha256").update(JSON.stringify(input)).digest("hex");
  // Different frame ranges can finish in either order. Each keeps just its own latest revision.
  const range = `${png ? "png-" : ""}look-${which.join("-") || "none"}`;
  const kept = path.join(dir, `.${range}.json`);
  const drawn = async () => (await readFile(kept, "utf8").then(JSON.parse, () => null)) as { key?: string; look?: Look } | null;
  const was = await drawn();
  // a drawing that failed is tried again at the next look: only pictures are kept as the answer
  if (was?.key === key && was.look?.pictures.length) return was.look;
  const by = Date.now() + DRAW_WAIT_MS;
  for (let again = false; ; again = true) {
    const r = await startTask<DesignPagesInput, Look>("design-pages", `${d.id}:${range}`, d.owner, null, { ...input, key, to: kept });
    if (r.state === "done") return r.result;
    // no computer can take it now: its line says so, and there is nothing to wait for
    if (r.line) return { pictures: [], pending: key, why: `No pictures of the pages yet: ${r.line}` };
    const state = await awaitTask(r.id, Math.max(0, by - Date.now()));
    if (state === "waiting") return { pictures: [], pending: key, why: DRAWING };
    if (state === "failed") return { pictures: [], why: "The drawing failed. Check that the computer can read the pictures, then request a new preview." };
    // drawn, or tried and not drawn: the computer's own words for why (design-pages.ts apply keeps both)
    const now = await drawn();
    if (now?.key === key && now.look) return now.look;
    // what ended was another look's drawing (one was running, or a look asked beside this one took its place): this one's turn, once
    if (again) return { pictures: [], why: "The frames changed during drawing. Read the design again for the current frames." };
  }
}
