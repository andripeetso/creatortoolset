import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { assertSafeZipEntry, documentText, markupToText, pinnedFetch, privateAddress, webPageText } from "./source-files";

function zip(files: Record<string, string>): Buffer {
  const dir = mkdtempSync(path.join(tmpdir(), "zip-"));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), text);
  }
  execFileSync("zip", ["-qr", "out.zip", ...Object.keys(files)], { cwd: dir });
  return readFileSync(path.join(dir, "out.zip"));
}

describe("knowledge files and links", () => {
  it("reads Word headings and paragraphs, and an EPUB in spine order", async () => {
    const docx = zip({ "word/document.xml": '<w:body><w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>Pricing</w:t></w:r></w:p><w:p><w:r><w:t>Anchor &amp; stack.</w:t></w:r></w:p></w:body>' });
    expect(await documentText("book.docx", docx)).toBe("## Pricing\nAnchor & stack.");
    const epub = zip({
      "META-INF/container.xml": '<rootfile full-path="OEBPS/c.opf"/>',
      "OEBPS/c.opf": '<item id="b" href="two.xhtml"/><item id="a" href="one.xhtml"/><itemref idref="a"/><itemref idref="b"/>',
      "OEBPS/one.xhtml": "<html><body><h1>One</h1><p>First.</p></body></html>",
      "OEBPS/two.xhtml": "<html><body><h1>Two</h1><p>Second.</p></body></html>",
    });
    expect(await documentText("b.epub", epub)).toBe("# One\nFirst.\n\n# Two\nSecond.");
    await expect(documentText("x.pages", Buffer.from("x"))).rejects.toThrow(/Drop PDF/);
  });

  it("rejects EPUB entries starting with '-', containing '..', or containing NUL before spawning unzip", async () => {
    for (const bad of ["-l", "-d", "../secret.xhtml", "OEBPS/../x.xhtml", "a\\..\\b", "a\0b", ""]) {
      expect(() => assertSafeZipEntry(bad), bad).toThrow(/Unsafe archive entry/);
    }
    const dashOpf = zip({ "META-INF/container.xml": '<rootfile full-path="-l"/>' });
    await expect(documentText("evil.epub", dashOpf)).rejects.toThrow(/Unsafe archive entry/);

    const dashHref = zip({
      "META-INF/container.xml": '<rootfile full-path="c.opf"/>',
      "c.opf": '<item id="a" href="-d"/><itemref idref="a"/>',
    });
    await expect(documentText("evil-href.epub", dashHref)).rejects.toThrow(/Unsafe archive entry/);

    const traversalHref = zip({
      "META-INF/container.xml": '<rootfile full-path="OEBPS/c.opf"/>',
      "OEBPS/c.opf": '<item id="a" href="../secret.xhtml"/><itemref idref="a"/>',
    });
    await expect(documentText("evil-trav.epub", traversalHref)).rejects.toThrow(/Unsafe archive entry/);
  });

  it("never fetches inside addresses, follows redirects only to public ones", async () => {
    expect(["127.0.0.1", "10.1.2.3", "172.16.5.4", "169.254.169.254", "100.64.0.1", "::1", "::ffff:127.0.0.1", "fd00::1"].every(privateAddress)).toBe(true);
    expect(privateAddress("203.0.113.7")).toBe(false);
    await expect(webPageText("http://127.0.0.1:3005/api")).rejects.toThrow(/public internet/);
    const hops = [new Response(null, { status: 302, headers: { location: "http://169.254.169.254/" } })];
    await expect(webPageText("https://93.184.216.34/", (async () => hops.shift()!) as typeof fetch)).rejects.toThrow(/public internet/);
    const page = `<html><title>Offers</title><nav>menu</nav><article><h2>Price</h2><p>${"word ".repeat(60)}</p></article></html>`;
    const got = await webPageText("https://93.184.216.34/a", (async () => new Response(page, { headers: { "content-type": "text/html" } })) as typeof fetch);
    expect(got.title).toBe("Offers");
    expect(got.text).toContain("## Price");
    expect(got.text).not.toContain("menu");
    expect(markupToText("<p>a&nbsp;b &#8212; c</p>")).toBe("a b — c");
  });

  it("treats every IPv4-mapped or IPv4-embedding IPv6 address as private, hex or dotted", async () => {
    for (const ip of ["::ffff:169.254.169.254", "::ffff:a9fe:a9fe", "::ffff:0:0", "::ffff:8.8.8.8", "64:ff9b::1.1.1.1", "::8.8.8.8", "fec0::1", "ff02::1"]) expect(privateAddress(ip), ip).toBe(true);
    expect(privateAddress("2606:4700:4700::1111")).toBe(false);
    await expect(webPageText("http://[::ffff:169.254.169.254]/")).rejects.toThrow(/public internet/);
  });

  it("connects to the address it was given, never to what the name resolves to now", async () => {
    const server = createServer((_req, res) => res.end("pinned")).listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const { port } = server.address() as AddressInfo;
      const res = await pinnedFetch(new URL(`http://pinned.invalid:${port}/`), { headers: {}, signal: AbortSignal.timeout(5_000) }, ["127.0.0.1"]);
      expect(await res.text()).toBe("pinned");
    } finally {
      server.close();
    }
  });

  it("never reads a social platform's web pages, not even after a redirect", async () => {
    const never = (async () => {
      throw new Error("fetched");
    }) as typeof fetch;
    for (const u of ["https://www.instagram.com/p/abcdef/", "https://m.facebook.com/x", "https://www.threads.net/@a", "https://vm.tiktok.com/x", "https://x.com/a/status/1", "https://instagr.am/p/abcdef/"])
      await expect(webPageText(u, never)).rejects.toThrow(/Content Analyzer/);
    const hop = (async () => new Response(null, { status: 302, headers: { location: "https://www.instagram.com/p/abcdef/" } })) as typeof fetch;
    await expect(webPageText("https://93.184.216.34/", hop)).rejects.toThrow(/Content Analyzer/);
  });
});
