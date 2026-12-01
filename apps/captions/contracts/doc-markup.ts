/**
 * Shared HTML/XML/DOCX/EPUB plain-text extraction used by both the browser (src/lib/doc-text.ts) and the server
 * (api/lib/workshop/source-files.ts).
 */

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  mdash: "—",
  ndash: "–",
  hellip: "…",
  rsquo: "’",
  lsquo: "‘",
  rdquo: "”",
  ldquo: "“",
};

export const decodeEntities = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] !== "#") return ENTITIES[e.toLowerCase()] ?? m;
    const cp = e[1]?.toLowerCase() === "x" ? parseInt(e.slice(2), 16) : Number(e.slice(1));
    return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
  });

/** HTML or XML to plain text: block ends become line breaks, headings get "# ", the rest of the markup goes. */
export function markupToText(markup: string): string {
  const body = markup
    .replace(/<(script|style|head|nav|footer|noscript|svg)\b[\s\S]*?<\/\1>/gi, "")
    .replace(/<h([1-6])\b[^>]*>/gi, (_m, n: string) => `\n\n${"#".repeat(Number(n))} `)
    .replace(/<(br|w:br|text:line-break)\b[^>]*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6]|blockquote|section|article|w:p|text:p|text:h)>/gi, "\n")
    .replace(/<(li)\b[^>]*>/gi, "- ")
    .replace(/<w:tab\/>/g, "\t")
    .replace(/<[^>]+>/g, "");
  return decodeEntities(body)
    .replace(/[ \t\u00a0]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Word paragraphs one per line; "Heading"/"Title" styles become "# " lines, so a book's chapters can be found. */
export function docxText(xml: string): string {
  return xml
    .split("</w:p>")
    .map((p) => {
      const h = /<w:pStyle w:val="(?:Heading|Title)(\d?)"/.exec(p);
      const t = markupToText(p);
      return t && h ? `${"#".repeat(Number(h[1] || 1))} ${t}` : t;
    })
    .filter(Boolean)
    .join("\n");
}

function safeDecodeUri(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Normalize an EPUB manifest href: decode entities/percent-encoding, drop #fragments and leading "./" segments. */
function cleanEpubHref(raw: string): string {
  const noFrag = decodeEntities(raw).split("#")[0] ?? "";
  return safeDecodeUri(noFrag).replace(/^(?:\.\/)+/, "");
}

/**
 * An EPUB's chapters in reading order (the OPF spine).
 * - `read` returns an archive entry's UTF-8 text or null when missing.
 * - `checkEntry`, if given, validates each archive path before reading (e.g. server-side unzip flag/traversal checks).
 * - `maxChars`, if given, stops reading once accumulated text exceeds that limit so giant books are not parsed in full.
 */
export async function epubFromEntries(opts: {
  read: (entry: string) => Promise<string | null>;
  checkEntry?: (entry: string) => void;
  maxChars?: number;
}): Promise<string> {
  const container = await opts.read("META-INF/container.xml");
  const rawOpf = container ? /full-path="([^"]+)"/.exec(container)?.[1] : undefined;
  const opfPath = rawOpf ? cleanEpubHref(rawOpf) : undefined;
  if (!opfPath) throw new Error("This EPUB has no table of contents file");
  opts.checkEntry?.(opfPath);
  const opf = await opts.read(opfPath);
  if (!opf) throw new Error("This EPUB's table of contents is missing");
  const base = opfPath.includes("/") ? opfPath.slice(0, opfPath.lastIndexOf("/") + 1) : "";
  const manifest = new Map<string, string>();
  for (const m of opf.matchAll(/<item\b[^>]*>/g)) {
    const id = /\bid="([^"]+)"/.exec(m[0])?.[1];
    const href = /\bhref="([^"]+)"/.exec(m[0])?.[1];
    if (id && href) manifest.set(id, cleanEpubHref(href));
  }
  const chapters: string[] = [];
  let totalChars = 0;
  for (const m of opf.matchAll(/<itemref\b[^>]*idref="([^"]+)"/g)) {
    const href = manifest.get(m[1]!);
    if (!href) continue;
    const entry = `${base}${href}`;
    if (opts.checkEntry) opts.checkEntry(entry);
    else if (href.startsWith("/") || entry.split(/[\\/]/).includes("..")) continue;
    const html = await opts.read(entry);
    const text = html ? markupToText(html) : "";
    if (!text) continue;
    chapters.push(text);
    totalChars += text.length;
    if (opts.maxChars && totalChars > opts.maxChars) break;
  }
  return chapters.join("\n\n");
}
