import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { docText } from "./doc-text";

function zipFile(name: string, files: Record<string, string>): File {
  const dir = mkdtempSync(path.join(tmpdir(), "doc-text-"));
  try {
    for (const [entry, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(dir, entry)), { recursive: true });
      writeFileSync(path.join(dir, entry), text);
    }
    execFileSync("zip", ["-qr", "out.zip", ...Object.keys(files)], { cwd: dir });
    return new File([readFileSync(path.join(dir, "out.zip"))], name);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("docText", () => {
  it("extracts headings and paragraphs from .docx, .odt and .epub", async () => {
    const docx = zipFile("brief.docx", {
      "word/document.xml": '<w:body><w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>Pricing</w:t></w:r></w:p><w:p><w:r><w:t>Anchor &amp; stack.</w:t></w:r></w:p></w:body>',
    });
    expect(await docText(docx)).toBe("## Pricing\nAnchor & stack.");

    const odt = zipFile("notes.odt", {
      "content.xml": "<office:body><text:h>Title</text:h><text:p>Hello &mdash; world.</text:p></office:body>",
    });
    expect(await docText(odt)).toBe("Title\nHello — world.");

    const epub = zipFile("book.epub", {
      "META-INF/container.xml": '<rootfile full-path="OEBPS/c.opf"/>',
      "OEBPS/c.opf":
        '<item id="cover" href="50%_cover.jpg"/><item id="b" href="./two.xhtml#sec1"/><item id="a" href="one.xhtml"/><itemref idref="a"/><itemref idref="b"/>',
      "OEBPS/one.xhtml": "<html><body><h1>One</h1><p>First.</p></body></html>",
      "OEBPS/two.xhtml": "<html><body><h1>Two</h1><p>Second.</p></body></html>",
    });
    expect(await docText(epub)).toBe("# One\nFirst.\n\n# Two\nSecond.");
  });

  it("stops reading giant EPUBs early and caps total decompressed bytes across repeated spine items", async () => {
    const longBook = zipFile("long.epub", {
      "META-INF/container.xml": '<rootfile full-path="c.opf"/>',
      "c.opf": '<item id="a" href="a.xhtml"/><item id="b" href="b.xhtml"/><item id="c" href="c.xhtml"/><itemref idref="a"/><itemref idref="b"/><itemref idref="c"/>',
      "a.xhtml": `<p>${"a".repeat(60)}</p>`,
      "b.xhtml": `<p>${"b".repeat(60)}</p>`,
      "c.xhtml": `<p>${"c".repeat(60)}</p>`,
    });
    const text = await docText(longBook, 50);
    expect(text).toBe("a".repeat(60));

    // A 1 MB entry repeated 10 times in the spine exceeds the 8 MB whole-document unzip budget
    const bomb = zipFile("bomb.epub", {
      "META-INF/container.xml": '<rootfile full-path="c.opf"/>',
      "c.opf": `<item id="a" href="a.xhtml"/>${'<itemref idref="a"/>'.repeat(10)}`,
      "a.xhtml": `<div>${" ".repeat(1024 * 1024)}</div>`,
    });
    await expect(docText(bomb)).rejects.toThrow(/too large/);
  });

  it("refuses corrupt archives and empty documents cleanly", async () => {
    await expect(docText(new File(["not a zip"], "broken.docx"))).rejects.toThrow(/could not be opened/);
    const empty = zipFile("empty.docx", { "word/document.xml": "<w:body></w:body>" });
    await expect(docText(empty)).rejects.toThrow(/no text/);
  });
});
