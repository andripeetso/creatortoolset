import { randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { DESIGN_FORMATS, designName, type Design, type DesignAnswer, type DesignFont, type DesignListed, type DesignPage } from "../../contracts/design";
import type { AnimationStylesView } from "../../contracts/editor-styles";
import { pictureIds } from "../../src/lib/design/paint";
import { everyLayer, findLayer } from "../../src/lib/design/tree";
import { CAROUSEL_SECTIONS, inDesignWorkspace, LOOK_LISTED, NATIVE_VIEWING } from "../lib/design-guidance";
import { resolveFontsDir } from "../export";
import { currentWorkspaceId } from "../lib/workspace-scope";
import { pictureAt, pictureBody, pictureLink, shellQuoted } from "../picture-link";
import type { editHistory } from "../lib/designer-edits";
import { saveStyle } from "./editor-styles";
import { type Args, pick, str, ToolError, type ToolContext, type ToolModule, when } from "./types";

// The Designer's tools, for the AI that designs: find a design, read it, start one, change it. The AI designs the
// frames itself. design_get is the only one a description has to explain in full: its answer carries how a design
// is written and changed (api/designs.ts HOW), each frame as a picture, and a look's pictures when one is asked
// for, so nothing about the format rides on a turn that designs nothing. What the AI writes goes through
// POST /api/designs/:id/pages, checked like everything else that is saved (api/lib/design-check.ts), with a
// carousel slide's words held. The person sees the frames change in the open designer and takes it back with ⌘Z.

type Frame = Args & { id: string; n: number };
type WorkshopSource = { slides?: Array<{ id: string; words: string }>; workshop_version?: string };
type ForAi = Args & WorkshopSource & { id: string; name: string; updatedAt: number; frames: (Frame & DesignPage)[]; pictures: { id: string; what: string }[]; look?: { name: string; brief?: string; pictures: Array<{ what: string; jpeg: string }>; more?: string } | string };
type Look = { pending?: string; pictures: Array<{ page: number; width?: number; jpeg: string; spills: string[]; drawn?: string[] }>; why?: string };
type Image = { text: string; jpeg: string };

const enc = (v: unknown) => encodeURIComponent(String(v));
const about = (origin: string, d: { id: string; name: string }, frames: number) => ({ id: d.id, name: d.name, link: `${origin}/design/${d.id}`, frames });
/** A design that still has the name it was started with ("Untitled canvas", "Untitled design"): the AI that designs in it names it. */
const unnamed = (d: { name: string }) => (/^untitled\b/i.test(d.name.trim()) ? { unnamed: `The design is still called "${d.name}": give it a short name for what is on it (design_update with id and name).` } : {});

/** The frames as they are drawn: each as a picture the AI is shown (six at a time), and the words that do not fit their box. Where no picture can be made, the answer says why. */
async function seen(ctx: ToolContext, at: string, frames: readonly Frame[], since: number, only?: readonly string[], width?: number): Promise<{ said: Args; images: Image[] }> {
  const ask = only?.length ? frames.filter((f) => only.includes(f.id)) : frames;
  if (only?.length && !ask.length) return { said: { no_pictures: "No matching frames." }, images: [] };
  const look = await ctx.json<Look>(`${at}/look?since=${since}${width ? `&width=${width}` : ""}&frames=${ask.map((f) => enc(f.id)).join(",")}`).catch((): Look => ({ pictures: [], why: "No pictures of the frames could be made" }));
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
      ...(missed.length ? { not_pictured: `Six frames are pictured at a time. To see the others, call design_get with this id${width ? `, preview_width ${width}` : ""} and frames: ${JSON.stringify(missed)}` } : {}),
    },
    images: look.pictures.map((p) => ({ text: `${named(p.page)}${p.width ? ` at ${p.width} px wide` : " as it is drawn"}:`, jpeg: p.jpeg })),
  };
}

/** How an AI puts video in a design with the Designer's engine (apps/designer-native video.rs): what design_get answers to video: true. */
const DESIGNER_VIDEO = `Video: a video fills a layer as a picture does, so a frame can be a video with words over it, or hold one in a small box. image.place takes the file with x, y, width, height and parent (the frame); with target it goes on a layer that is already there, and that layer's shape and corner radius crop it (a rounded rectangle, an ellipse). Layers above it in the frame lie over it: words, shapes, a darker rectangle for contrast. It plays from its start and repeats, and the motion. commands add keyframes on the page's timeline (a title fading in). The user's own footage: media_search and media_get give a clip's local_path when the file is on this computer. The Designer plays H.264: \`ct-designer movie <file> --out <copy>.mp4\` makes any phone or camera movie playable (upright, at most 1080p), and --start <seconds> --duration <seconds> take a part of it. \`ct-designer video <file>\` lists the frames that move and how long each plays (the animation timeline or longest video, extended through the last audible Motion track). A PNG export shows a video's first picture only, so look at moments of the real thing: \`ct-designer video <file> --frame <id> --at <seconds> --out <name>.png\`. \`ct-designer video <file> --frame <id> --out <name>.mp4\` exports the frame with audio by default. A still frame with Motion narration also exports as a video. The last picture holds while longer narration finishes. To choose the mix, use node.set on the frame with props.pluginData containing {"creatorToolset.mp4Audio":"prototype"}. Use "all" to include all visible videos with sound and Motion audio, "prototype" to respect video mutes, or "silent" to omit audio. Check the returned audio boolean and verify the exported track with \`ffprobe -v error -select_streams a -show_entries stream=codec_name,duration <name>.mp4\`. Both take --font <file> for each font file the words are set in. Hand a frame's video in with its PNG (design_file's videos), and the user has it at once; without it the Mac app draws it when they press Export.`;

/**
 * How an AI works on a design the Mac app's Designer keeps: on its own computer, with the Designer's engine from its
 * shell (apps/designer-native: ct-designer is the whole engine, every menu item a command), on the design's document.
 * It rides on design_get's answer for such a design, like HOW for the others.
 */
const DESIGNER_HOW = `This design is a document of the Designer, the design tool in the Creator Toolset Mac app. You change it yourself with the Designer's own engine: ct-designer, in the shell of the computer you run on (the Mac app puts it on your PATH; "command not found" means the Mac app there is older than the Designer: say that updating the app brings it, and stop).
1. Get the document: run document.run in your working folder. Each download prints a new file path. Use that path as <file>.
2. Read it: \`ct-designer info <file>\` lists its pages and top-level objects with their ids. Work on designer.page when given, even if the file opens on another page. Use designer.frames for the individual slides. Each section field identifies the containing Section by ID and name. Preview individual slides with the frame export below and look at them with your file-reading tool.
3. Change it: \`ct-designer run script.json --in <file> --out <file> --in-place\` runs a JSON array of steps, each {"command", "params", "as"?}; {"$ref": "<an earlier step's as>"} in a later step's params is the id that step made, so one script builds a whole frame. Every menu item and tool of the Designer is a command: \`ct-designer commands | grep -i <word>\` finds them with their parameters (node.create, node.set, node.get, image.place for a picture file, frame.create, and the text., layout., effect., component. and style. families). Nothing is out of reach: auto layout, components and variants, masks, gradients, effects, vector shapes, styles and variables.
4. For custom fonts, run text.loadFont, edits and file.export together in one script. A separate export process forgets these fonts. ${NATIVE_VIEWING}
5. Hand it back: design_file with id, path (the document), frames (the PNG of each frame, in the updated Section and slide order) and based_on (designer.saved_at below). Include workshop_version when given, then run the command it answers with.
A carousel is frames of one size side by side on one page (1080 × 1350 for Instagram), in their reading order from the left.
A frame can hold video too, behind its words or in a box, and be handed in as one: design_get with video: true says how.`;

/**
 * The fonts a design may be set in, for an AI that builds its document with ct-designer: this app's own font files
 * and the person's, fetched into ./fonts by one command. They are the server's files, not fonts of the computer the
 * AI runs on, so the engine there draws another font in their place unless it is handed them.
 */
async function designerFonts(ctx: ToolContext): Promise<{ run: string; how: string } | null> {
  const dir = resolveFontsDir();
  const app = dir ? (await readdir(dir).catch(() => [] as string[])).filter((f) => /^[A-Za-z0-9._-]+\.(ttf|otf)$/.test(f)).sort() : [];
  const own = (await ctx.json<{ fonts: DesignFont[] }>("/api/designs/fonts").catch(() => ({ fonts: [] as DesignFont[] }))).fonts;
  if (!app.length && !own.length) return null;
  const get = [
    ...(app.length ? [`curl -sS --fail --remote-name-all ${app.map((f) => `'${ctx.origin}/fonts/${f}'`).join(" ")}`] : []),
    ...own.map((f) => `curl -sS --fail -OJ '${ctx.origin}/api/upload/picture/${pictureLink({ user: ctx.user.username, name: f.family, font: f.id })}'`),
  ];
  return {
    run: `mkdir -p fonts && cd fonts && ${get.join(" && ")}`,
    how: `run fetches this app's fonts and the user's own (${own.length ? own.map((f) => f.family).join(", ") : "they have added none"}) into ./fonts; use them for the user's brand. A font is there only in the run that loads it: start a script that sets or draws words in one with {"command":"text.loadFont","params":{"path":"<the font file's full path>"}}, and draw the frames in that same script with a step each, {"command":"file.export","params":{"ids":[<the frame's id>],"format":"png","path":"<full path>.png"}}: ct-designer export in a later run would draw another font in its place. A font installed on the computer you run on needs none of this.`,
  };
}

/** A design's name as a file's, for the command that fetches its document. */
const fileOf = (name: string) => `${name.replace(/[^\p{L}\p{N} _-]+/gu, " ").trim().replace(/\s+/g, "-") || "design"}.figcraft`;

/** A frame as an outline: its size and words, and each layer's id, kind, name, group, auto layout and sizing, how it combines or masks, what component it is or shows, and words (cut at 120 letters), a group's own layers inside it, without how anything looks. */
const outlineLayers = (layers: unknown): Args[] =>
  ((Array.isArray(layers) ? layers : []) as Args[]).map((l) => ({
    ...pick(l, ["id", "type", "name", "group", "box", "boolean", "mask", "layout", "sizing", "absolute", "component", "set", "variant", "instance", "bind"]),
    ...(typeof l.text === "string" ? { text: l.text.length > 120 ? `${l.text.slice(0, 120)}…` : l.text } : {}),
    ...(l.hidden ? { hidden: true } : {}),
    ...(Array.isArray(l.layers) ? { layers: outlineLayers(l.layers) } : {}),
  }));
const outlined = (f: Frame) => ({ ...pick(f, ["id", "n", "name", "w", "h", "words"]), layers: outlineLayers(f.layers) });

// A new native carousel can go straight from design_make to design_file without reading pages.
// Return the workspace's brief even on that path. Reference pictures remain available by name.
async function carouselBriefs(ctx: ToolContext, project?: string) {
  const list = await inDesignWorkspace(ctx.user, project, () => ctx.json<AnimationStylesView>("/api/designs/styles")).catch(() => null);
  const styles = list?.styles.filter((s) => s.brief.trim() || s.pictures.length);
  if (!styles?.length) return {};
  return {
    carousel_styles: styles.map((s) => ({
      name: s.name,
      brief: styles.length === 1 ? s.brief : s.brief.trim().slice(0, LOOK_LISTED),
      pictures: s.pictures.length,
    })),
  };
}

export const designTools: ToolModule = {
  defs: [
    {
      name: "design_get",
      description:
        "The Designer: the user's designs, each a canvas of frames (carousel slides, covers, thumbnails: pictures, and a frame can hold video too, a video behind its words or in a box, and be exported as one) made of layers they edit by hand. With no id it lists them. Recent manual changes appear in manual_edits with before and after values. For older saves, pass manual_edits.more_before as edits_before. With an id (as in /design/<id>) it gives every frame with its layers and a picture of it, and how to design and change them; look: a look's name adds that look's pictures; frames: the ids to picture (strings, including numeric ids). Optional preview_width in pixels shows the saved frames at viewing size, e.g. 360 for a phone feed. outline: true gives ids, kinds, names and words only, no pictures (a big design); video: true says only how a frame holds video.",
      inputSchema: { type: "object", properties: { id: str, look: str, edits_before: { type: "integer" }, edits_at: { type: "integer", description: "Pass a preview's at value to read that one manual save in full, without frames." }, picture_request: str, preview_width: { type: "integer", minimum: 1 }, frames: { type: "array", items: str }, outline: { type: "boolean" }, video: { type: "boolean" } } },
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
      name: "design_file",
      description:
        "Hand in a Designer document you made or changed on the computer you run on (with ct-designer, as design_get says for a design the Designer keeps): path, the document's full path; frames, one full PNG path per slide in reading order (Sections top to bottom, slides left to right). Keep the named Sections in the document and omit their backgrounds from the exports; id, the design it replaces, with based_on (designer.saved_at for a native document, saved_at from design_make or design_get for original pages) and workshop_version when given; no id starts a new design called name. Image layers named [Generated] or [Source] followed by a credit carry those notes into design_get. videos, when frames move: one entry for each frame in the same order, the full path of that frame's MP4 (ct-designer video) or \"\" for a still. It answers with one command to run in your shell.",
      inputSchema: { type: "object", properties: { id: str, name: str, path: str, frames: { type: "array", items: str }, videos: { type: "array", items: str }, based_on: { type: "number" }, workshop_version: str }, required: ["path", "frames"] },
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
      if (a.video === true) return { designer_video: DESIGNER_VIDEO };
      if (!a.id) {
        const all = await ctx.json<DesignListed[]>("/api/designs");
        // what each was made from, by its title when that piece or library item is still there, and the brand project it is in
        const from = (d: DesignListed) =>
          !d.from ? "" : `${"session" in d.from ? "a Workshop piece" : d.from.t === undefined ? "a library photo" : "a video"}${d.madeFrom ? `: ${d.madeFrom}` : ""}`;
        // for a design built with ct-designer from nothing: the fonts it may be set in
        const fonts = await designerFonts(ctx);
        return { carousel_layout: CAROUSEL_SECTIONS, ...await carouselBriefs(ctx), designs: all.map((d) => ({ ...about(ctx.origin, d, d.pages), ...pick({ from: from(d), project: d.projectName ?? "", changed: when(d.updatedAt) }, ["from", "project", "changed"]) })), ...(fonts ? { designer_fonts: fonts } : {}) };
      }
      if (typeof a.picture_request === "string") {
        const result = await ctx.json<{ id?: string; wait?: string }>(`/api/designs/${enc(a.id)}/pictures/requests/${enc(a.picture_request)}`);
        return result.id ? { id: a.id, picture_added: result.id } : { id: a.id, picture_pending: a.picture_request, wait: result.wait };
      }
      const at = `/api/designs/${enc(a.id)}`;
      if (typeof a.edits_at === "number")
        return { manual_edits: await ctx.json(`${at}/edits?at=${a.edits_at}`) };
      const width = a.preview_width;
      if (width !== undefined && (typeof width !== "number" || !Number.isSafeInteger(width) || width < 1))
        throw new ToolError("Give preview_width as a positive whole number of pixels.");
      const asked = Array.isArray(a.frames) ? a.frames.map(String) : [];
      // one the Mac app's Designer keeps: its document is the design, and the AI works on that (DESIGNER_HOW)
      const kept = await ctx.json<Design>(at);
      const before = typeof a.edits_before === "number" ? "?before=" + a.edits_before : "";
      const edits = await ctx.json<Awaited<ReturnType<typeof editHistory>>>(at + "/edits" + before);
      const manual = edits.saves.length ? { manual_edits: edits } : {};
      if (kept.native) {
        const link = pictureLink({ user: ctx.user.username, name: kept.name, design: kept.id, native: "doc", read: true, since: kept.native.at });
        // Each invocation gets its own folder, even if the same command is run again after editing.
        const target = shellQuoted(fileOf(kept.name));
        const download = `(dir=$(mktemp -d ./designer-XXXXXXXX) || exit 1; file="$dir"/${target}; if curl -sS --fail -o "$dir/.partial" '${ctx.origin}/api/upload/picture/${link}' && mv "$dir/.partial" "$file"; then printf '%s\\n' "$file"; else rm -f "$dir/.partial"; rmdir "$dir"; exit 1; fi)`;
        const fonts = await designerFonts(ctx);
        // the look it is designed in still counts: its words and pictures, as for any design
        const source = await ctx.json<ForAi>(`${at}/pages${a.look ? `?look=${enc(a.look)}` : ""}`).catch(() => null);
        const drawn = width && !a.outline
          ? await seen(ctx, at, kept.native.frames.map((f, i) => ({ id: String(f.id ?? i + 1), n: i + 1 })), kept.updatedAt, asked, width)
          : { said: {}, images: [] };
        const styled = typeof source?.look === "object" ? source.look : null;
        return {
          ...manual,
          id: kept.id,
          name: kept.name,
          link: `${ctx.origin}/design/${kept.id}`,
          designer: {
            saved_at: kept.native.at,
            page: kept.native.page,
            saved: when(kept.native.at),
            frames: kept.native.frames.map((f, n) => ({ n: n + 1, id: f.id, name: f.name, w: f.w, h: f.h, ...(f.section ? { section: f.section } : {}), ...(f.pictureSources ? { picture_sources: f.pictureSources } : {}) })),
            document: { run: download, good_for: "one hour" },
            ...(fonts ? { fonts } : {}),
          },
          how: DESIGNER_HOW,
          ...(typeof source?.look === "string" ? { look: source.look } : {}),
          ...(kept.from && "session" in kept.from ? {
            workshop_version: source?.workshop_version ?? "unavailable",
            workshop: { ...kept.from, slides: source?.slides?.map(({ words }, i) => ({ n: i + 1, words })) },
          } : {}),
          ...(styled ? { look: { name: styled.name, ...(styled.brief ? { brief: styled.brief } : {}), pictures: styled.pictures.length, ...(styled.more ? { more: styled.more } : {}) } } : {}),
          ...drawn.said,
          _images: [...(styled?.pictures ?? []).map((p, n) => ({ text: `The look "${styled!.name}", picture ${n + 1}: ${p.what}.`, jpeg: p.jpeg })), ...drawn.images],
        };
      }
      const read = await ctx.json<ForAi>(`${at}/pages${a.look ? `?look=${enc(a.look)}` : ""}`);
      const look = typeof read.look === "object" ? read.look : null;
      const snapshot = { ...manual, id: read.id, name: read.name, saved_at: read.updatedAt, slides: read.slides, workshop_version: read.workshop_version };
      if (a.outline === true)
        return { ...snapshot, link: `${ctx.origin}/design/${read.id}`, styles: read.styles, frames: read.frames.filter((f) => !asked.length || asked.includes(f.id)).map(outlined), more: "A frame's layers in full, and its picture: design_get with this id and frames: [its id]. How layers and the design's styles (brand colours and type, named once) are written comes with a read without outline." };
      const drawn = await seen(ctx, at, read.frames, read.updatedAt, asked, width);
      // asked for some frames: those alone, as they are and as they are drawn (the rest was read before)
      if (asked.length) {
        const frames = read.frames.filter((f) => asked.includes(f.id));
        const ids = new Set(frames.flatMap((f) => [f, ...everyLayer(f.layers)].flatMap(pictureIds)));
        const pictures = read.pictures.filter((p) => ids.has(p.id));
        return { ...snapshot, frames, pictures, ...drawn.said, _images: drawn.images };
      }
      return {
        ...read,
        ...manual,
        saved_at: read.updatedAt,
        link: `${ctx.origin}/design/${read.id}`,
        // the look's pictures go as pictures, after the answer
        ...(look ? { look: { name: look.name, ...(look.brief ? { brief: look.brief } : {}), pictures: look.pictures.length, ...(look.more ? { more: look.more } : {}) } } : {}),
        ...drawn.said,
        _images: [...(look?.pictures ?? []).map((p, n) => ({ text: `The look "${look!.name}", picture ${n + 1}: ${p.what}.`, jpeg: p.jpeg })), ...drawn.images],
      };
    },
    design_file: async (a, ctx) => {
      const full = (p: unknown): p is string => typeof p === "string" && path.isAbsolute(p) && !/[\r\n\0]/.test(p);
      if (!full(a.path)) throw new ToolError("Give the document's full path on the computer you run on, such as /Users/you/designs/carousel.figcraft.");
      if (!Array.isArray(a.frames) || !a.frames.every(full)) throw new ToolError("Give frames as the PNG paths of every slide in reading order. Use [] for an empty canvas.");
      const frames = a.frames as string[];
      const videos = a.videos === undefined ? [] : a.videos;
      if (!Array.isArray(videos) || (videos.length > 0 && videos.length !== frames.length) || !videos.every((v) => v === "" || full(v))) {
        throw new ToolError('Give videos in the frames\' order, one entry for each frame: the full path of the MP4 of a frame that moves, "" for a still.');
      }
      const name = typeof a.name === "string" ? designName(a.name) : "";
      // Reserve an id locally. A failed command must not leave a blank design or rename an existing one.
      const current = a.id ? await ctx.json<Design>(`/api/designs/${enc(a.id)}`) : null;
      if (current && !Number.isSafeInteger(a.based_on)) {
        throw new ToolError("Call design_get and pass designer.saved_at (saved_at for original pages) as based_on.");
      }
      const linked = current?.from && "session" in current.from;
      if (linked && !a.workshop_version) throw new ToolError("Call design_get and pass workshop_version with the slide words you used.");
      const workspace = current ? undefined : await currentWorkspaceId(ctx.user);
      const d = { id: current?.id ?? randomUUID(), name: name || current?.name || "Untitled design" };
      const to = { user: ctx.user.username, design: d.id, revision: randomUUID(), count: frames.length, turn: ctx.turn };
      const put = (file: string, link: string) => `curl -sS --fail-with-body -X POST -H 'Content-Type: application/octet-stream' --data-binary @${shellQuoted(file)} '${ctx.origin}/api/upload/picture/${link}'`;
      const run = [
        put(a.path, pictureLink({ ...to, name: current ? name : d.name, native: "doc", create: !current, workspace, page: current?.native?.page,
          workshopVersion: linked ? String(a.workshop_version) : undefined,
          since: current?.native ? Number(a.based_on) : 0, source: current && !current.native ? Number(a.based_on) : undefined })),
        ...frames.map((f, n) => put(f, pictureLink({ ...to, name: "", native: n }))),
        ...(videos as string[]).flatMap((v, n) => (v ? [put(v, pictureLink({ ...to, name: "", native: n, video: true }))] : [])),
      ].join(" && ");
      return {
        ...about(ctx.origin, d, frames.length),
        run,
        then: "Run this command. It succeeds once the document and every slide arrive. Retry the same command for an interrupted upload. If the design changed, use design_get and edit that revision. For a new edit call design_file with this id, based_on and any workshop_version. Give the user the link after success.",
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
        if (had) {
          const { slides, workshop_version } = await ctx.json<ForAi>(`/api/designs/${had.id}/pages`);
          return { ...about(ctx.origin, had, had.native ? had.pages : slides?.length ?? had.pages), slides, workshop_version,
            saved_at: had.native?.at ?? had.updatedAt, existed: true, next: "Use design_get with this id for the existing design before editing." };
        }
      }
      const size = hasCustomSize ? { w: a.w, h: a.h } : {};
      const hasT = typeof a.t === "number" && Number.isFinite(a.t);
      const d = await ctx.json<Design & WorkshopSource>(
        "/api/designs",
        "POST",
        piece
          ? { format: a.format ?? (hasCustomSize ? "custom" : "portrait"), ...size, session: a.session, doc: a.doc, withSlideWords: true, ...(a.name ? { name: a.name } : {}) }
          : a.version
            ? { format: a.format ?? (hasCustomSize ? "custom" : "cover"), ...size, version: a.version, wait: true, ...(hasT ? { t: a.t } : {}), ...(a.title ? { title: a.title } : {}), ...(a.name ? { name: a.name } : {}) }
            : { format: a.format ?? "custom", ...size, blank: true, name: a.name, pages: a.pages },
      );
      return { ...about(ctx.origin, d, d.slides?.length ?? d.pages.length), ...await carouselBriefs(ctx, d.project), how: NATIVE_VIEWING, saved_at: d.updatedAt, slides: d.slides, workshop_version: d.workshop_version };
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
          const from = await pictureAt(picArg.path, ctx.origin, { user: ctx.user.username, name: "", design: String(a.id), generated: picArg.generated === true }).catch((e: unknown) => {
            throw new ToolError(e instanceof Error ? e.message : String(e));
          });
          if ("command" in from) return { id: a.id, run: from.command, then: "Run this command as it is in your shell: it answers picture_added, the picture's id in this design, for an image layer in your next change. Nothing else of this call was done. The link works for an hour." };
          picture = (await ctx.json<{ id: string }>(`${at}/pictures`, "POST", { ...pictureBody(from.bytes), generated: picArg.generated === true })).id;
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
  steps: { design_get: "Looking at the design", design_make: "Starting the design", design_update: "Designing", design_file: "Handing in the design" },
  // the design as a card under the reply: it opens in the designer
  work: (name, _a, r) =>
    name !== "design_get" && name !== "design_file" && r.id && r.link ? { card: { id: `design:${String(r.id)}`, kind: "link", title: String(r.name ?? "Design"), href: `/design/${String(r.id)}`, status: "done", detail: `Design: ${String(r.frames)} ${r.frames === 1 ? "frame" : "frames"}` } } : null,
};
