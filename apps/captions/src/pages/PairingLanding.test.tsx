import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { PairingLanding } from "./PairingLanding";

it("keeps the pairing code in the app link only when offering the App Store", () => {
  vi.stubGlobal("window", { location: new URL("https://studio.example.test/") });
  try {
    const html = renderToStaticMarkup(<PairingLanding token="test-code" />);
    expect(html).toContain('href="creatortoolset://pair?');
    expect(html.match(/test-code/g)).toHaveLength(1);
    expect(html).toContain('href="https://creatortoolset.com/iphone" rel="noreferrer"');
    expect(html).toContain("return here");
  } finally {
    vi.unstubAllGlobals();
  }
});
