import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { AuthVars } from "./auth";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "enhance-"));
process.env.NVIDIA_API_KEY = "";
process.env.ELEVENLABS_API_KEY = "";
// This Mac: the server is the person's computer, so a run's task runs here at once (work/tasks.ts)
process.env.CT_LOCAL = "1";
// NVIDIA answers with what it got: the passes' plumbing is what's tested here
vi.mock("./lib/nvidia-voice", async (orig) => ({
  ...(await orig<typeof import("./lib/nvidia-voice")>()),
  studioVoice: async (_key: string, x: Float32Array) => x,
}));
const { enhanceApp, ENHANCE_MOVES, enhancing, enhanceHost } = await import("./enhance");
await import("./work/task-kinds");
const { inRequestWorkspace, inCurrentWorkspace } = await import("./lib/workspace-scope");
const { saveMyKey } = await import("./my-keys");
const { IllegalTransition, move } = await import("./lib/transition");

// x-as: a username; "local" = the admin of an install without sign-in (its sessions run on the server's keys)
const app = new Hono<{ Variables: AuthVars }>();
app.use("*", async (c, next) => {
  const as = c.req.header("x-as") ?? "local";
  c.set("user", { username: as, role: as === "local" ? "admin" : "user", cloud: false, off: [] });
  await next();
});
app.use("*", inRequestWorkspace);
app.route("/", enhanceApp);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const read = async (r: Response | Promise<Response>): Promise<any> => (await r).json();
const as = (who: string, method = "GET", body?: RequestInit["body"]): RequestInit => ({ method, headers: { "x-as": who }, body });
const tone = (seconds: number) => {
  const f = path.join(process.env.DATA_DIR!, `tone${seconds}.wav`);
  execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", `sine=f=220:d=${seconds}`, "-ar", "16000", f]);
  return readFileSync(f);
};
const until = async <T,>(fn: () => Promise<T | null>, ms = 15_000): Promise<T> => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) {
    const v = await fn();
    if (v) return v;
  }
  throw new Error("timed out");
};

describe("Audio Enhancer engines", () => {
  it("runs on the owner's key: the admin's from the server, a member's own, never the server's for a member", async () => {
    expect(await read(app.request("/availability", as("local")))).toMatchObject({ nvidia: false, elevenlabs: false, default: "nvidia" });
    process.env.ELEVENLABS_API_KEY = "not-used";
    expect(await read(app.request("/availability", as("local")))).toMatchObject({ elevenlabs: true });
    expect(await read(app.request("/availability", as("jordan")))).toMatchObject({ elevenlabs: false, default: "nvidia" });
    // a member without a key: told which key to add, the server's key never used for them
    expect((await read(app.request("/availability", as("jordan")))).why).toMatchObject({ elevenlabs: "Add your ElevenLabs key in Settings → API keys" });
    // no key: the session is parked as needs_key with the key to add, not refused
    expect(await read(app.request("/?engine=elevenlabs&name=b.wav", as("jordan", "POST", tone(1))))).toMatchObject({
      status: "needs_key",
      error: "Add your ElevenLabs key in Settings → API keys",
    });
    saveMyKey("jordan", "ELEVENLABS_API_KEY", "jordans-own");
    expect(await read(app.request("/availability", as("jordan")))).toMatchObject({ elevenlabs: true });
    saveMyKey("jordan", "ELEVENLABS_API_KEY", null);
    process.env.ELEVENLABS_API_KEY = "";
    expect(await read(app.request("/?engine=nvidia&name=a.wav", as("local", "POST", tone(1))))).toMatchObject({
      status: "needs_key",
      error: expect.stringMatching(/Add your NVIDIA key/),
    });
    expect((await read(app.request("/?engine=kestrel", as("local", "POST", tone(1))))).error).toMatch(/Engine is one of/);
  });

  it("a parked session runs once its owner adds the key and runs again", async () => {
    process.env.NVIDIA_API_KEY = "";
    const parked = await read(app.request("/?engine=nvidia&name=resume.wav", as("jordan", "POST", tone(1))));
    expect(parked.status).toBe("needs_key");
    saveMyKey("jordan", "NVIDIA_API_KEY", "jordans-nvidia");
    const s = await read(app.request(`/${parked.id}/run?engine=nvidia`, as("jordan", "POST")));
    expect(["queued", "running"]).toContain(s.status); // the pump may start it before the reply
    const m = await until(async () => {
      const cur = await read(app.request(`/${parked.id}`, as("jordan")));
      return cur.status === "done" || cur.status === "error" ? cur : null;
    });
    expect(m.status).toBe("done");
    saveMyKey("jordan", "NVIDIA_API_KEY", null);
  });
});

describe("Audio Enhancer ElevenLabs length", () => {
  it("the clean track is the input's length, not the MP3's encoder delay on top", async () => {
    process.env.ELEVENLABS_API_KEY = "not-used";
    tone(2);
    const src = path.join(process.env.DATA_DIR!, "tone2.wav");
    const mp3 = path.join(process.env.DATA_DIR!, "el2.mp3");
    // what the Voice Isolator's MP3 looks like to a decoder: a LAME-style file without the gapless tag
    execFileSync("ffmpeg", ["-v", "error", "-y", "-i", src, "-c:a", "libmp3lame", "-b:a", "128k", "-write_xing", "0", "-f", "mp3", mp3]);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      if (!String(url).startsWith("https://api.elevenlabs.io/")) throw new Error(`unexpected fetch ${url}`);
      return new Response(readFileSync(mp3), { headers: { "content-type": "audio/mpeg" } });
    });
    try {
      const s = await read(app.request("/?engine=elevenlabs&name=len.wav", as("local", "POST", tone(2))));
      const m = await until(async () => {
        const cur = await read(app.request(`/${s.id}`, as("local")));
        if (cur.status === "error") throw new Error(cur.error);
        return cur.status === "done" ? cur : null;
      });
      const out = path.join(process.env.DATA_DIR!, "enhance", s.id, "enhanced.m4a");
      const seconds = Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", out]).toString());
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(Math.abs(seconds - m.duration)).toBeLessThanOrEqual(0.01);
    } finally {
      fetchSpy.mockRestore();
      process.env.ELEVENLABS_API_KEY = "";
    }
  });
});

describe("Audio Enhancer status moves", () => {
  it("a finished session only starts a new run; a failed one can too; nothing goes done → running", () => {
    expect(() => move(ENHANCE_MOVES, "done", "running", "t")).toThrow(IllegalTransition);
    expect(() => move(ENHANCE_MOVES, "error", "done", "t")).toThrow(IllegalTransition);
    expect(move(ENHANCE_MOVES, "error", "queued", "t")).toBe("queued");
    expect(move(ENHANCE_MOVES, "running", "ready", "t")).toBe("ready"); // a cancel
  });
});

describe("Audio Enhancer passes and strength", () => {
  const done = (id: string) => until(async () => {
    const m = await read(app.request(`/${id}`, as("local")));
    if (m.status === "error") throw new Error(m.error);
    return m.status === "done" ? m : null;
  });

  it("a second pass is an admin's, with another engine", async () => {
    process.env.NVIDIA_API_KEY = "not-used";
    expect(await read(app.request("/availability", as("local")))).toMatchObject({ admin: true });
    expect(await read(app.request("/availability", as("jordan")))).toMatchObject({ admin: false });
    expect((await read(app.request("/?engine=nvidia&then=elevenlabs", as("jordan", "POST", tone(1))))).error).toMatch(/for admins/);
    expect((await read(app.request("/?engine=nvidia&then=nvidia", as("local", "POST", tone(1))))).error).toMatch(/another engine/);
    expect(await read(app.request("/?engine=nvidia&then=elevenlabs", as("local", "POST", tone(1))))).toMatchObject({ status: "needs_key", error: expect.stringMatching(/Add your ElevenLabs key/) });
    process.env.NVIDIA_API_KEY = "";
  });

  it("keeps the strength and downloads the blend at it", async () => {
    process.env.NVIDIA_API_KEY = "not-used";
    const s = await read(app.request("/?engine=nvidia&name=mix.wav", as("local", "POST", tone(2))));
    await done(s.id);
    process.env.NVIDIA_API_KEY = "";
    expect((await app.request(`/${s.id}/mix`, as("local", "PUT", JSON.stringify({ mix: 2 })))).status).toBe(400);
    expect((await read(app.request(`/${s.id}/mix`, as("local", "PUT", JSON.stringify({ mix: 0.62 }))))).mix).toBe(0.6);
    const r = await app.request(`/${s.id}/download`, as("local"));   // the kept strength
    expect([r.status, r.headers.get("content-disposition")]).toEqual([200, 'attachment; filename="mix-enhanced-60.m4a"']);
    expect(existsSync(path.join(process.env.DATA_DIR!, "enhance", s.id, "blend-60.m4a"))).toBe(true);
    const full = await app.request(`/${s.id}/download?mix=1`, as("local"));
    expect(full.headers.get("content-disposition")).toMatch(/mix-enhanced\.m4a/);
  });

  it("drops an older still-queued blend for the same clip when a new strength is picked offline", async () => {
    const { BLEND_TASK } = await import("./enhance");
    const { taskFor } = await import("./work/tasks");
    process.env.NVIDIA_API_KEY = "not-used";
    const a = await read(app.request("/?engine=nvidia&name=clip-a.wav", as("local", "POST", tone(1))));
    const b = await read(app.request("/?engine=nvidia&name=clip-b.wav", as("local", "POST", tone(1))));
    await done(a.id);
    await done(b.id);
    process.env.NVIDIA_API_KEY = "";

    const { writeServerWork } = await import("./work/server-work");
    const prevLocal = process.env.CT_LOCAL;
    const prevServer = process.env.CT_SERVER;
    delete process.env.CT_LOCAL;
    process.env.CT_SERVER = "server";
    writeServerWork({ on: false });
    try {
      // Queue blends while offline (server cannot decode and no worker is online)
      const r1 = await app.request(`/${a.id}/download?ready=1&mix=0.4`, as("local"));
      expect([r1.status, await r1.json()]).toEqual([202, expect.objectContaining({ ready: false })]);
      const r2 = await app.request(`/${b.id}/download?ready=1&mix=0.5`, as("local"));
      expect([r2.status, await r2.json()]).toEqual([202, expect.objectContaining({ ready: false })]);
      expect(taskFor(BLEND_TASK, `${a.id}:40:m4a`)?.state).toBe("queued");
      expect(taskFor(BLEND_TASK, `${b.id}:50:m4a`)?.state).toBe("queued");

      // Picking a newer strength for clip A supersedes its queued 40% blend without touching clip B
      expect((await app.request(`/${a.id}/download?ready=1&mix=0.7`, as("local"))).status).toBe(202);
      expect(taskFor(BLEND_TASK, `${a.id}:40:m4a`)).toBeUndefined();
      expect(taskFor(BLEND_TASK, `${a.id}:70:m4a`)?.state).toBe("queued");
      expect(taskFor(BLEND_TASK, `${b.id}:50:m4a`)?.state).toBe("queued");

      // Picking another strength supersedes 70% too, leaving only 85% queued
      expect((await app.request(`/${a.id}/download?ready=1&mix=0.85`, as("local"))).status).toBe(202);
      expect(taskFor(BLEND_TASK, `${a.id}:70:m4a`)).toBeUndefined();
      expect(taskFor(BLEND_TASK, `${a.id}:85:m4a`)?.state).toBe("queued");
    } finally {
      writeServerWork({ on: true });
      if (prevLocal === undefined) delete process.env.CT_LOCAL;
      else process.env.CT_LOCAL = prevLocal;
      if (prevServer === undefined) delete process.env.CT_SERVER;
      else process.env.CT_SERVER = prevServer;
    }
  });
});

describe("Audio Enhancer workspaces", () => {
  it("keeps each workspace's sessions to it; one from before workspaces is the first brand's; by id still opens", async () => {
    const data = process.env.DATA_DIR!;
    const projects = path.join(data, "workshop", "projects");
    mkdirSync(projects, { recursive: true });
    for (const [id, at] of [["ws-a", 1], ["ws-b", 2]] as const)
      writeFileSync(path.join(projects, `${id}.json`), JSON.stringify({ id, owner: "tinyws", name: id, createdAt: at, updatedAt: at }));
    const old = { id: "tinyws-old-1", name: "old.wav", owner: "tinyws", hasVideo: false, duration: 1, bytes: 1, status: "done", progress: 1, createdAt: 1, updatedAt: 1 };
    mkdirSync(path.join(data, "enhance", old.id), { recursive: true });
    writeFileSync(path.join(data, "enhance", old.id, "meta.json"), JSON.stringify(old));
    const inWs = (ws: string, method = "GET", body?: RequestInit["body"]): RequestInit => ({ method, headers: { "x-as": "tinyws", "x-ct-workspace": ws }, body });

    const made = await read(app.request("/?engine=elevenlabs&name=new.wav", inWs("ws-b", "POST", tone(1))));
    expect(made).toMatchObject({ name: "new.wav", projectId: "ws-b" });
    const names = async (ws: string) => (await read(app.request("/", inWs(ws)))).map((m: { name: string }) => m.name);
    expect(await names("ws-b")).toEqual(["new.wav"]);
    expect(await names("ws-a")).toEqual(["old.wav"]);
    expect((await app.request(`/${made.id}`, inWs("ws-a"))).status).toBe(200);

    // Home's running row follows the same filter
    const user = { username: "tinyws", role: "user", cloud: false, off: [] } as never;
    await enhanceHost.persist({ ...old, id: "tinyws-away-1", projectId: "ws-b", status: "queued", remote: { state: "waiting", at: 1 } } as never);
    const { workspaceScope } = await import("./lib/workshop/workspace");
    const running = (ws: string) => workspaceScope.run({ id: ws }, async () => enhancing("tinyws", await inCurrentWorkspace(user)).map((m) => m.id));
    expect(await running("ws-a")).toEqual([]);
    expect(await running("ws-b")).toEqual(["tinyws-away-1"]);
    await enhanceHost.persist({ ...old, id: "tinyws-away-1", status: "done" } as never); // leaves Home's running rows as they were
  });
});
