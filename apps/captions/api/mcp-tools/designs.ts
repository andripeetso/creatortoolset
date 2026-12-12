import { DESIGN_FORMATS, type Design, type DesignAnswer, type DesignListed } from "../../contracts/design";
import { findLayer } from "../../src/lib/design/tree";
import { pictureAt, pictureBody } from "../picture-link";
import { saveStyle } from "./editor-styles";
import { type Args, pick, str, ToolError, type ToolContext, type ToolModule, when } from "./types";

// The Designer's tools, for the AI that designs: find a design, read it, start one, change it. The AI designs the
// frames itself. design_get is the only one a description has to explain in full: its answer carries how a design
// is written and changed (api/designs.ts HOW), each frame as a picture, and a look's pictures when one is asked
// for, so nothing about the format rides on a turn that designs nothing. What the AI writes goes through
// POST /api/designs/:id/pages, checked like everything else that is saved (api/lib/design-check.ts), with a
// carousel slide's words held. The person sees the frames change in the open designer and takes it back with ⌘Z.

type Frame = Args & { id: string; n: number };
type ForAi = Args & { id: string; name: string; updatedAt: number; frames: Frame[]; look?: { name: string; brief?: string; pictures: Array<{ what: string; jpeg: string }>; more?: string } | string };
type Look = { pending?: string; pictures: Array<{ page: number; jpeg: string; spills: string[]; drawn?: string[] }>; why?: string };
type Image = { text: string; jpeg: string };

const enc = (v: unknown) => encodeURIComponent(String(v));
const about = (origin: string, d: { id: string; name: string }, frames: number) => ({ id: d.id, name: d.name, link: `${origin}/design/${d.id}`, frames });
/** A design that still has the name it was started with ("Untitled canvas", "Untitled design"): the AI that designs in it names it. */
const unnamed = (d: { name: string }) => (/^untitled\b/i.test(d.name.trim()) ? { unnamed: `The design is still called "${d.name}": give it a short name for what is on it (design_update with id and name).` } : {});

/** The frames as they are drawn: each as a picture the AI is shown (six at a time), and the words that do not fit their box. Where no picture can be made, the answer says why. */
async function seen(ctx: ToolContext, at: string, frames: readonly Frame[], since: number, only?: readonly string[]): Promise<{ said: Args; images: Image[] }> {
  const ask = only?.length ? frames.filter((f) => only.includes(f.id)) : frames;
  const look = await ctx.json<Look>(`${at}/look?since=${since}&frames=${ask.map((f) => enc(f.id)).join(",")}`).catch((): Look => ({ pictures: [], why: "No pictures of the frames could be made" }));
  const named = (n: number) => {
    const f = frames.find((x) => x.n === n);
    return `Frame ${n}${f ? ` (id ${f.id})` : ""}`;
  };
  const spills = look.pictures.flatMap((p) => p.spills.map((s) => `${named(p.page)}: ${s}`));
  const drawn = look.pictures.flatMap((p) => (p.drawn ?? []).map((s) => `${named(p.page)}: ${s}`));
  // the frames beyond the six: named, with how to see them
  const missed = look.pictures.length ? ask.filter((f) => !look.pictures.some((p) => p.page === f.n)).map((f) => f.id) : [];
  return {
    said: {
      ...(spills.length ? { does_not_fit: spills } : {}),
      ...(drawn.length ? { as_drawn: drawn } : {}),
      ...(look.pending ? { preview_pending: look.pending } : {}),
      ...(look.pictures.length ? {} : { no_pictures: look.why ?? "No pictures of the frames could be made" }),
      ...(missed.length ? { not_pictured: `Six frames are pictured at a time. To see the others, call design_get with this id and frames: ${JSON.stringify(missed)}` } : {}),
    },
    images: look.pictures.map((p) => ({ text: `${named(p.page)} as it is drawn:`, jpeg: p.jpeg })),
  };
}

/** A frame as an outline: its size and words, and each layer's id, kind, name, group, auto layout and sizing, how it combines or masks, what component it is or shows, and words (cut at 120 letters), a group's own layers inside it, without how anything looks. */
const outlineLayers = (layers: unknown): Args[] =>
  ((Array.isArray(layers) ? layers : []) as Args[]).map((l) => ({
    ...pick(l, ["id", "type", "name", "group", "box", "boolean", "mask", "layout", "sizing", "absolute", "component", "set", "variant", "instance", "bind"]),
    ...(typeof l.text === "string" ? { text: l.text.length > 120 ? `${l.text.slice(0, 120)}…` : l.text } : {}),
    ...(l.hidden ? { hidden: true } : {}),
    ...(Array.isArray(l.layers) ? { layers: outlineLayers(l.layers) } : {}),
  }));
const outlined = (f: Frame) => ({ ...pick(f, ["id", "n", "name", "w", "h", "words"]), layers: outlineLayers(f.layers) });

export const designTools: ToolModule = {
  defs: [
    {
      name: "design_get",
      description:
        "The Designer: the user's designs, each a canvas of frames (still pictures: carousel slides, covers, thumbnails; nothing here moves) made of layers they edit by hand. With no id it lists them. With an id (as in /design/<id>) it gives every frame with its layers and a picture of it, and how to design and change them; look: a look's name adds that look's pictures; frames: the ids to picture; outline: true gives ids, kinds, names and words only, no pictures (a big design).",
      inputSchema: { type: "object", properties: { id: str, look: str, picture_request: str, frames: { type: "array", items: str }, outline: { type: "boolean" } } },
    },
    {
      name: "design_make",
      description: "Start a design: blank frames (format or custom w/h, name, pages), any Workshop piece's blocks as frames (session: the Workshop project's id, and doc: the piece's id; a piece that has a design gets that one back), a cover/thumbnail from a library video frame (version: its version id, t in seconds, title), or directly from a library photo (version without t, title). A frame for a design that exists: design_update.",
      inputSchema: { type: "object", properties: { format: { type: "string", enum: DESIGN_FORMATS.map((f) => f.id) }, w: { type: "integer" }, h: { type: "integer" }, name: str, pages: { type: "integer" }, session: str, doc: str, version: str, t: { type: "number" }, title: str } },
    },
    {
      name: "design_update",
      description: "Change a design, as design_get says: frames replaces whole frames or adds new ones of any size, changes sets, adds, removes or reorders single layers (as names a new frame or layer for the changes after it; text layers may set role: meta|badge|counter|cta|brand for handles, slide counters, badges, or CTAs), sizes copies frames into other sizes, fill copies a frame once per row of words, picture copies a library photo ({ version }) or video moment ({ version, t }) in, or a picture file on the computer you run on ({ path }: one you made or cut yourself, a library photo by its local_path; JPEG, PNG or WebP under 5 MB), styles makes or changes the design's colour, text and effect styles (its brand colours and type, which layers name), name renames it (one still Untitled gets a name in the call that designs it). A part that repeats on several frames (a handle, a slide number, a badge) is one main component placed as instances, with properties for what differs: design_get says how. The answer shows the changed frames as pictures and names each change left out (changes[2]) and why.",
      inputSchema: { type: "object", properties: { id: str, frames: { type: "array", items: { type: "object" } }, changes: { type: "array", items: { type: "object" } }, sizes: { type: "object" }, fill: { type: "object" }, picture: { type: "object" }, styles: { type: "object" }, name: str }, required: ["id"] },
    },
    {
      name: "carousel_style_save",
      description: "Make or change a carousel style, a look the user keeps for their designs (id: change one). brief: only words the user typed in this chat. pictures: how many of the newest pictures they sent in this chat to add.",
      inputSchema: { type: "object", properties: { id: str, name: str, brief: str, pictures: { type: "integer" } } },
    },
  ],
  handlers: {
    carousel_style_save: saveStyle("carousel"),
    design_get: async (a, ctx) => {
      if (!a.id) {
        const all = await ctx.json<DesignListed[]>("/api/designs");
        // what each was made from, by its title when that piece or library item is still there, and the brand project it is in
        const from = (d: DesignListed) =>
          !d.from ? "" : `${"session" in d.from ? "a Workshop piece" : d.from.t === undefined ? "a library photo" : "a video"}${d.madeFrom ? `: ${d.madeFrom}` : ""}`;
        return { designs: all.map((d) => ({ ...about(ctx.origin, d, d.pages), ...pick({ from: from(d), project: d.projectName ?? "", changed: when(d.updatedAt) }, ["from", "project", "changed"]) })) };
      }
      if (typeof a.picture_request === "string") {
        const result = await ctx.json<{ id?: string; wait?: string }>(`/api/designs/${enc(a.id)}/pictures/requests/${enc(a.picture_request)}`);
        return result.id ? { id: a.id, picture_added: result.id } : { id: a.id, picture_pending: a.picture_request, wait: result.wait };
      }
      const at = `/api/designs/${enc(a.id)}`;
      const read = await ctx.json<ForAi>(`${at}/pages${a.look ? `?look=${enc(a.look)}` : ""}`);
      const look = typeof read.look === "object" ? read.look : null;
      const asked = Array.isArray(a.frames) ? a.frames.map(String) : [];
      if (a.outline === true)
        return { id: read.id, name: read.name, link: `${ctx.origin}/design/${read.id}`, styles: read.styles, frames: read.frames.filter((f) => !asked.length || asked.includes(f.id)).map(outlined), more: "A frame's layers in full, and its picture: design_get with this id and frames: [its id]. How layers and the design's styles (brand colours and type, named once) are written comes with a read without outline." };
      const drawn = await seen(ctx, at, read.frames, read.updatedAt, asked);
      // asked for some frames: those alone, as they are and as they are drawn (the rest was read before)
      if (asked.length) return { id: read.id, name: read.name, frames: read.frames.filter((f) => asked.includes(f.id)), ...drawn.said, _images: drawn.images };
      return {
        ...read,
        link: `${ctx.origin}/design/${read.id}`,
        // the look's pictures go as pictures, after the answer
        ...(look ? { look: { name: look.name, ...(look.brief ? { brief: look.brief } : {}), pictures: look.pictures.length, ...(look.more ? { more: look.more } : {}) } } : {}),
        ...drawn.said,
        _images: [...(look?.pictures ?? []).map((p, n) => ({ text: `The look "${look!.name}", picture ${n + 1}: ${p.what}.`, jpeg: p.jpeg })), ...drawn.images],
      };
    },
    design_make: async (a, ctx) => {
      const piece = !!a.session && !!a.doc;
      const hasCustomSize = typeof a.w === "number" && Number.isFinite(a.w) && typeof a.h === "number" && Number.isFinite(a.h);
      if (!piece && !a.version && !a.format && !hasCustomSize) {
        throw new ToolError("Say what to design: blank frames (format or custom w/h, and a name), a Workshop piece (session and doc), a library video frame (version and t in seconds), or a library photo (version).");
      }
      if (piece) {
        // the piece's own design, with whatever the person has done on it by hand: never a second one
        const had = (await ctx.json<DesignListed[]>(`/api/designs?session=${enc(a.session)}&doc=${enc(a.doc)}`))[0];
        if (had) return { ...about(ctx.origin, had, had.pages), existed: true };
      }
      const size = hasCustomSize ? { w: a.w, h: a.h } : {};
      const hasT = typeof a.t === "number" && Number.isFinite(a.t);
      const d = await ctx.json<Design>(
        "/api/designs",
        "POST",
        piece
          ? { format: a.format ?? (hasCustomSize ? "custom" : "portrait"), ...size, session: a.session, doc: a.doc, ...(a.name ? { name: a.name } : {}) }
          : a.version
            ? { format: a.format ?? (hasCustomSize ? "custom" : "cover"), ...size, version: a.version, wait: true, ...(hasT ? { t: a.t } : {}), ...(a.title ? { title: a.title } : {}), ...(a.name ? { name: a.name } : {}) }
            : { format: a.format ?? "custom", ...size, blank: true, name: a.name, pages: a.pages },
      );
      return about(ctx.origin, d, d.pages.length);
    },
    design_update: async (a, ctx) => {
      if (!a.id) throw new ToolError("Give the design's id: design_get lists the designs.");
      const at = `/api/designs/${enc(a.id)}`;
      // a name first: the answer and the card under the reply carry it
      const named = typeof a.name === "string" && a.name.trim() ? await ctx.json<Design>(at, "PUT", { name: a.name }) : null;
      // a picture first: it is in the design before the frames that may show it are checked
      let picture = "";
      let pictureExtra: Args = {};
      if (a.picture && typeof a.picture === "object") {
        const picArg = a.picture as Args;
        if (picArg.generate && typeof picArg.generate === "object") {
          const gen = await ctx.json<{ id: string; width?: number; height?: number; interactionId?: string; svg?: { background?: string; pieces: unknown[]; lines: unknown[]; drawing?: string; rawSvg?: string } }>(`${at}/pictures/generate`, "POST", picArg.generate);
          picture = gen.id;
          const svgSummary = gen.svg ? { ...(gen.svg.background ? { background: gen.svg.background } : {}), pieces: gen.svg.pieces, lines: gen.svg.lines, ...(gen.svg.drawing ? { drawing: gen.svg.drawing } : {}) } : undefined;
          pictureExtra = {
            ...(gen.width && gen.height ? { picture_size: { w: gen.width, h: gen.height } } : {}),
            ...(gen.interactionId ? { interaction_id: gen.interactionId } : {}),
            ...(svgSummary ? { svg: svgSummary } : {}),
          };
        } else if (picArg.path !== undefined) {
          // a file on the computer the AI runs on (one it made, or a library photo read where it is): read here when this
          // server is on that computer, else sent by the AI's own shell, which answers the picture's id
          const from = await pictureAt(picArg.path, ctx.origin, { user: ctx.user.username, name: "", design: String(a.id) }).catch((e: unknown) => {
            throw new ToolError(e instanceof Error ? e.message : String(e));
          });
          if ("command" in from) return { id: a.id, run: from.command, then: "Run this command as it is in your shell: it answers picture_added, the picture's id in this design, for an image layer in your next change. Nothing else of this call was done. The link works for an hour." };
          picture = (await ctx.json<{ id: string }>(`${at}/pictures`, "POST", pictureBody(from.bytes))).id;
        } else {
          const result = await ctx.json<{ id: string; request?: string; wait?: string }>(`${at}/pictures`, "POST", { ...picArg, wait: true });
          if (result.wait) return {
            id: a.id, picture_pending: result.request, wait: result.wait,
            then: "The computer will add it to this design if the canvas is unchanged. Continue other work. When you need it, call design_get with id and picture_request set to picture_pending. Do not sleep or poll the design. Frames and layer changes in this call have not been applied.",
          };
          picture = result.id;
        }
      }
      const added = picture ? { picture_added: picture, ...pictureExtra } : {};
      const copies = !!a.sizes || !!a.fill;
      if (picture && !a.frames && !a.changes && !copies && !a.styles) return { id: a.id, ...added };
      if (named && !a.frames && !a.changes && !copies && !a.styles) return about(ctx.origin, named, named.pages.filter((p) => !p.loose).length);
      // changes that transform a picture layer (cutout / edit / upscale) run first and rewrite into plain set changes
      const changes = Array.isArray(a.changes) ? (a.changes as Args[]).map((c) => (c && typeof c === "object" ? { ...c } : c)) : undefined;
      const picOps = (changes ?? []).filter((c) => c && (c.cutout === true || (c.cutout && typeof c.cutout === "object") || (c.edit && typeof c.edit === "object") || c.upscale));
      if (picOps.length) {
        const now = await ctx.json<Design>(at);
        for (const c of picOps) {
          const layer = findLayer(now.pages.find((p) => p.id === c.frame)?.layers ?? [], String(c.layer));
          if (layer?.type !== "image") throw new ToolError(`A picture operation is of a picture layer: ${String(c.frame)} has no picture layer ${String(c.layer)}.`);
          if (c.cutout) {
            const payload = typeof c.cutout === "object" ? (c.cutout as Args) : {};
            const wantsGemini = payload.engine === "gemini" || (typeof payload.subject === "string" && !!payload.subject.trim());
            const cut = (
              await ctx.json<{ id: string }>(`${at}/pictures/${enc(layer.picture)}/cutout`, "POST", payload).catch((e: unknown) => {
                const msg = e instanceof Error ? e.message : String(e);
                if (!wantsGemini && /mac/i.test(msg)) {
                  throw new ToolError(`${msg}. A picture's background is cut out by the Creator Toolset app on the user's own Mac, so that Mac has to be on with the app open. Nothing was changed.`);
                }
                throw new ToolError(`${msg}. Nothing was changed.`);
              })
            ).id;
            c.set = { ...(c.set as Args | undefined), picture: cut, uncut: layer.uncut ?? layer.picture };
            delete c.cutout;
          } else if (c.edit && typeof c.edit === "object") {
            const edited = await ctx.json<{ id: string }>(`${at}/pictures/${enc(layer.picture)}/edit`, "POST", c.edit);
            c.set = { ...(c.set as Args | undefined), picture: edited.id, uncut: layer.uncut ?? layer.picture };
            delete c.edit;
          } else if (c.upscale) {
            const size = c.upscale === "2K" || c.upscale === "4K" || c.upscale === "8K" ? c.upscale : "4K";
            const up = await ctx.json<{ id: string }>(`${at}/pictures/${enc(layer.picture)}/upscale`, "POST", { size });
            c.set = { ...(c.set as Args | undefined), picture: up.id, uncut: layer.uncut ?? layer.picture };
            delete c.upscale;
          }
        }
      }
      const { design, notes, touched, wrote, named: renamed } = await ctx.json<DesignAnswer & { touched: string[]; wrote: { frame: string; isNew: boolean; layers: string[] }[]; named?: Record<string, string> }>(`${at}/pages`, "POST", { frames: a.frames, changes: changes ?? a.changes, sizes: a.sizes, fill: a.fill, styles: a.styles });
      // the layers lying loose on the canvas are no frame
      const frames = design.pages.flatMap((p, k) => (p.loose ? [] : [{ id: p.id, n: k + 1 }]));
      const drawn = await seen(ctx, at, frames, design.updatedAt, touched);
      // each frame written, with the layers this call wrote in it (a frame given whole: all of them)
      const changed = wrote.map((w) => ({ frame: w.frame, n: frames.find((f) => f.id === w.frame)?.n, ...(w.isNew ? { new: true } : {}), layers: w.layers }));
      return { ...about(ctx.origin, design, frames.length), ...added, ...(a.styles ? { styles: design.styles ?? {} } : {}), changed, ...(renamed && Object.keys(renamed).length ? { named: renamed } : {}), ...(notes.length ? { notes } : {}), ...unnamed(design), ...drawn.said, ...(drawn.images.length ? { _images: drawn.images } : {}) };
    },
  },
  steps: { design_get: "Looking at the design", design_make: "Starting the design", design_update: "Designing" },
  // the design as a card under the reply: it opens in the designer
  work: (name, _a, r) =>
    name !== "design_get" && r.id && r.link ? { card: { id: `design:${String(r.id)}`, kind: "link", title: String(r.name ?? "Design"), href: `/design/${String(r.id)}`, status: "done", detail: `Design: ${String(r.frames)} ${r.frames === 1 ? "frame" : "frames"}` } } : null,
};
