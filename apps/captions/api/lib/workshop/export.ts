import { SESSION_STATUSES, type DocKind, type DraftKind, type DraftMeta, type Document, type ImageRef, type SessionMeta, type SessionStatus } from "./types";
import { DAY_FORMAT, PICTURE_TOKEN, carouselObsidianMarkdown, fillFrontmatter, formatDay, frontmatterBlock, obsidianFilename, pictureIds, reelObsidianMarkdown, type FrontmatterValue } from "../../../src/lib/workshop-markdown";
import { PICTURE_EXT } from "./pictures";

/** Every kind of piece becomes a note (Notes is not a piece). */
export type ObsidianKind = Exclude<DocKind, "notes">;
export const OBSIDIAN_KINDS: readonly ObsidianKind[] = ["reel", "carousel", "ad", "youtube", "newsletter", "thread", "article", "free"];

const KIND_SUFFIX: Record<ObsidianKind, string> = { reel: "Reel", carousel: "Carousel", ad: "Ad", youtube: "YouTube", newsletter: "Newsletter", thread: "Thread", article: "Article", free: "Draft" };

/**
 * The note's frontmatter: the vault's property names, the values the media property takes, and the lines in their order.
 * The public default is generic; a plug-in sets its vault's format through setObsidianFormat, and an account can override
 * it in Export → Edit exports….
 */
export interface ObsidianFormat {
  /** The media property's value for each kind of piece (a kind a plug-in omits takes the generic value). */
  media: Record<"reel" | "carousel", string> & Partial<Record<ObsidianKind, string>>;
  /** A piece's frontmatter lines in order, [property, value]; "" writes the property alone. `media` is the value for its kind. */
  frontmatter: (piece: { kind: ObsidianKind; day: string; status: string; media: string }) => Array<[string, string]>;
}

/**
 * Per-account Obsidian frontmatter settings (Settings → Content Workshop): the frontmatter as the vault writes it, with
 * its values (FRONTMATTER_VALUES: {{date}}, {{status}}, {{media}}, {{title}} …) filled in per note, how a date is written
 * (formatDay), plus the values status and media take (read back on sync).
 */
export interface ObsidianSettings {
  template: string;
  /** Optional per-kind frontmatter templates; kinds omitted fall back to `template`. */
  templates?: Partial<Record<ObsidianKind, string>>;
  dateFormat: string;
  media: Record<ObsidianKind, string>;
  statuses: Record<SessionStatus, string>;
}

export interface ObsidianOverride {
  format: ObsidianFormat;
  statuses: Map<string, string>;
  /** The account's frontmatter template; set, it replaces format.frontmatter. */
  template?: string;
  /** Optional per-kind frontmatter templates; kinds omitted fall back to `template`. */
  templates?: Partial<Record<ObsidianKind, string>>;
  dateFormat?: string;
}

const GENERIC_MEDIA: Record<ObsidianKind, string> = { reel: "reel", carousel: "carousel", ad: "ad", youtube: "youtube", newsletter: "newsletter", thread: "thread", article: "article", free: "draft" };

const GENERIC_FORMAT: ObsidianFormat = {
  media: GENERIC_MEDIA,
  frontmatter: ({ day, status, media }) => [
    ["change", day],
    ["status", status],
    ["media", media],
  ],
};

let format: ObsidianFormat = GENERIC_FORMAT;

/** The hook a plug-in uses to set the frontmatter its vault reads. `null` puts the generic format back. */
export function setObsidianFormat(next: ObsidianFormat | null): void {
  format = next ?? GENERIC_FORMAT;
}

/** The public default: each Workshop status under its plain name. Missing = draft. */
const GENERIC_STATUS: Record<SessionStatus, string> = {
  draft: "Idea",
  writing: "Writing",
  ready: "Ready",
  production: "Filming",
  editing: "Editing",
  toPost: "Ready to post",
  published: "Published",
  shelved: "Shelved",
};

let statusLabels = new Map<string, string>(Object.entries(GENERIC_STATUS));

/**
 * The hook a plug-in uses to set the Obsidian status values its vault reads (a status property list, say): one label per
 * Workshop status it names, the rest keep their generic label. `null` puts the generic labels back.
 */
export function setObsidianStatusLabels(labels: Record<string, string> | null): void {
  statusLabels = new Map(Object.entries(labels ? { ...GENERIC_STATUS, ...labels } : GENERIC_STATUS));
}

const PLACEHOLDERS = { day: "{{date}}", status: "{{status}}", media: "{{media}}" } as const;

/** The template filled in for one note, as a frontmatter block. */
export function templateHead(template: string, vars: Record<FrontmatterValue, string>): string {
  return `---\n${fillFrontmatter(template, vars)}\n---\n`;
}

/** Current effective settings (plug-in format if installed, else generic), used to seed the Settings form. */
export function defaultObsidianSettings(): ObsidianSettings {
  const statuses = {} as Record<SessionStatus, string>;
  for (const s of SESSION_STATUSES) statuses[s] = statusLabels.get(s) ?? GENERIC_STATUS[s];
  const lines = format.frontmatter({ kind: "reel", ...PLACEHOLDERS });
  return {
    template: frontmatterBlock(lines).slice(4, -5),
    dateFormat: DAY_FORMAT,
    media: Object.fromEntries(OBSIDIAN_KINDS.map((k) => [k, format.media[k] ?? GENERIC_MEDIA[k]])) as Record<ObsidianKind, string>,
    statuses,
  };
}

/** Builds a frontmatter template from legacy property names and one kind's extra detail value. */
function legacyTemplateFor(f: Record<string, unknown>, detailValue: string): string | undefined {
  const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  if (!("dateProperty" in f || "statusProperty" in f || "mediaProperty" in f || "detailsProperty" in f)) return undefined;
  const lines: Array<[string, string]> = [];
  if (str(f.dateProperty)) lines.push([str(f.dateProperty), PLACEHOLDERS.day]);
  if (str(f.detailsProperty)) lines.push([str(f.detailsProperty), detailValue]);
  if (str(f.statusProperty)) lines.push([str(f.statusProperty), PLACEHOLDERS.status]);
  if (str(f.mediaProperty)) lines.push([str(f.mediaProperty), PLACEHOLDERS.media]);
  return lines.length ? frontmatterBlock(lines).slice(4, -5) : undefined;
}

/** A template saved before templates existed: its property names and per-kind extra values, in their old order. */
function legacyTemplates(f: Record<string, unknown>): { template: string; templates?: Partial<Record<ObsidianKind, string>> } | undefined {
  const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const details = (f.details && typeof f.details === "object" ? f.details : {}) as Record<string, unknown>;
  const reelDetail = str(details.reel);
  const template = legacyTemplateFor(f, reelDetail);
  if (!template) return undefined;
  const templates: Partial<Record<ObsidianKind, string>> = {};
  if (str(f.detailsProperty)) {
    for (const kind of OBSIDIAN_KINDS) {
      if (kind === "reel" || !Object.hasOwn(details, kind)) continue;
      const val = str(details[kind]);
      if (val === reelDetail) continue;
      const kindTpl = legacyTemplateFor(f, val);
      if (kindTpl && kindTpl !== template) templates[kind] = kindTpl;
    }
  }
  return { template, ...(Object.keys(templates).length ? { templates } : {}) };
}

function cleanVal(raw: unknown): string {
  const s = typeof raw === "string" ? raw.trim().slice(0, 80) : "";
  if (/[\r\n]/.test(s)) throw new Error("Frontmatter values must be a single line");
  return s;
}

function cleanTemplate(raw: unknown): string {
  const template = (typeof raw === "string" ? raw : "").replace(/\r\n?/g, "\n").replace(/^\n+|\s+$/g, "");
  if (!template.trim()) throw new Error("Frontmatter is empty");
  if (template.length > 4000) throw new Error("Frontmatter is too long");
  if (/^---\s*$/m.test(template)) throw new Error("Leave out the --- lines");
  return template;
}

/** Validates per-account Obsidian frontmatter settings from PUT /api/workshop/obsidian-format. */
export function parseObsidianSettings(raw: unknown): ObsidianSettings {
  if (!raw || typeof raw !== "object") throw new Error("Obsidian format must be an object");
  const r = raw as Record<string, unknown>;
  const template = cleanTemplate(r.template);
  const templates: Partial<Record<ObsidianKind, string>> = {};
  if (r.templates && typeof r.templates === "object") {
    const rawTemplates = r.templates as Record<string, unknown>;
    for (const kind of OBSIDIAN_KINDS) {
      if (typeof rawTemplates[kind] === "string" && rawTemplates[kind].trim()) {
        templates[kind] = cleanTemplate(rawTemplates[kind]);
      }
    }
  }
  const rawMedia = (r.media && typeof r.media === "object" ? r.media : {}) as Record<string, unknown>;
  // a kind left empty (or one a page from before it existed never sent) keeps its default
  const media = defaultObsidianSettings().media;
  for (const kind of OBSIDIAN_KINDS) media[kind] = cleanVal(rawMedia[kind]) || media[kind];
  const rawStatuses = (r.statuses && typeof r.statuses === "object" ? r.statuses : {}) as Record<string, unknown>;
  const statuses = {} as Record<SessionStatus, string>;
  for (const s of SESSION_STATUSES) {
    const v = cleanVal(rawStatuses[s]);
    if (!v) throw new Error("Fill in a value for every status");
    statuses[s] = v;
  }
  return {
    template,
    ...(Object.keys(templates).length ? { templates } : {}),
    dateFormat: cleanVal(r.dateFormat) || DAY_FORMAT,
    media,
    statuses,
  };
}

/** Per-account Obsidian export switches and saved custom frontmatter. */
export interface ObsidianAccountConfig {
  /** Whether Obsidian Markdown and custom exports are on in the Workshop Export menu. */
  enabled: boolean;
  /** Whether exported notes and plugin sync use the saved custom frontmatter instead of plug-in/generic defaults. */
  customFrontmatter: boolean;
  /** Saved custom frontmatter values, kept even when customFrontmatter is off so toggling back on restores them. */
  format?: ObsidianSettings;
}

/** Normalizes a stored `<user>.obsidian.json` record, filling any missing format keys from current defaults. */
export function normalizeObsidianConfig(raw: unknown, hasCustomExports = false): ObsidianAccountConfig {
  if (!raw || typeof raw !== "object") return { enabled: hasCustomExports, customFrontmatter: false };
  const r = raw as Record<string, unknown>;
  let format: ObsidianSettings | undefined;
  if (r.format && typeof r.format === "object") {
    const base = defaultObsidianSettings();
    const f = r.format as Record<string, unknown> & Partial<ObsidianSettings>;
    const media = { ...base.media };
    for (const k of OBSIDIAN_KINDS) if (typeof f.media?.[k] === "string" && f.media[k].trim()) media[k] = f.media[k];
    const statuses = { ...base.statuses };
    for (const s of SESSION_STATUSES) if (typeof f.statuses?.[s] === "string" && f.statuses[s].trim()) statuses[s] = f.statuses[s];
    const hasTemplate = typeof f.template === "string" && !!f.template.trim();
    const legacy = hasTemplate ? undefined : legacyTemplates(f);
    const template = hasTemplate ? f.template! : (legacy?.template ?? base.template);
    const templates: Partial<Record<ObsidianKind, string>> = {};
    if (f.templates && typeof f.templates === "object") {
      for (const k of OBSIDIAN_KINDS) {
        const t = f.templates[k];
        if (typeof t === "string" && t.trim()) templates[k] = t;
      }
    } else if (legacy?.templates) {
      Object.assign(templates, legacy.templates);
    }
    const dateFormat = typeof f.dateFormat === "string" && f.dateFormat.trim() ? f.dateFormat : base.dateFormat;
    format = { template, ...(Object.keys(templates).length ? { templates } : {}), dateFormat, media, statuses };
  }
  return {
    enabled: r.enabled === true,
    customFrontmatter: r.customFrontmatter === true,
    ...(format ? { format } : {}),
  };
}

/** Turns saved per-account settings into the override passed to obsidianPieces / obsidianStatus. */
export function obsidianOverrideFrom(settings: ObsidianSettings | null): ObsidianOverride | undefined {
  if (!settings) return undefined;
  return {
    statuses: new Map(Object.entries(settings.statuses)),
    format: { media: settings.media, frontmatter: GENERIC_FORMAT.frontmatter },
    template: settings.template,
    ...(settings.templates ? { templates: settings.templates } : {}),
    dateFormat: settings.dateFormat,
  };
}

export function obsidianStatus(status: string | undefined, labels?: Map<string, string>): string {
  const map = labels ?? statusLabels;
  return map.get(status ?? "draft") ?? map.get("draft")!;
}

/** A note's status value back to the Workshop's status; undefined for a value the Workshop has no word for. */
export function sessionStatusOf(obsidian: string, labels?: Map<string, string>): SessionStatus | undefined {
  const map = labels ?? statusLabels;
  for (const [status, value] of map) if (value === obsidian) return status as SessionStatus;
  return undefined;
}

/**
 * The session's first reel with script text, as an Obsidian note; null when there is none.
 * `types` = the stored type of each picture id (missing = the picture is gone). Each picture in
 * the note becomes `![[<title> n.ext]]` where its token stood, numbered in order; `pictures`
 * lists the files to put in the zip beside the note (none = a plain note).
 */
type ObsidianNote = { filename: string; markdown: string; pictures: Array<{ id: string; file: string; type: ImageRef["type"] }> };

/** What a note is made from: the project's title and status, and for a template's {{created}} and {{workspace}} its start and its workspace's name. */
type NoteSession = Pick<SessionMeta, "title" | "status"> & { createdAt?: number; workspace?: string };

/**
 * The session's pieces as Obsidian notes, one file each: the first of each kind (reel, carousel, ad, YouTube script …) with words.
 * One piece: `<title>.md`. Several: `<title>-Reel.md`, `<title>-Carousel.md`, `<title>-Ad.md`.
 */
export function obsidianExports(
  session: NoteSession,
  docs: Document[],
  day: string,
  types: Map<string, ImageRef["type"]> = new Map(),
  override?: ObsidianOverride,
): ObsidianNote[] {
  return obsidianPieces(session, docs, day, types, override).map(({ filename, markdown, pictures }) => ({ filename, markdown, pictures }));
}

/** A piece as its note, plus what a custom export's template can name: its kind, its media value, post description and body (no frontmatter). */
export type ObsidianPiece = ObsidianNote & { kind: ObsidianKind; media: string; caption: string; body: string; frontmatter: string };

const FRONTMATTER = /^---\n[\s\S]*?\n---\n/;

export function obsidianPieces(
  session: NoteSession,
  docs: Document[],
  day: string,
  types: Map<string, ImageRef["type"]> = new Map(),
  override?: ObsidianOverride,
): ObsidianPiece[] {
  const worded = (kind: Document["kind"]) => docs.find((d) => d.kind === kind && d.blocks.some((b) => b.text.trim()));
  let pieces = OBSIDIAN_KINDS.map(worded).filter((d): d is Document => !!d);
  // "Anything else" goes only alone: beside a reel it would rename the reel's note to <title>-Reel.md in the vault
  if (pieces.length > 1) pieces = pieces.filter((d) => d.kind !== "free");
  const base = obsidianFilename(session.title).replace(/\.md$/, "");
  const activeFormat = override?.format ?? format;
  const activeStatuses = override?.statuses;
  return pieces.map((doc) => {
    const kind = doc.kind as ObsidianKind;
    const stem = pieces.length > 1 ? `${base}-${KIND_SUFFIX[kind]}` : base;
    const hooks = kind === "reel" ? (doc.hooks ?? []).map((h) => h.text) : [];
    const texts = doc.blocks.map((b) => b.text);
    const pictures: ObsidianNote["pictures"] = [];
    const embed = new Map<string, string>();
    for (const id of [...hooks, ...texts].flatMap(pictureIds)) {
      const type = types.get(id);
      if (!type || embed.has(id)) continue;
      const file = `${stem} ${pictures.length + 1}.${PICTURE_EXT[type]}`;
      pictures.push({ id, file, type });
      embed.set(id, file);
    }
    // a picture that is gone leaves nothing behind
    const swap = (text: string) => text.replace(PICTURE_TOKEN, (_all, _alt: string, id: string) => (embed.has(id) ? `![[${embed.get(id)}]]` : ""));
    const media = activeFormat.media[kind] ?? GENERIC_MEDIA[kind];
    const status = obsidianStatus(session.status, activeStatuses);
    const blocks = doc.blocks.map((b) => ({ text: swap(b.text) }));
    const caption = doc.caption?.text.trim() ?? "";
    let head: string;
    const kindTemplate = override?.templates?.[kind] ?? override?.template;
    if (kindTemplate) {
      const dateFormat = override!.dateFormat ?? DAY_FORMAT;
      const plain = texts.map((t) => t.replace(PICTURE_TOKEN, "").trim()).filter(Boolean);
      head = templateHead(kindTemplate, {
        date: formatDay(day, dateFormat),
        created: formatDay(session.createdAt ? new Date(session.createdAt).toISOString().slice(0, 10) : day, dateFormat),
        status,
        media,
        title: session.title,
        workspace: session.workspace ?? "",
        // a reel's hook is its first hook line; a piece with none starts with its hook
        hook: (hooks.map((h) => h.replace(PICTURE_TOKEN, "").trim()).find(Boolean) ?? plain[0] ?? "").split("\n")[0]!,
        caption,
        words: String(plain.join(" ").split(/\s+/).filter(Boolean).length),
      });
    } else head = frontmatterBlock(activeFormat.frontmatter({ kind, day, status, media }));
    // carousel slides and ad versions both separate blocks with --- (a single version writes no ---); every other kind is its paragraphs
    const markdown =
      kind === "carousel" || kind === "ad"
        ? carouselObsidianMarkdown({ head, blocks })
        : reelObsidianMarkdown({ head, hooks: kind === "reel" && doc.hooks ? doc.hooks.map((h) => ({ text: swap(h.text) })) : null, blocks });
    return { filename: `${stem}.md`, markdown, pictures, kind, media, caption, body: markdown.replace(FRONTMATTER, ""), frontmatter: head };
  });
}

/** The reel's note alone (one-piece sessions name it `<title>.md`). */
export function obsidianReelExport(
  session: NoteSession,
  docs: Document[],
  day: string,
  types: Map<string, ImageRef["type"]> = new Map(),
  override?: ObsidianOverride,
): ObsidianNote | null {
  return obsidianExports(session, docs.filter((d) => d.kind === "reel"), day, types, override)[0] ?? null;
}

/** Content-Disposition with an ASCII fallback and the exact UTF-8 name. */
export function attachment(filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "'");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

export const KIND_TITLE: Record<Exclude<DocKind, "notes">, string> = {
  reel: "Reel script",
  carousel: "Carousel",
  ad: "Ad copy",
  free: "Draft",
  youtube: "YouTube script",
  newsletter: "Newsletter",
  thread: "X post / thread",
  article: "Article",
};

/** Push every heading one level down so a draft nests under the session. */
export function demoteHeadings(md: string): string {
  return md.replace(/^(#{1,5})(\s)/gm, "#$1$2");
}

export interface ExportSource {
  handle: string;
  kind: string;
  url: string;
  note?: string;
}

export function buildExportMarkdown(
  session: Pick<SessionMeta, "title" | "createdAt">,
  notes: string,
  sources: ExportSource[],
  drafts: Array<{ draft: DraftMeta; markdown: string }>,
): string {
  const lines: string[] = [`# ${session.title || "Workshop project"}`, ""];
  lines.push("## Notes", "", notes.trim() || "_No notes yet._", "");
  lines.push("## Sources", "");
  if (!sources.length) lines.push("_No sources selected._");
  for (const s of sources) {
    lines.push(`- @${s.handle} — ${s.kind} — ${s.url}${s.note ? ` — ${s.note}` : ""}`);
  }
  lines.push("");
  const ready = drafts.filter((d) => d.draft.status === "ready");
  if (ready.length) {
    lines.push("## Drafts", "");
    for (const { draft, markdown } of ready) {
      const when = new Date(draft.finishedAt ?? draft.createdAt).toISOString().slice(0, 10);
      lines.push(`### ${draft.title || "Untitled"} — ${KIND_TITLE[draft.kind]} — ${when}`, "");
      lines.push(demoteHeadings(demoteHeadings(markdown.trim())), "");
    }
  }
  return `${lines.join("\n").trimEnd()}\n`;
}
