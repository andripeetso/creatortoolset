// Run from apps/captions with node e2e/publisher.mjs. No server or account required.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { chromium } from "playwright-chromium";
import { build } from "vite";

const { output } = await build({
  configFile: false,
  logLevel: "error",
  resolve: { alias: { "@": resolve("src"), "@contracts": resolve("contracts") } },
  esbuild: { jsx: "automatic" },
  build: { write: false, rollupOptions: { input: "e2e/publisher.jsx", output: { inlineDynamicImports: true } } },
});
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || (existsSync("/usr/bin/chromium") ? "/usr/bin/chromium" : undefined) });
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  page.on("pageerror", console.error);
  await page.route("**/*", route => route.fulfill({ status: 404 }));
  await page.setContent('<!doctype html><html class="dark"><body><main id="root"></main></body></html>');
  await page.addStyleTag({ content: output.find(file => file.fileName.endsWith(".css")).source });
  await page.addScriptTag({ type: "module", content: output.find(file => file.isEntry).code });
  const button = name => page.getByRole("button", { name, exact: true });
  const resize = async width => {
    await page.setViewportSize({ width, height: 844 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
  };
  const checkBadge = async () => {
    const badge = page.getByRole("button", { name: /Second cut/ }).locator('[data-slot="badge"]');
    await badge.waitFor();
    assert.match(await badge.innerText(), /Trial/);
    assert(await badge.evaluate(el => {
      const card = el.closest("button");
      const bounds = card.getBoundingClientRect();
      const rect = el.getBoundingClientRect();
      return rect.left >= bounds.left && rect.right <= bounds.right && el.scrollWidth <= el.clientWidth &&
        getComputedStyle(el).backgroundColor !== getComputedStyle(card).backgroundColor;
    }));
  };
  await button("Month").waitFor();
  for (const width of [320, 369, 370, 390, 639, 640, 768, 1023, 1024, 1280]) {
    await resize(width);
    if (width >= 640) await checkBadge();
    await page.getByText(width < 640 ? "!" : "Check", { exact: true }).filter({ visible: true }).waitFor();
  }
  await button("Week").click();
  const card = page.getByRole("button", { name: /Morning cut/ }).first();
  await card.locator("img[hidden]").waitFor({ state: "attached" });
  assert(await card.locator("svg.lucide-film").isVisible());
  await resize(320);
  await checkBadge();
  await button("New post").click();
  const modes = page.getByRole("group", { name: "Posting time" });
  for (const name of ["Publish now", "Schedule"]) {
    await button(name).click();
    await page.mouse.move(0, 0);
    assert.equal(await button(name).getAttribute("aria-pressed"), "true");
    const colors = await modes.locator("button").evaluateAll(items => items.map(item => getComputedStyle(item).backgroundColor));
    assert.notEqual(colors[0], colors[1]);
    await resize(320);
  }
} finally {
  await browser.close();
}
