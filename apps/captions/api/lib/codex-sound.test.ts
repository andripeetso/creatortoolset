import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { codexSound } from "./codex-sound";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ spawn }));
vi.mock("./local-ai", () => ({
  binFor: async () => "codex",
  toolPath: () => "",
}));
vi.mock("node:timers/promises", () => ({ setTimeout: async () => {} }));

afterEach(() => vi.unstubAllGlobals());

function serve(...answers: unknown[]) {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    kill: vi.fn(),
  });
  const calls: unknown[] = [];
  child.stdin.on("data", (data) => {
    const { id, method, params } = JSON.parse(String(data));
    if (!id) return;
    if (method === "mcpServer/tool/call") calls.push(params);
    const result = method === "initialize" ? {} : method === "thread/start" ? { thread: { id: "test" } } : answers.shift();
    child.stdout.write(JSON.stringify({ id, result }) + "\n");
  });
  spawn.mockReturnValueOnce(child);
  return { calls, child };
}

const make = () => codexSound("page turn", 1.5, ".", AbortSignal.timeout(3000));
const link = (host: string) => ({
  content: [
    {
      type: "resource_link",
      mimeType: "audio/wav",
      size: 48,
      _meta: { "openai/downloadUrl": "https://" + host + "/take" },
    },
  ],
});

it("polls an existing take and saves only the complete WAV", async () => {
  const { calls, child } = serve(
    { content: [{ type: "text", text: "Pending. Task ID: audiogen_abc123" }] },
    link("sdmnttest.oaiusercontent.com"),
  );
  const wav = new Uint8Array(48);
  wav.set(Buffer.from("RIFF....WAVE"));
  const download = vi.fn(async () => new Response(wav));
  vi.stubGlobal("fetch", download);
  expect(await make()).toEqual(Buffer.from(wav));
  expect(calls).toMatchObject([
    {
      tool: "sound.generate_audio",
      arguments: { caption: { description: "page turn" }, seconds: 1.5 },
    },
    {
      tool: "sound.get_audio_result",
      arguments: { task_id: "audiogen_abc123" },
    },
  ]);
  expect(download).toHaveBeenCalledTimes(1);
  expect(child.kill).toHaveBeenCalledOnce();
});

it("stops on refusal, an unexpected download host or a truncated recording", async () => {
  const download = vi.fn(async () => new Response("broken"));
  vi.stubGlobal("fetch", download);
  for (const reply of [{ isError: true }, link("example.invalid"), link("sdmnttest.oaiusercontent.com")]) {
    const { calls, child } = serve(reply);
    await expect(make()).rejects.toThrow(/ChatGPT Sound/);
    expect(calls).toHaveLength(1);
    expect(child.kill).toHaveBeenCalledOnce();
  }
  expect(download).toHaveBeenCalledTimes(1);
});
