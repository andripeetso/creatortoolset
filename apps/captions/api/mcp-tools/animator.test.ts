import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const dir = mkdtempSync(path.join(tmpdir(), "mcp-animator-test-"));
process.env.DATA_DIR = dir;
process.env.APP_SECRET = "mcp-animator-test-secret";

const { createUser, setOff } = await import("../users");
const app = (await import("../boot")).default;
const { LABELLED } = await import("../mcp");
const { animatorTools } = await import("./animator");
const { effectcraftStatus } = await import("../effectcraft");
const hasCli = effectcraftStatus(true).cli;

let cookie = "";

const call = (method: string, url: string, body?: unknown) =>
  app.request(url, {
    method,
    headers: {
      cookie,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

describe("AI-First Animator MCP tools & EffectCraft HTTP routes", () => {
  beforeAll(async () => {
    const u = createUser("motionmaker", "password1", { role: "user" });
    setOff(u, []);
    const res = await app.request("/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "motionmaker", password: "password1" }),
    });
    cookie = res.headers.get("set-cookie")!.split(";")[0]!;
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("registers all 5 anim_* tools with valid MCP annotations and no third-party branding", () => {
    const names = animatorTools.defs.map((d) => d.name);
    expect(names).toEqual(["anim_build", "anim_inspect", "anim_patch", "anim_preview", "anim_render"]);
    for (const d of animatorTools.defs) {
      expect(LABELLED.has(d.name)).toBe(true);
      const serialized = JSON.stringify(d);
      expect(serialized).not.toMatch(/effectcraft|filmcraft|\.ecproj|extendscript/i);
    }
  });

  it("hides anim_* tools from session listing when layered engine is unavailable and fails fast without orphan drafts", async () => {
    const { listToolsForSession } = await import("../mcp");
    const { resetEffectCraftCache } = await import("../effectcraft");
    const hidden = listToolsForSession({ domains: ["animator"], animator: false }).map((d) => d.name);
    const shown = listToolsForSession({ domains: ["animator"], animator: true }).map((d) => d.name);
    expect(hidden.filter((n) => n.startsWith("anim_"))).toEqual([]);
    expect(shown.filter((n) => n.startsWith("anim_"))).toEqual([
      "anim_build",
      "anim_inspect",
      "anim_patch",
      "anim_preview",
      "anim_render",
    ]);

    const prevServer = process.env.CT_SERVER;
    process.env.CT_SERVER = "cloud";
    resetEffectCraftCache();
    try {
      const before = ((await (await call("GET", "/api/animator")).json()) as { items: unknown[] }).items.length;
      const ctx = {
        user: { username: "motionmaker", role: "user" as const, off: [], read: [], cloud: true },
        origin: "http://localhost:3000",
        api: async (p: string, m = "GET", b?: unknown) => call(m, p, b),
        json: async <T = Record<string, unknown>>(p: string, m = "GET", b?: unknown): Promise<T> => {
          const res = await call(m, p, b);
          const data = (await res.json()) as T & { error?: string };
          if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
          return data;
        },
        sure: async () => {},
        notTheirs: async () => false,
      };
      await expect(animatorTools.handlers.anim_build!({ name: "Should Not Persist", text: "Hi" }, ctx)).rejects.toThrow(/card_make/);
      const after = ((await (await call("GET", "/api/animator")).json()) as { items: unknown[] }).items.length;
      expect(after).toBe(before);
    } finally {
      if (prevServer === undefined) delete process.env.CT_SERVER;
      else process.env.CT_SERVER = prevServer;
      resetEffectCraftCache();
    }
  });

  it.skipIf(!hasCli)("runs full anim_build -> anim_inspect -> anim_patch -> anim_preview -> anim_render workflow", async () => {
    const ctx = {
      user: { username: "motionmaker", role: "user" as const, off: [], read: [], cloud: false },
      origin: "http://localhost:3000",
      api: async (p: string, m = "GET", b?: unknown) => call(m, p, b),
      json: async <T = Record<string, unknown>>(p: string, m = "GET", b?: unknown): Promise<T> => {
        const res = await call(m, p, b);
        const data = (await res.json()) as T & { error?: string };
        if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
        return data;
      },
      sure: async () => {},
      notTheirs: async () => false,
    };

    // 1. Build a real layered EffectCraft animation
    const built = (await animatorTools.handlers.anim_build!(
      {
        name: "Lower Third Callout",
        text: "3 HABITS THAT WORK",
        mode: "overlay",
        width: 1080,
        height: 1920,
        fps: 30,
        seconds: 1.5,
      },
      ctx,
    )) as {
      id: string;
      layers: Array<{ name: string; type: string }>;
      _images: Array<{ text: string; jpeg: string }>;
    };
    expect(built.id).toBeTruthy();
    expect(built.layers).toHaveLength(2);
    expect(built._images).toHaveLength(3);
    expect(built._images[1]!.jpeg.length).toBeGreaterThan(500);

    // 2. Inspect layers + properties
    const inspected = (await animatorTools.handlers.anim_inspect!(
      { id: built.id, layers: ["Headline"], time: 0.75 },
      ctx,
    )) as { comp: { layers: unknown[] }; layerProps: Array<{ properties: Array<{ path: string }> }> };
    expect(inspected.comp.layers).toHaveLength(2);
    expect(inspected.layerProps[0]!.properties.some((p) => p.path === "text/sourceText")).toBe(true);

    // 3. Surgical patch preserves layers and returns fresh preview images
    const patched = (await animatorTools.handlers.anim_patch!(
      {
        id: built.id,
        edits: [{ layer: "Headline", prop: "text/sourceText", value: "5 HABITS THAT WORK" }],
      },
      ctx,
    )) as { applied: string[]; layers: unknown[]; _images: Array<{ jpeg: string }> };
    expect(patched.applied).toEqual(["Headline.text/sourceText"]);
    expect(patched.layers).toHaveLength(2);
    expect(patched._images).toHaveLength(3);

    // 4. Preview at custom timestamps
    const previewed = (await animatorTools.handlers.anim_preview!(
      { id: built.id, times: [0.5, 1.0], max_side: 480 },
      ctx,
    )) as { _images: Array<{ text: string; jpeg: string }> };
    expect(previewed._images).toHaveLength(2);
    expect(previewed._images[0]!.text).toContain("t=0.50s");

    // 5. Render to transparent WebM + verify clip, project.ecproj, and preview.jpg HTTP endpoints
    const rendered = (await animatorTools.handlers.anim_render!({ id: built.id, mode: "overlay" }, ctx)) as {
      mode: string;
      bytes: number;
    };
    expect(rendered.mode).toBe("overlay");
    expect(rendered.bytes).toBeGreaterThan(2000);

    const clipRes = await call("GET", `/api/animator/${built.id}/clip`);
    expect(clipRes.status).toBe(200);
    expect(clipRes.headers.get("content-type")).toBe("video/webm");

    const projRes = await call("GET", `/api/animator/${built.id}/project`);
    expect(projRes.status).toBe(200);
    expect(projRes.headers.get("content-disposition")).toContain(".ecproj");

    const previewJpg = await call("GET", `/api/animator/${built.id}/preview.jpg`);
    expect(previewJpg.status).toBe(200);
    expect(previewJpg.headers.get("content-type")).toBe("image/jpeg");
  }, 60_000);
});
