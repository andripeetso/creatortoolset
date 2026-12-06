import { randomUUID } from "node:crypto";
import path from "node:path";
import type { DocKind, SessionStatus } from "./types";
import { blocksFromMarkdown } from "./doc";
import { okId } from "./validate";
import { OBSIDIAN_TEMPLATE } from "../../../src/lib/workshop-markdown";

/** Obsidian sync and custom exports: the pure parts (the routes are in api/workshop.ts). */

type PieceKind = Exclude<DocKind, "notes">;

/** A note with one of these statuses makes its session without a click; any other needs "send" (the plugin's button). */
export const SYNCED_STATUSES: SessionStatus[] = ["ready", "production", "editing"];

export interface WorkshopExport {
  id: string;
  name: string;
  /** "download": the file comes back to the browser. "plugin": queued for the Obsidian plugin to write into the vault. */
  target: "download" | "plugin";
  /** Vault-relative folder ("" = the vault root). */
  folder: string;
  /** File name pattern, placeholders allowed; no folder in it. */
  filename: string;
  template: string;
}

/** The built-in download: the Obsidian note as it always was (obsidian.md). Always listed first, never stored. */
export const BUILTIN_EXPORT: WorkshopExport = { id: "obsidian", name: "Obsidian Markdown", target: "download", folder: "", filename: "{{title}}.md", template: OBSIDIAN_TEMPLATE };

export const MAX_EXPORTS = 20;

const VAULT_ROOT = path.posix.resolve("/vault");

const str = (v: unknown, max: number): string => (typeof v === "string" ? v.trim().slice(0, max) : "");

function assertInsideVault(relPath: string, allowRoot: boolean): void {
  const normalized = relPath.replace(/\\/g, "/");
  if (normalized.includes("\0") || /^[a-zA-Z]:/.test(normalized)) {
    throw new Error("A folder stays inside the vault");
  }
  const resolved = path.posix.resolve(VAULT_ROOT, normalized);
  const inside = allowRoot
    ? resolved === VAULT_ROOT || resolved.startsWith(`${VAULT_ROOT}/`)
    : resolved.startsWith(`${VAULT_ROOT}/`);
  if (!inside) throw new Error("A folder stays inside the vault");
}

function sanitizeFileSegment(raw: string): string {
  const cleaned = raw
    .replace(/[/\\:\0]/g, "-")
    .replace(/\.\.+/g, "-")
    .replace(/^\.+|\.+$/g, "")
    .trim();
  if (!cleaned || cleaned === "." || cleaned === ".." || /^[-.\s]+$/.test(cleaned)) return "";
  return cleaned;
}

/** What the account sees: the built-in, then its own. */
export const listExports = (stored: WorkshopExport[]): WorkshopExport[] => [BUILTIN_EXPORT, ...stored.filter((e) => e.id !== BUILTIN_EXPORT.id)];

/** The Settings list, checked. The built-in is never stored; a missing id gets a new one. */
export function parseExports(raw: unknown): WorkshopExport[] {
  if (!Array.isArray(raw)) throw new Error("Exports must be a list");
  const items = raw.filter((i) => !(i && typeof i === "object" && (i as Record<string, unknown>).id === BUILTIN_EXPORT.id));
  if (items.length > MAX_EXPORTS) throw new Error(`An account keeps at most ${MAX_EXPORTS} exports`);
  const ids = new Set<string>();
  return items.map((item) => {
    const r = item as Record<string, unknown>;
    const name = str(r.name, 80);
    if (!name) throw new Error("Name each export");
    if (r.target !== "download" && r.target !== "plugin") throw new Error("An export is a download or a plugin");
    const rawFolder = str(r.folder, 200);
    if (rawFolder.includes("\0") || /^[a-zA-Z]:/.test(rawFolder)) {
      throw new Error("A folder stays inside the vault");
    }
    const folder = rawFolder
      .split(/[/\\]/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (folder.some((s) => s === "." || s === ".." || s.includes(":") || s.includes("\0"))) {
      throw new Error("A folder stays inside the vault");
    }
    const joinedFolder = folder.join("/");
    assertInsideVault(joinedFolder, true);
    const filename = str(r.filename, 200) || "{{title}}.md";
    if (/[/\\\0]/.test(filename) || filename === "." || filename === "..") {
      throw new Error("The file name cannot hold a folder: put the folder in Folder");
    }
    let id = typeof r.id === "string" && okId(r.id) ? r.id : randomUUID();
    if (ids.has(id)) id = randomUUID();
    ids.add(id);
    const template = typeof r.template === "string" && r.template.trim() ? r.template.slice(0, 20_000) : OBSIDIAN_TEMPLATE;
    return { id, name, target: r.target, folder: joinedFolder, filename, template };
  });
}

/** `{{name}}` filled from `vars`; a placeholder with no value stays as written, so a typo shows. */
export function renderTemplate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (all, key: string) => (Object.prototype.hasOwnProperty.call(vars, key) ? vars[key]! : all));
}

/** The file name an export gives a piece: its pattern filled in, path/traversal characters kept out, `.md` added. */
export function exportFile(exp: Pick<WorkshopExport, "filename">, vars: Record<string, string>): string {
  const rendered = sanitizeFileSegment(renderTemplate(exp.filename, vars));
  const fallback = sanitizeFileSegment(vars.title ?? "");
  const name = rendered || fallback || "Untitled";
  const file = /\.md$/i.test(name) ? name : `${name}.md`;
  assertInsideVault(file, false);
  return file;
}

/** A queued plugin file: where it goes in the vault and what it says. */
export interface PendingExport {
  id: string;
  exportId: string;
  path: string;
  markdown: string;
  sessionId: string;
}

/**
 * The Workshop piece a note becomes, from its text (frontmatter dropped) and its media property: the kind whose media value
 * it is (`mediaLabels`), else by its word: Reel is a reel (its leading `// hook` lines are hooks, the rest the script),
 * Carousel a carousel (slides apart by `---`), Ad an ad (versions apart by `---`), anything else a free piece. Every other
 * kind is its paragraphs. `blocks` are the texts as they go in.
 */
export function pieceFromNote(
  markdown: string,
  media: string,
  mediaLabels?: Partial<Record<PieceKind, string>>,
): { kind: PieceKind; hooks: string[]; blocks: string[] } {
  const trimmed = media.trim();
  const byLabel = trimmed ? (Object.keys(mediaLabels ?? {}) as PieceKind[]).find((k) => mediaLabels?.[k]?.trim() === trimmed) : undefined;
  const kind: PieceKind =
    byLabel ?? (/reel/i.test(media) ? "reel" : /carousel/i.test(media) ? "carousel" : /\bad\b/i.test(media) ? "ad" : "free");
  const body = markdown.replace(/\r\n/g, "\n").replace(/^---\n(?:[\s\S]*?\n)??---\n/, "").trim();
  if (kind === "carousel" || kind === "ad") return { kind, hooks: [], blocks: body.split(/\n\s*---\s*\n/).map((s) => s.trim()).filter(Boolean) };
  if (kind !== "reel") return { kind, hooks: [], blocks: blocksFromMarkdown(body) };
  const [first = "", ...rest] = body.split(/\n\s*\n/);
  const hooked = first.startsWith("// ") && first.split("\n").every((l) => l.startsWith("// "));
  const hooks = hooked ? first.split("\n").map((l) => l.slice(3).trim()).filter(Boolean) : [];
  const script = (hooked ? rest : [first, ...rest]).join("\n\n").trim();
  return { kind, hooks, blocks: script ? [script] : [] };
}
