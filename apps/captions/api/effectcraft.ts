import { spawn } from "node:child_process";
import { existsSync, statSync, watch, type FSWatcher } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AnimationLayerSummary, AnimationMode, EffectCraftStatus } from "../contracts/animator";
import { isCloud } from "./lib/env";

const STILLS = ["first", "middle", "last"] as const;

/**
 * Confined EffectCraft CLI & Desktop App runner (`apps/captions/api/effectcraft.ts`).
 *
 * Security invariants:
 * - Every project, script, and render output path is resolved and verified inside `itemDir`.
 * - Every CLI subprocess runs with `cwd: itemDir`, explicit wall-clock timeout, and detached
 *   process-group kill (`process.kill(-pid, "SIGKILL")`) on timeout or abort.
 * - EffectCraft's scripting file-write & network access remain OFF by default (never passed).
 */

const SCRIPT_TIMEOUT_MS = 30_000;
const INSPECT_TIMEOUT_MS = 15_000;
const FRAME_TIMEOUT_MS = 30_000;
const RENDER_TIMEOUT_MS = 180_000;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;

export interface EcCompLayerRaw {
  id: number;
  index: number;
  name: string;
  type: string;
  in: number;
  out: number;
  parent?: number | null;
  switches?: {
    video?: boolean;
    three_d?: boolean;
    locked?: boolean;
    shy?: boolean;
  };
}

export interface EcProjectInfo {
  version?: string;
  compName: string;
  width: number;
  height: number;
  fps: number;
  duration: number;
  layers: AnimationLayerSummary[];
  raw: Record<string, unknown>;
}

export interface EcLayerProps {
  layer: string;
  name?: string;
  properties: Array<{ path: string; type: string; value: unknown }>;
}

export interface EcPreviewFrame {
  time: number;
  label: string;
  jpegBase64: string;
  pngPath: string;
}

export interface EcPatchEdit {
  layer: string;
  prop: string;
  value?: unknown;
  time?: number;
  expression?: string;
}

export interface EcPatchCommand {
  command: string;
  params?: Record<string, unknown>;
}

/* ---- Binary discovery (cached briefly so status endpoints stay instant) ---- */

interface ResolvedBinaries {
  checkedAt: number;
  cliPath: string | null;
  appPath: string | null;
  appIsBundle: boolean;
  version?: string;
}

let cachedBins: ResolvedBinaries | null = null;
const CACHE_TTL_MS = 15_000;

function findInPath(name: string): string | null {
  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function candidateRoots(): string[] {
  const cwd = process.cwd();
  const roots = new Set<string>([
    path.resolve(cwd, "../../.."),
    path.resolve(cwd, "../.."),
    path.resolve(cwd, ".."),
    path.join(os.homedir(), "Applications"),
  ]);
  return [...roots];
}

let versionProbeInFlight = false;

export function resolveEffectCraftBinaries(force = false): ResolvedBinaries {
  const now = Date.now();
  if (isCloud()) return { checkedAt: now, cliPath: null, appPath: null, appIsBundle: false };
  if (!force && cachedBins && now - cachedBins.checkedAt < CACHE_TTL_MS) return cachedBins;

  const envCli = process.env.EFFECTCRAFT_CLI?.trim();
  const envApp = process.env.EFFECTCRAFT_APP?.trim();

  const cliCandidates: string[] = [
    ...(envCli ? [envCli] : []),
    "/Applications/EffectCraft.app/Contents/MacOS/effectcraft-cli",
    "/Applications/Creator Toolset/EffectCraft.app/Contents/MacOS/effectcraft-cli",
    path.join(os.homedir(), "Applications/EffectCraft.app/Contents/MacOS/effectcraft-cli"),
    "/opt/homebrew/bin/effectcraft-cli",
    "/usr/local/bin/effectcraft-cli",
    path.join(os.homedir(), ".local/bin/effectcraft-cli"),
    path.join(os.homedir(), ".cargo/bin/effectcraft-cli"),
    "/Volumes/WinningFriends/GitHub/artcraft/effectcraft/target/release/effectcraft-cli",
    "/Volumes/WinningFriends/GitHub/artcraft/effectcraft/target/debug/effectcraft-cli",
    ...candidateRoots().flatMap((r) => [
      path.join(r, "artcraft/effectcraft/target/release/effectcraft-cli"),
      path.join(r, "effectcraft/target/release/effectcraft-cli"),
    ]),
  ];

  const cliPath = cliCandidates.find((p) => existsSync(p)) ?? findInPath("effectcraft-cli");

  const appBundleCandidates: string[] = [
    ...(envApp && envApp.endsWith(".app") ? [envApp] : []),
    "/Applications/EffectCraft.app",
    "/Applications/Creator Toolset/EffectCraft.app",
    path.join(os.homedir(), "Applications/EffectCraft.app"),
  ];
  const appBinCandidates: string[] = [
    ...(envApp && !envApp.endsWith(".app") ? [envApp] : []),
    "/Volumes/WinningFriends/GitHub/artcraft/effectcraft/target/release/effectcraft",
    "/Volumes/WinningFriends/GitHub/artcraft/effectcraft/target/debug/effectcraft",
    ...candidateRoots().flatMap((r) => [
      path.join(r, "artcraft/effectcraft/target/release/effectcraft"),
      path.join(r, "effectcraft/target/release/effectcraft"),
    ]),
  ];

  const foundBundle = appBundleCandidates.find((p) => existsSync(p)) ?? null;
  const foundBin = foundBundle ? null : (appBinCandidates.find((p) => existsSync(p)) ?? findInPath("effectcraft"));
  const appPath = foundBundle ?? foundBin;
  const appIsBundle = !!foundBundle;
  const prevVersion = cachedBins?.cliPath === cliPath ? cachedBins.version : undefined;

  cachedBins = { checkedAt: now, cliPath: cliPath ?? null, appPath, appIsBundle, version: prevVersion };

  // Probe CLI version asynchronously in the background so status calls stay <1ms
  if (cliPath && !prevVersion && !versionProbeInFlight) {
    versionProbeInFlight = true;
    void runSubprocess(cliPath, ["info", "--empty", "--json"], path.dirname(cliPath), 4000)
      .then((res) => {
        if (res.code === 0) {
          const parsed = JSON.parse(res.stdout) as { version?: string };
          if (typeof parsed.version === "string" && cachedBins && cachedBins.cliPath === cliPath) {
            cachedBins.version = parsed.version;
          }
        }
      })
      .catch(() => {})
      .finally(() => {
        versionProbeInFlight = false;
      });
  }

  return cachedBins;
}

export function effectcraftStatus(force = false): EffectCraftStatus {
  const b = resolveEffectCraftBinaries(force);
  return { cli: !!b.cliPath, app: !!b.appPath, ...(b.version ? { version: b.version } : {}) };
}

export function resetEffectCraftCache(): void {
  cachedBins = null;
}

/* ---- Path confinement & subprocess runner ---- */

export function assertInsideDir(rootDir: string, targetPath: string): string {
  const root = path.resolve(rootDir);
  const resolved = path.resolve(targetPath);
  if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
    throw new Error(`Path escapes animation folder: ${targetPath}`);
  }
  return resolved;
}

interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
  durationMs: number;
}

function runSubprocess(bin: string, args: string[], cwd: string, timeoutMs: number): Promise<ExecResult> {
  if (isCloud()) {
    return Promise.reject(new Error("Layered animation rendering runs on a connected Mac, not on Cloud."));
  }
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const child = spawn(bin, args, {
      cwd,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, RUST_BACKTRACE: "0" },
    });

    let stdout = "";
    let stderr = "";
    let killed = false;

    const timer = setTimeout(() => {
      killed = true;
      killTree(child.pid);
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_OUTPUT_BYTES) stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_OUTPUT_BYTES) stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const durationMs = Date.now() - started;
      if (killed) {
        reject(new Error(`Animation render timed out after ${Math.round(timeoutMs / 1000)}s`));
        return;
      }
      resolve({ code: code ?? 1, stdout, stderr, durationMs });
    });
  });
}

function killTree(pid: number | undefined): void {
  if (!pid) return;
  try {
    if (process.platform !== "win32") process.kill(-pid, "SIGKILL");
    else process.kill(pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* already exited */
    }
  }
}

function requireCli(): string {
  const cli = resolveEffectCraftBinaries().cliPath;
  if (!cli) {
    throw new Error(
      "Layered animation engine is not available on this machine. Connect a Mac running Creator Toolset or use standard Animator.",
    );
  }
  return cli;
}

/* ---- Starter animation script generator ---- */

export function starterExtendScript(opts: {
  name?: string;
  text?: string;
  width: number;
  height: number;
  fps: number;
  seconds: number;
}): string {
  const compName = (opts.name || "Animation").replace(/[^a-zA-Z0-9 _-]/g, "").slice(0, 48) || "Animation";
  const headline = (opts.text || "YOUR TITLE HERE").replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r?\n/g, "\\r");
  const w = opts.width;
  const h = opts.height;
  const fps = opts.fps;
  const dur = Math.max(1.2, Math.min(30, opts.seconds));
  const cx = Math.round(w / 2);
  const cy = Math.round(h * (h > w ? 0.62 : 0.5));
  const pillW = Math.round(w * (h > w ? 0.78 : 0.55));
  const pillH = Math.round(Math.min(w, h) * 0.14);
  const fontSize = Math.round(Math.min(w, h) * 0.056);
  const outStart = Math.max(0.6, +(dur - 0.35).toFixed(2));

  return `// Layered animation script
app.beginUndoGroup("Build ${compName}");
var comp = app.project.items.addComp(${JSON.stringify(compName)}, ${w}, ${h}, 1, ${dur}, ${fps});

// Layer 2 (back): Rounded dark glass pill
var pill = comp.layers.addShape();
pill.name = "AccentPill";
var pGrp = pill.property("ADBE Root Vectors Group").addProperty("ADBE Vector Group");
var pVec = pGrp.property("ADBE Vectors Group");
var rect = pVec.addProperty("ADBE Vector Shape - Rect");
rect.property("ADBE Vector Rect Size").setValue([${pillW}, ${pillH}]);
rect.property("ADBE Vector Rect Roundness").setValue(28);
var fill = pVec.addProperty("ADBE Vector Graphic - Fill");
fill.property("ADBE Vector Fill Color").setValue([0.07, 0.08, 0.12, 1]);
fill.property("ADBE Vector Fill Opacity").setValue(90);

var pTf = pill.property("ADBE Transform Group");
pTf.property("ADBE Position").setValue([${cx}, ${cy}]);
var pScale = pTf.property("ADBE Scale");
pScale.setValueAtTime(0.0, [0, 100]);
pScale.setValueAtTime(0.32, [104, 100]);
pScale.setValueAtTime(0.45, [100, 100]);
pScale.setValueAtTime(${outStart}, [100, 100]);
pScale.setValueAtTime(${dur}, [0, 100]);
var ease = new KeyframeEase(0, 72);
for (var k = 1; k <= pScale.numKeys; k++) {
  pScale.setTemporalEaseAtKey(k, [ease, ease], [ease, ease]);
}

// Layer 1 (front): Headline text
var txt = comp.layers.addText("${headline}");
txt.name = "Headline";
var tdProp = txt.property("ADBE Text Properties").property("ADBE Text Document");
var td = tdProp.value;
td.fontSize = ${fontSize};
td.fillColor = [1, 1, 1];
td.justification = ParagraphJustification.CENTER_JUSTIFY;
tdProp.setValue(td);

var tTf = txt.property("ADBE Transform Group");
var tPos = tTf.property("ADBE Position");
tPos.setValueAtTime(0.08, [${cx}, ${cy + Math.round(fontSize * 0.85)}]);
tPos.setValueAtTime(0.38, [${cx}, ${cy + Math.round(fontSize * 0.34)}]);
var tOp = tTf.property("ADBE Opacity");
tOp.setValueAtTime(0.08, 0);
tOp.setValueAtTime(0.32, 100);
tOp.setValueAtTime(${outStart}, 100);
tOp.setValueAtTime(${dur}, 0);

app.endUndoGroup();
`;
}

/* ---- Core EffectCraft Operations ---- */

export async function ecInspect(
  itemDir: string,
  projectPath: string,
  opts?: { layers?: string[]; time?: number },
): Promise<{ info: EcProjectInfo; layerProps?: EcLayerProps[]; diagnostics: string[] }> {
  const cli = requireCli();
  const safeProj = assertInsideDir(itemDir, projectPath);
  if (!existsSync(safeProj)) throw new Error("Animation project has not been built yet.");

  const res = await runSubprocess(cli, ["info", "--project", safeProj, "--json"], itemDir, INSPECT_TIMEOUT_MS);
  if (res.code !== 0) {
    throw new Error(`Animation inspect failed: ${(res.stderr || res.stdout).trim().slice(0, 400)}`);
  }
  const raw = JSON.parse(res.stdout) as Record<string, unknown>;
  const ac = (raw.activeComp as Record<string, unknown> | null) ?? null;
  const rawLayers = Array.isArray(ac?.layers) ? (ac.layers as EcCompLayerRaw[]) : [];
  const layers: AnimationLayerSummary[] = rawLayers.map((l) => ({
    id: l.id,
    index: l.index,
    name: l.name,
    type: l.type,
    in: l.in,
    out: l.out,
    parent: l.parent ?? null,
    threeD: l.switches?.three_d === true,
    enabled: l.switches?.video !== false,
  }));

  const info: EcProjectInfo = {
    version: typeof raw.version === "string" ? raw.version : undefined,
    compName: typeof ac?.name === "string" ? ac.name : "Comp 1",
    width: typeof ac?.width === "number" ? ac.width : 1080,
    height: typeof ac?.height === "number" ? ac.height : 1920,
    fps: typeof ac?.frameRate === "number" ? ac.frameRate : 30,
    duration: typeof ac?.duration === "number" ? ac.duration : 3,
    layers,
    raw,
  };

  let layerProps: EcLayerProps[] | undefined;
  const diagnostics: string[] = [];
  if (layers.length === 0) {
    diagnostics.push("Active composition has 0 layers.");
  }

  const wanted = opts?.layers?.filter((s) => s.trim().length > 0).slice(0, 12) ?? [];
  if (wanted.length > 0) {
    layerProps = [];
    for (const ref of wanted) {
      const args = ["props", "-", ref, "--flat", "--project", safeProj, "--json"];
      if (typeof opts?.time === "number" && Number.isFinite(opts.time)) args.push("--time", String(opts.time));
      const pr = await runSubprocess(cli, args, itemDir, INSPECT_TIMEOUT_MS);
      if (pr.code === 0) {
        try {
          const parsed = JSON.parse(pr.stdout) as { name?: string; properties?: Array<{ path: string; type: string; value: unknown }> };
          const props = parsed.properties ?? [];
          layerProps.push({ layer: ref, name: parsed.name, properties: props });
          // Safe-zone check on position
          const posProp = props.find((p) => p.path === "transform/position");
          if (posProp && Array.isArray(posProp.value) && posProp.value.length >= 2) {
            const [px, py] = posProp.value as [number, number];
            if (typeof px === "number" && typeof py === "number") {
              if (px < 0 || px > info.width || py < 0 || py > info.height) {
                diagnostics.push(`Layer "${parsed.name ?? ref}" position [${Math.round(px)}, ${Math.round(py)}] is outside ${info.width}×${info.height} canvas.`);
              } else if (info.height > info.width && (py > info.height * 0.82 || px > info.width * 0.86)) {
                diagnostics.push(`Layer "${parsed.name ?? ref}" at [${Math.round(px)}, ${Math.round(py)}] sits near 9:16 social UI chrome (bottom 18% / right 14%).`);
              }
            }
          }
        } catch {
          layerProps.push({ layer: ref, properties: [] });
        }
      } else {
        diagnostics.push(`Could not read properties of layer "${ref}": ${(pr.stderr || pr.stdout).trim().slice(0, 200)}`);
      }
    }
  }

  return { info, ...(layerProps ? { layerProps } : {}), diagnostics };
}

export async function ecBuild(
  itemDir: string,
  projectPath: string,
  scriptPath: string,
  script: string,
  opts?: { modifyExisting?: boolean },
): Promise<{ info: EcProjectInfo; output: string; durationMs: number }> {
  const cli = requireCli();
  await mkdir(itemDir, { recursive: true });
  const safeProj = assertInsideDir(itemDir, projectPath);
  const safeScript = assertInsideDir(itemDir, scriptPath);
  await writeFile(safeScript, script, "utf8");

  const args = ["script", safeScript];
  if (opts?.modifyExisting && existsSync(safeProj)) {
    args.push(safeProj);
  }
  args.push("--save-as", safeProj, "--json");

  const res = await runSubprocess(cli, args, itemDir, SCRIPT_TIMEOUT_MS);
  let parsed: { ok?: boolean; output?: string; error?: { message?: string; line?: number; column?: number } | null } = {};
  try {
    parsed = JSON.parse(res.stdout) as typeof parsed;
  } catch {
    // fall back to raw stderr/stdout
  }
  if (res.code !== 0 || parsed.ok === false) {
    const loc = parsed.error?.line ? ` (line ${parsed.error.line}${parsed.error.column ? `:${parsed.error.column}` : ""})` : "";
    const msg = parsed.error?.message || res.stderr.trim() || res.stdout.trim() || "Animation script execution failed";
    throw new Error(`Animation script error${loc}: ${msg}`);
  }

  const { info } = await ecInspect(itemDir, safeProj);
  return { info, output: parsed.output ?? "", durationMs: res.durationMs };
}

export async function ecPatch(
  itemDir: string,
  projectPath: string,
  patch: {
    edits?: EcPatchEdit[];
    commands?: EcPatchCommand[];
    script?: string;
  },
): Promise<{ info: EcProjectInfo; applied: string[]; durationMs: number }> {
  const cli = requireCli();
  const safeProj = assertInsideDir(itemDir, projectPath);
  if (!existsSync(safeProj)) throw new Error("Animation project has not been built yet. Run anim_build first.");

  const started = Date.now();
  const applied: string[] = [];

  if (patch.commands && patch.commands.length > 0) {
    const cmdFile = assertInsideDir(itemDir, path.join(itemDir, ".patch-commands.json"));
    try {
      await writeFile(cmdFile, JSON.stringify(patch.commands), "utf8");
      const res = await runSubprocess(cli, ["run", "--commands", cmdFile, "--project", safeProj, "--save", "--json"], itemDir, SCRIPT_TIMEOUT_MS);
      if (res.code !== 0) {
        throw new Error(`Animation command patch failed: ${(res.stderr || res.stdout).trim().slice(0, 400)}`);
      }
      applied.push(`${patch.commands.length} command(s)`);
    } finally {
      await rm(cmdFile, { force: true }).catch(() => {});
    }
  }

  if (patch.edits && patch.edits.length > 0) {
    for (const edit of patch.edits) {
      const valStr = edit.value === undefined ? "" : typeof edit.value === "string" ? edit.value : JSON.stringify(edit.value);
      const args = ["set", "-", edit.layer, edit.prop, valStr, "--project", safeProj, "--save", "--json"];
      if (typeof edit.time === "number" && Number.isFinite(edit.time)) args.push("--time", String(edit.time));
      if (typeof edit.expression === "string") args.push("--expression", edit.expression);
      const res = await runSubprocess(cli, args, itemDir, INSPECT_TIMEOUT_MS);
      if (res.code !== 0) {
        throw new Error(`Failed to set ${edit.layer} → ${edit.prop}: ${(res.stderr || res.stdout).trim().slice(0, 300)}`);
      }
      applied.push(`${edit.layer}.${edit.prop}`);
    }
  }

  if (patch.script && patch.script.trim().length > 0) {
    const patchJsx = assertInsideDir(itemDir, path.join(itemDir, ".patch.jsx"));
    try {
      await writeFile(patchJsx, patch.script, "utf8");
      const res = await runSubprocess(cli, ["script", patchJsx, safeProj, "--save-as", safeProj, "--json"], itemDir, SCRIPT_TIMEOUT_MS);
      let parsed: { ok?: boolean; error?: { message?: string; line?: number } | null } = {};
      try {
        parsed = JSON.parse(res.stdout) as typeof parsed;
      } catch {
        /* raw */
      }
      if (res.code !== 0 || parsed.ok === false) {
        const loc = parsed.error?.line ? ` (line ${parsed.error.line})` : "";
        throw new Error(`Animation patch script error${loc}: ${parsed.error?.message || res.stderr.trim() || res.stdout.trim()}`);
      }
      applied.push("script patch");
    } finally {
      await rm(patchJsx, { force: true }).catch(() => {});
    }
  }

  const { info } = await ecInspect(itemDir, safeProj);
  return { info, applied, durationMs: Date.now() - started };
}

/* ---- Fast GPU preview stills & compositing (over footage or dark checkerboard) ---- */

function hasFfmpeg(): boolean {
  return !!findInPath("ffmpeg");
}

async function compositeOverBackdrop(
  overlayPng: string,
  outJpeg: string,
  cwd: string,
  width: number,
  height: number,
  backdropPath?: string,
): Promise<boolean> {
  if (!hasFfmpeg()) return false;
  const safeW = Math.max(64, Math.min(1280, Math.round(width / 2) * 2));
  const safeH = Math.max(64, Math.min(1280, Math.round(height / 2) * 2));
  const args =
    backdropPath && existsSync(backdropPath)
      ? [
          "-y",
          "-v",
          "error",
          "-i",
          backdropPath,
          "-i",
          overlayPng,
          "-filter_complex",
          `[0:v]scale=${safeW}:${safeH}:force_original_aspect_ratio=increase,crop=${safeW}:${safeH}[bg];[1:v]scale=${safeW}:${safeH}[ov];[bg][ov]overlay=0:0`,
          "-frames:v",
          "1",
          "-q:v",
          "3",
          outJpeg,
        ]
      : [
          "-y",
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          // Dark studio checkerboard so white text & glow stand out with high contrast
          `color=c=#181A22:s=${safeW}x${safeH}:d=1,geq=r='if(mod(floor(X/24)+floor(Y/24),2),28,20)':g='if(mod(floor(X/24)+floor(Y/24),2),31,23)':b='if(mod(floor(X/24)+floor(Y/24),2),40,30)'`,
          "-i",
          overlayPng,
          "-filter_complex",
          `[1:v]scale=${safeW}:${safeH}[ov];[0:v][ov]overlay=0:0`,
          "-frames:v",
          "1",
          "-q:v",
          "3",
          outJpeg,
        ];
  const res = await runSubprocess("ffmpeg", args, cwd, 15_000);
  return res.code === 0 && existsSync(outJpeg);
}

async function buildContactSheet(jpegs: string[], sheetOut: string, cwd: string): Promise<void> {
  if (!hasFfmpeg() || jpegs.length === 0) return;
  if (jpegs.length === 1) {
    const buf = await readFile(jpegs[0]!);
    await writeFile(sheetOut, buf);
    return;
  }
  const cols = Math.min(jpegs.length, 3);
  const rows = Math.ceil(jpegs.length / cols);
  const inputs = jpegs.flatMap((p) => ["-i", p]);
  const filter = `${jpegs.map((_, i) => `[${i}:v]`).join("")}xstack=inputs=${jpegs.length}:layout=${jpegs
    .map((_, i) => {
      const c = i % cols;
      const r = Math.floor(i / cols);
      return `${c === 0 ? "0" : Array.from({ length: c }, (_, k) => `w${k}`).join("+")}_${r === 0 ? "0" : Array.from({ length: r }, (_, k) => `h${k * cols}`).join("+")}`;
    })
    .join("|")}:fill=0x111318[out]`;
  const res = await runSubprocess("ffmpeg", ["-y", "-v", "error", ...inputs, "-filter_complex", filter, "-map", "[out]", "-frames:v", "1", "-q:v", "3", sheetOut], cwd, 15_000);
  if (res.code !== 0 && jpegs[0]) {
    // Fallback to middle frame
    const mid = jpegs[Math.floor(jpegs.length / 2)]!;
    await writeFile(sheetOut, await readFile(mid));
  }
}

export async function ecPreview(
  itemDir: string,
  projectPath: string,
  opts?: {
    times?: number[];
    maxSide?: number;
    transparent?: boolean;
    backdropPath?: string;
    sheetPath?: string;
    updateStills?: boolean;
  },
): Promise<{ info: EcProjectInfo; frames: EcPreviewFrame[]; sheetPath?: string; durationMs: number }> {
  const cli = requireCli();
  const safeProj = assertInsideDir(itemDir, projectPath);
  const started = Date.now();
  const { info } = await ecInspect(itemDir, safeProj);

  const dur = Math.max(0.1, info.duration);
  const validTimes = (opts?.times ?? []).filter((t) => Number.isFinite(t) && t >= 0).slice(0, 6);
  const rawTimes =
    validTimes.length > 0
      ? validTimes
      : [+(dur * 0.15).toFixed(2), +(dur * 0.5).toFixed(2), +(dur * 0.85).toFixed(2)];
  const times = rawTimes.map((t) => Math.max(0, Math.min(dur, t)));
  const maxSide = Math.max(320, Math.min(1080, opts?.maxSide ?? 768));
  const transparent = opts?.transparent !== false;

  const previewDir = assertInsideDir(itemDir, path.join(itemDir, "preview"));
  await mkdir(previewDir, { recursive: true });

  const scale = maxSide / Math.max(info.width, info.height);
  const outW = Math.max(64, Math.round((info.width * scale) / 2) * 2);
  const outH = Math.max(64, Math.round((info.height * scale) / 2) * 2);

  const frames: EcPreviewFrame[] = [];
  const jpegPaths: string[] = [];

  for (let i = 0; i < times.length; i++) {
    const t = times[i]!;
    const pngPath = assertInsideDir(itemDir, path.join(previewDir, `frame_${i}.png`));
    const jpgPath = assertInsideDir(itemDir, path.join(previewDir, `frame_${i}.jpg`));
    const args = ["render-frame", safeProj, "--time", String(t), "--max-side", String(maxSide), "--out", pngPath, "--gpu"];
    if (transparent) args.push("--transparent");
    const res = await runSubprocess(cli, args, itemDir, FRAME_TIMEOUT_MS);
    if (res.code !== 0 || !existsSync(pngPath)) {
      throw new Error(`Animation preview frame at ${t}s failed: ${(res.stderr || res.stdout).trim().slice(0, 300)}`);
    }

    const composited = await compositeOverBackdrop(pngPath, jpgPath, itemDir, outW, outH, opts?.backdropPath);
    const imgPath = composited ? jpgPath : pngPath;
    if (composited) jpegPaths.push(jpgPath);
    const buf = await readFile(imgPath);
    frames.push({
      time: t,
      label: `t=${t.toFixed(2)}s`,
      jpegBase64: buf.toString("base64"),
      pngPath,
    });
  }

  // Refresh standard start/middle/end stills on disk for Animator list/detail thumbnails
  if (opts?.updateStills !== false && frames.length >= 1) {
    const pickIdx = [0, Math.floor(frames.length / 2), frames.length - 1];
    for (let k = 0; k < STILLS.length; k++) {
      const srcPng = frames[pickIdx[k]!]?.pngPath;
      if (srcPng && existsSync(srcPng)) {
        const dst = assertInsideDir(itemDir, path.join(itemDir, `${STILLS[k]}.png`));
        await writeFile(dst, await readFile(srcPng));
      }
    }
  }

  let sheetOut: string | undefined;
  if (opts?.sheetPath && jpegPaths.length > 0) {
    sheetOut = assertInsideDir(itemDir, opts.sheetPath);
    await buildContactSheet(jpegPaths, sheetOut, itemDir);
  }

  return { info, frames, sheetPath: sheetOut, durationMs: Date.now() - started };
}

/* ---- Full GPU Video Render (VP9+RGBA WebM or H.264 MP4) ---- */

export async function ecRender(
  itemDir: string,
  projectPath: string,
  outClipPath: string,
  opts: { mode: AnimationMode; sheetPath?: string },
): Promise<{ info: EcProjectInfo; bytes: number; durationMs: number }> {
  const cli = requireCli();
  const safeProj = assertInsideDir(itemDir, projectPath);
  const safeOut = assertInsideDir(itemDir, outClipPath);
  if (!existsSync(safeProj)) throw new Error("Animation project has not been built yet.");

  const started = Date.now();
  const args =
    opts.mode === "overlay"
      ? ["render", safeProj, "--format", "webm", "--webm-codec", "vp9", "--channels", "rgba", "--gpu", "--out", safeOut]
      : ["render", safeProj, "--format", "h264", "--channels", "rgb", "--gpu", "--out", safeOut];

  const res = await runSubprocess(cli, args, itemDir, RENDER_TIMEOUT_MS);
  if (res.code !== 0 || !existsSync(safeOut)) {
    throw new Error(`Animation render failed: ${(res.stderr || res.stdout).trim().slice(0, 400)}`);
  }

  const bytes = statSync(safeOut).size;
  const { info } = await ecPreview(itemDir, safeProj, {
    maxSide: 720,
    transparent: opts.mode === "overlay",
    sheetPath: opts.sheetPath,
    updateStills: true,
  });

  return { info, bytes, durationMs: Date.now() - started };
}

/* ---- Live Link: Launch desktop animation editor + Watch project saves ---- */

const activeWatchers = new Map<string, { watcher: FSWatcher; timer?: ReturnType<typeof setTimeout>; lastMtime: number }>();

export function isWatchingProject(key: string): boolean {
  return activeWatchers.has(key);
}

export function stopWatchingProject(key: string): void {
  const entry = activeWatchers.get(key);
  if (!entry) return;
  if (entry.timer) clearTimeout(entry.timer);
  try {
    entry.watcher.close();
  } catch {
    /* ignore */
  }
  activeWatchers.delete(key);
}

export function ecOpenAndWatch(
  key: string,
  itemDir: string,
  projectPath: string,
  onSaved: () => void,
): { launched: boolean; watching: boolean; message: string } {
  if (isCloud()) {
    throw new Error("Desktop animation editor runs on a connected Mac, not on Cloud.");
  }
  const safeProj = assertInsideDir(itemDir, projectPath);
  if (!existsSync(safeProj)) {
    throw new Error("Animation project has not been built yet.");
  }

  const bins = resolveEffectCraftBinaries();
  if (!bins.appPath) {
    throw new Error("Desktop animation editor is not installed on this Mac.");
  }

  // Launch desktop animation editor directly on the project file
  if (bins.appIsBundle && process.platform === "darwin") {
    const child = spawn("open", ["-a", bins.appPath, safeProj], { detached: true, stdio: "ignore" });
    child.unref();
  } else {
    const child = spawn(bins.appPath, ["--project", safeProj], { cwd: itemDir, detached: true, stdio: "ignore" });
    child.unref();
  }

  // Start (or replace) Live Link watcher on itemDir so atomic saves (rename over project file) are caught reliably
  stopWatchingProject(key);
  const initialMtime = (() => {
    try {
      return statSync(safeProj).mtimeMs;
    } catch {
      return 0;
    }
  })();

  const projBase = path.basename(safeProj);
  try {
    const watcher = watch(itemDir, (_event, filename) => {
      if (filename && filename !== projBase && !String(filename).endsWith(".ecproj")) return;
      const entry = activeWatchers.get(key);
      if (!entry) return;
      if (entry.timer) clearTimeout(entry.timer);
      entry.timer = setTimeout(() => {
        try {
          const st = statSync(safeProj);
          if (st.mtimeMs > entry.lastMtime + 50 && st.size > 0) {
            entry.lastMtime = st.mtimeMs;
            onSaved();
          }
        } catch {
          /* file mid-write or deleted */
        }
      }, 600);
    });
    activeWatchers.set(key, { watcher, lastMtime: initialMtime });
    return {
      launched: true,
      watching: true,
      message: "Opened in the desktop editor with Live Link — press ⌘S to auto-update preview & overlay.",
    };
  } catch {
    return {
      launched: true,
      watching: false,
      message: "Opened in the desktop editor.",
    };
  }
}
