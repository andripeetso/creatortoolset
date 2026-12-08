import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { TaskKind } from "../tasks";
import type { StemsInput } from "./enhance";

const dir = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "enhance-task-test-"));
process.env.DATA_DIR = dir;

const registered = new Map<string, TaskKind<any, any>>();
const ffmpegCalls: string[][] = [];

vi.mock("../tasks", async (real) => {
  const actual = await real<typeof import("../tasks")>();
  return {
    ...actual,
    taskKind: vi.fn((kind: string, def: TaskKind<any, any>) => {
      registered.set(kind, def);
      return actual.taskKind(kind, def);
    }),
  };
});

vi.mock("../../library/media/run", async (real) => {
  const actual = await real<typeof import("../../library/media/run")>();
  return {
    ...actual,
    ffmpeg: vi.fn(async (args: string[], soon?: boolean) => {
      ffmpegCalls.push(args);
      return actual.ffmpeg(args, soon);
    }),
  };
});

const { wav16 } = await import("../../lib/nvidia-voice");
const { STEMS_TASK } = await import("./enhance");

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("STEMS_TASK adelay clamping", () => {
  it("clamps negative clip start times (c.at < 0) to adelay=0:all=1 so FFmpeg never rejects negative delays", async () => {
    const def = registered.get(STEMS_TASK) as TaskKind<StemsInput, null>;
    expect(def).toBeDefined();

    const clipFile = path.join(dir, "tiny-acrobatics-vo.wav");
    const samples = new Float32Array(48_000 * 3);
    for (let i = 0; i < samples.length; i++) samples[i] = 0.2 * Math.sin((2 * Math.PI * 440 * i) / 48_000);
    writeFileSync(clipFile, wav16(samples));
    const taskDir = path.join(dir, "run");
    mkdirSync(taskDir, { recursive: true });

    const input: StemsInput = {
      edit: "edit-1",
      variant: "v1",
      key: "stems-key",
      secs: 3,
      parts: [
        {
          name: "voice.m4a",
          clips: [
            { file: "vo", at: -0.25, from: 0, dur: 1.2 },
            { file: "vo", at: 1.5, from: 0, dur: 1.0 },
          ],
        },
      ],
      mix: { "voice.m4a": 1 },
      files: { vo: clipFile },
      set: {
        groups: [{ key: "voice.m4a", label: "Tiny Acrobatics Voice", mix: 1 }],
        fx: [],
        voice: "voice.m4a",
        duration: 3,
      },
    };

    ffmpegCalls.length = 0;
    const out = await def.run(input, {
      dir: taskDir,
      file: async () => clipFile,
      call: async () => null,
      beat: () => {},
      signal: new AbortController().signal,
      where: "computer",
    });
    expect(out.files).toEqual(["voice.m4a", "mix.m4a"]);

    const filterIdx = ffmpegCalls[0]!.indexOf("-filter_complex");
    expect(filterIdx).toBeGreaterThan(-1);
    const filterGraph = ffmpegCalls[0]![filterIdx + 1]!;
    expect(filterGraph).toContain("adelay=0:all=1");
    expect(filterGraph).toContain("adelay=1500:all=1");
    expect(filterGraph).not.toContain("adelay=-");
  });
});
