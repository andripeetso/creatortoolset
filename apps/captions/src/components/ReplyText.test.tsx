import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { expect, it } from "vitest";
import { linkParts, ReplyText } from "./ReplyText";

const text = "Open [Tiny tumbles](/editor/e1/V1A_D1) or read [the guide](https://example.com/guide).";

it("targets named styles, versions, and slides only on design links without an existing destination within the design", () => {
  const html = renderToStaticMarkup(
    <MemoryRouter>
      <ReplyText text="[Style 7](/design/d) [Style 11, slide 10](/design/d) [Style 11 — Slide 8](/design/d) [Style 11 (slide 2)](/design/d) [Slide 6 of Style 11](/design/d) [version 11](/design/d) [Slide 5](/design/d) [**Style 11, slide 9**](/design/d) [Style 8](/design/d?slide=4) [Styles 7 and 8](/review/r) [View all 8 slides](/design/d)" />
    </MemoryRouter>,
  );
  expect(html).toContain('href="/design/d?styles=7"');
  expect(html).toContain('href="/design/d?styles=11&amp;slide=10"');
  expect(html).toContain('href="/design/d?styles=11&amp;slide=8"');
  expect(html).toContain('href="/design/d?styles=11&amp;slide=2"');
  expect(html).toContain('href="/design/d?styles=11&amp;slide=6"');
  expect(html).toContain('href="/design/d?styles=11"');
  expect(html).toContain('href="/design/d?slide=5"');
  expect(html).toContain('href="/design/d?styles=11&amp;slide=9"');
  expect(html).toContain('href="/design/d?slide=4"');
  expect(html).toContain('href="/review/r"');
  expect(html).toContain('href="/design/d"');
});

it("treats safe same-origin URLs as in-app links and rejects protocol-relative paths and other origins", () => {
  const prev = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = { location: { origin: "https://app.example.com" } };
  try {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <ReplyText text="[Style 11, slide 10](https://app.example.com/design/d) [Sneaky](https://app.example.com//evil.com/x) [Outside](https://other.example.com/design/d)" />
      </MemoryRouter>,
    );
    expect(html).toMatch(/<a href="\/design\/d\?styles=11&amp;slide=10" class="[^"]*">Style 11, slide 10<\/a>/);
    expect(html).toMatch(/<a href="https:\/\/app\.example\.com\/\/evil\.com\/x" target="_blank" rel="noreferrer"/);
    expect(html).toMatch(/<a href="https:\/\/other\.example\.com\/design\/d" target="_blank" rel="noreferrer"/);
  } finally {
    if (prev === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = prev;
  }
});

it("a link to a page of this app opens here, and a link to another site opens in a new tab", () => {
  const html = renderToStaticMarkup(
    <MemoryRouter>
      <ReplyText text={text} />
    </MemoryRouter>,
  );
  expect(html).toMatch(/<a href="\/editor\/e1\/V1A_D1" class="[^"]*">Tiny tumbles<\/a>/);
  expect(html).toMatch(/<a href="https:\/\/example.com\/guide" target="_blank" rel="noreferrer"/);
});

it("a file this server hands out (a finished export) is saved when pressed: it is not a page to move to", () => {
  const html = renderToStaticMarkup(
    <MemoryRouter>
      <ReplyText text={"It is ready: [Download it](/api/exports/e1/file)."} />
    </MemoryRouter>,
  );
  expect(html).toMatch(/<a href="\/api\/exports\/e1\/file" download="" class="[^"]*">Download it<\/a>/);
});

it("with no router around it (a share page), every link opens in a new tab as before", () => {
  expect(renderToStaticMarkup(<ReplyText text={text} />)).toMatch(/<a href="\/editor\/e1\/V1A_D1" target="_blank"/);
});

it("a picture from another site is not loaded: it shows as a link, and one of this app's own is shown", () => {
  const html = renderToStaticMarkup(<ReplyText text={"Here ![the chart](https://example.com/p.png?q=secret) and ![a still](/api/review/r1/thumb) and ![](//example.com/x.png)"} />);
  expect(html).not.toMatch(/<img[^>]+src="(https?:)?\/\/example\.com/);
  expect(html).not.toMatch(/<link[^>]+example\.com/); // no preload of it either
  expect(html).toMatch(/<a href="https:\/\/example.com\/p.png\?q=secret" target="_blank" rel="noreferrer"[^>]*>the chart<\/a>/);
  expect(html).toMatch(/<img src="\/api\/review\/r1\/thumb" alt="a still"/);
});

it("a code block wraps its long lines and has a Copy button, while inline backticks render as plain prose", () => {
  const html = renderToStaticMarkup(<ReplyText text={"```\nYou write as Tiny Acrobatics, in first person.\n```"} />);
  expect(html).toMatch(/<pre class="[^"]*whitespace-pre-wrap[^"]*\[&amp;_code\]:font-mono[^"]*">/);
  expect(html).toContain('aria-label="Copy"');

  const inline = renderToStaticMarkup(<ReplyText text={"Switched to `natural` pacing (`9:16`)."} />);
  expect(inline).toContain('<code class="font-sans">natural</code>');
  expect(inline).not.toContain("bg-muted");
});

it("finds the addresses in plain text, without the full stop or bracket after them", () => {
  expect(linkParts("use this https://www.youtube.com/watch?v=zsCD5XCu6CM this song")).toEqual([
    { text: "use this " },
    { text: "https://www.youtube.com/watch?v=zsCD5XCu6CM", href: "https://www.youtube.com/watch?v=zsCD5XCu6CM" },
    { text: " this song" },
  ]);
  expect(linkParts("(see https://example.com/a.)").map((p) => p.href).filter(Boolean)).toEqual(["https://example.com/a"]);
  expect(linkParts("no link here")).toEqual([{ text: "no link here" }]);
});
