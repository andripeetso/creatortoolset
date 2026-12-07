import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { ProviderButtons, connectingApp, openInAppHref } from "./AuthGate";

it("shows a Continue with button only for each provider this server has keys for, Google first", () => {
  const html = renderToStaticMarkup(<ProviderButtons providers={{ apple: true, google: true, github: true }} />);
  expect([...html.matchAll(/Continue with (\w+)/g)].map((m) => m[1])).toEqual(["Google", "Apple", "GitHub"]);
  expect(renderToStaticMarkup(<ProviderButtons providers={{ apple: false, google: true, github: true }} />)).not.toContain("Apple");
  // it carries the page it stands in for, to come back to after the provider
  expect(html).toMatch(/href="\/api\/account\/login\/google\?for=site&amp;next=%2F[^"]*"/);
});

it("shows no button when no provider has keys", () => {
  expect(renderToStaticMarkup(<ProviderButtons providers={{ apple: false, google: false, github: false }} />)).toBe("");
});

it("names the AI app a sign-in is for, from the Allow page it goes back to", () => {
  const id = btoa(JSON.stringify({ n: "ChatGPT", r: ["https://chatgpt.com/cb"], m: "none" })).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_") + ".sig";
  const search = `?${new URLSearchParams({ next: `/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: id })}` })}`;
  expect(connectingApp(search)).toBe("ChatGPT");
  expect(connectingApp("?next=/oauth/authorize?client_id=garbage")).toBe("an AI app");
  expect(connectingApp("?next=/workshop")).toBeNull();
  expect(connectingApp("")).toBeNull();
});

it("builds a server-qualified creatortoolset://open link preserving path, query, and hash", () => {
  expect(openInAppHref("https://studio.tinyacrobatics.example", "/review/11111111-2222-3333-4444-555555555555", "?v=2&error=bad", "#c1")).toBe(
    `creatortoolset://open?link=${encodeURIComponent("https://studio.tinyacrobatics.example/review/11111111-2222-3333-4444-555555555555?v=2#c1")}`,
  );
  // follows an on-site ?next= target, never an off-site, sibling-subdomain, or other-port redirect
  expect(openInAppHref("https://studio.tinyacrobatics.example", "/login", "?next=%2Freview%2Fa1%3Fv%3D3")).toBe(
    `creatortoolset://open?link=${encodeURIComponent("https://studio.tinyacrobatics.example/review/a1?v=3")}`,
  );
  expect(openInAppHref("https://studio.tinyacrobatics.example", "/review/a1", "?next=https://evil.example/x")).toBe(
    `creatortoolset://open?link=${encodeURIComponent("https://studio.tinyacrobatics.example/review/a1?next=https%3A%2F%2Fevil.example%2Fx")}`,
  );
  expect(openInAppHref("https://studio.tinyacrobatics.example", "/", "?next=https://media.studio.tinyacrobatics.example/x")).toBe(
    `creatortoolset://open?link=${encodeURIComponent("https://studio.tinyacrobatics.example/?next=https%3A%2F%2Fmedia.studio.tinyacrobatics.example%2Fx")}`,
  );
  expect(openInAppHref("http://localhost:3000", "/", "?next=http://localhost:8080/x")).toBe(
    `creatortoolset://open?link=${encodeURIComponent("http://localhost:3000/?next=http%3A%2F%2Flocalhost%3A8080%2Fx")}`,
  );
});
