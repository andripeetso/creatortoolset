import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  assertInsideDir,
  ecBuild,
  ecInspect,
  ecPatch,
  ecPreview,
  ecRender,
  effectcraftStatus,
  starterExtendScript,
} from "./effectcraft";

const hasCli = effectcraftStatus(true).cli;

describe("EffectCraft runner & security confinement", () => {
  const workDir = mkdtempSync(path.join(tmpdir(), "ec-runner-test-"));

  afterAll(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  it("confines all project and output paths strictly inside itemDir", () => {
    const inside = path.join(workDir, "project.ecproj");
    expect(assertInsideDir(workDir, inside)).toBe(path.resolve(inside));
    expect(() => assertInsideDir(workDir, path.join(workDir, "..", "escape.ecproj"))).toThrow(/escapes/);
    expect(() => assertInsideDir(workDir, `${workDir}-sibling/evil.ecproj`)).toThrow(/escapes/);
  });

  it.skipIf(!hasCli)("builds, inspects, surgically patches, previews over dark checkerboard, and renders transparent VP9 WebM", async () => {
    const projPath = path.join(workDir, "project.ecproj");
    const scriptPath = path.join(workDir, "script.jsx");
    const sheetPath = path.join(workDir, "preview.jpg");
    const webmPath = path.join(workDir, "clip.webm");

    const jsx = starterExtendScript({
      name: "Kinetic Stat",
      text: "10X FASTER",
      width: 1080,
      height: 1920,
      fps: 30,
      seconds: 1.5,
    });

    const built = await ecBuild(workDir, projPath, scriptPath, jsx);
    expect(existsSync(projPath)).toBe(true);
    expect(built.info.width).toBe(1080);
    expect(built.info.height).toBe(1920);
    expect(built.info.layers.length).toBe(2);
    expect(built.info.layers.map((l) => l.name)).toEqual(["Headline", "AccentPill"]);

    // Inspect flattened properties of Headline
    const inspected = await ecInspect(workDir, projPath, { layers: ["Headline"], time: 0.75 });
    expect(inspected.layerProps).toHaveLength(1);
    const props = inspected.layerProps![0]!.properties;
    expect(props.some((p) => p.path === "text/sourceText")).toBe(true);

    // Surgical patch: change headline text & opacity without touching AccentPill
    const patched = await ecPatch(workDir, projPath, {
      edits: [
        { layer: "Headline", prop: "text/sourceText", value: "20X FASTER" },
        { layer: "AccentPill", prop: "Transform.Opacity", value: 85 },
      ],
    });
    expect(patched.applied).toEqual(["Headline.text/sourceText", "AccentPill.Transform.Opacity"]);
    expect(patched.info.layers).toHaveLength(2);

    const afterPatch = await ecInspect(workDir, projPath, { layers: ["Headline"], time: 0.75 });
    const textProp = afterPatch.layerProps![0]!.properties.find((p) => p.path === "text/sourceText");
    expect(String(textProp?.value ?? "")).toContain("20X FASTER");

    // Preview over dark studio checkerboard -> produces base64 frames, contact sheet, and standard stills
    const preview = await ecPreview(workDir, projPath, {
      times: [0.3, 0.75, 1.2],
      maxSide: 512,
      transparent: true,
      sheetPath,
      updateStills: true,
    });
    expect(preview.frames).toHaveLength(3);
    expect(preview.frames[1]!.jpegBase64.length).toBeGreaterThan(500);
    expect(existsSync(sheetPath)).toBe(true);
    expect(existsSync(path.join(workDir, "middle.png"))).toBe(true);

    // Full GPU render to transparent VP9+RGBA WebM
    const rendered = await ecRender(workDir, projPath, webmPath, { mode: "overlay", sheetPath });
    expect(existsSync(webmPath)).toBe(true);
    expect(rendered.bytes).toBeGreaterThan(2000);
    expect(statSync(webmPath).size).toBe(rendered.bytes);
  }, 60_000);
});
