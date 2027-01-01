import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { binFor, toolPath } from "./local-ai";

type Block = {
  type: string;
  text?: string;
  mimeType?: string;
  size?: number;
  _meta?: Record<string, unknown>;
};
type Reply = { thread?: { id?: string }; content?: Block[]; isError?: boolean };
const unavailable = "ChatGPT Sound is unavailable. Check that Codex is up to date and signed in with Sound enabled on your computer.";

// A tool call on the user's own Codex login. No model turn, shell command, or editing tools.
export async function codexSound(prompt: string, seconds: number, dir: string, signal: AbortSignal): Promise<Buffer> {
  const bin = await binFor("codex");
  if (!bin) throw new Error(unavailable);
  signal.throwIfAborted();
  const child = spawn(bin, ["app-server"], {
    cwd: dir,
    env: { ...process.env, PATH: toolPath(bin) },
    stdio: ["pipe", "pipe", "ignore"],
  });
  const lines = createInterface({ input: child.stdout });
  const stop = () => {
    lines.close();
    child.kill();
  };
  child.on("error", stop);
  child.stdin.on("error", stop);
  signal.addEventListener("abort", stop, { once: true });
  const replies = lines[Symbol.asyncIterator]();
  const send = (body: object) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...body }) + "\n");
  let seq = 0;
  async function rpc(method: string, params: object): Promise<Reply> {
    signal.throwIfAborted();
    const id = ++seq;
    send({ id, method, params });
    for (;;) {
      const line = await replies.next();
      if (line.done) throw new Error(unavailable);
      const msg = JSON.parse(line.value);
      if (msg.method && msg.id != null) {
        send({
          id: msg.id,
          error: { code: -32601, message: "Unsupported request" },
        });
        continue;
      }
      if (msg.id !== id) continue;
      if (msg.error || !msg.result) throw new Error(unavailable);
      return msg.result;
    }
  }
  try {
    await rpc("initialize", {
      clientInfo: { name: "creator_toolset", version: "1" },
      capabilities: { experimentalApi: true },
    });
    send({ method: "initialized" });
    const { thread } = await rpc("thread/start", {
      cwd: dir,
      ephemeral: true,
      approvalPolicy: "never",
      sandbox: "read-only",
    });
    if (!thread?.id) throw new Error(unavailable);
    const sound = (tool: string, args: object) =>
      rpc("mcpServer/tool/call", {
        threadId: thread.id,
        server: "codex_apps",
        tool,
        arguments: args,
      });
    let result = await sound("sound.generate_audio", {
      caption: { description: prompt },
      seconds,
    });
    for (;;) {
      const blocks = result.content ?? [];
      const note = blocks.map((b) => b.text ?? "").join("\n");
      if (result.isError || /\b(blocked|failed|declined)\b/i.test(note)) throw new Error("ChatGPT Sound could not make this effect.");
      const wav = blocks.find((b) => b.type === "resource_link" && b.mimeType === "audio/wav");
      if (wav) return await downloadWav(wav, signal);
      const task = note.match(/\baudiogen_[a-z0-9]+\b/i)?.[0];
      if (!task || !/\bpending\b/i.test(note)) throw new Error(unavailable);
      const wait = Number(note.match(/(?:after|in|wait)\s+(\d+)\s*s/i)?.[1] ?? 10);
      await delay(Math.max(1, wait) * 1000, undefined, { signal });
      result = await sound("sound.get_audio_result", { task_id: task });
    }
  } catch (err) {
    if (signal.aborted) throw new Error("The sound request stopped. Check your Sound history before requesting another take.");
    if (err instanceof Error && err.message.startsWith("ChatGPT Sound")) throw err;
    throw new Error(unavailable);
  } finally {
    signal.removeEventListener("abort", stop);
    stop();
  }
}

// Signed links stay on the computer. Only the WAV goes to the edit's Media Library.
async function downloadWav(block: Block, signal: AbortSignal): Promise<Buffer> {
  const url = new URL(String(block._meta?.["openai/downloadUrl"]));
  const size = block.size;
  if (
    url.protocol !== "https:" ||
    !/^sdmnt[a-z0-9]+\.oaiusercontent\.com$/.test(url.host) ||
    !size ||
    !Number.isSafeInteger(size) ||
    size < 44 ||
    size > 116_000_000
  )
    throw new Error(unavailable);
  const res = await fetch(url, { redirect: "error", signal });
  if (res.status !== 200 || !res.body) throw new Error("ChatGPT Sound could not download the recording.");
  const wav = Buffer.alloc(size);
  let used = 0;
  for await (const chunk of res.body) {
    if (used + chunk.length > size) throw new Error(unavailable);
    wav.set(chunk, used);
    used += chunk.length;
  }
  if (used !== size || wav.toString("ascii", 0, 4) !== "RIFF" || wav.toString("ascii", 8, 12) !== "WAVE")
    throw new Error("ChatGPT Sound returned an incomplete recording.");
  return wav;
}
