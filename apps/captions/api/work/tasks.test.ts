import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { WORK_V, type TaskPackage } from "../../contracts/work";

/**
 * Computer tasks: with the server's video work off a task waits with its line until a computer of the asker claims it;
 * the computer's run sends its file and the kind's apply files it on the server; This Mac runs it at once.
 */

const root = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "work-tasks-"));
mkdirSync(path.join(root, "data"));
process.env.DATA_DIR = path.join(root, "data");
process.env.APP_SECRET = "work-tasks-test-secret";
vi.mock("../plugins.gen", () => ({ serverPlugins: [] }));

const app = (await import("../boot")).default;
const { pairDevice } = await import("../lib/devices");
const { CLAIM_POLL } = await import("./routes");
const { client } = await import("./computer");
const { workWaits } = await import("./place");
const { writeServerWork } = await import("./server-work");
const { localInput, runTaskJob, startTask, taskFor, taskKind, taskTick } = await import("./tasks");
CLAIM_POLL.holdMs = 0;
afterAll(() => rmSync(root, { recursive: true, force: true }));

const source = path.join(root, "in.txt");
writeFileSync(source, "tiny acrobatics");
const applied: { ref: string; text: string; where: string }[] = [];
const failed: string[] = [];
taskKind<{ word: string }, { where: string }>("test-upper", {
  serve: (_t, name) => (name === "source" ? source : undefined),
  async run(input, ctx) {
    const text = readFileSync(await ctx.file("source"), "utf8");
    await writeFile(path.join(ctx.dir, "out.txt"), `${input.word} ${text.toUpperCase()}`);
    ctx.beat("Making it loud");
    return { result: { where: ctx.where }, files: ["out.txt"] };
  },
  apply: (t, r, files) => void applied.push({ ref: t.ref, text: readFileSync(files["out.txt"]!, "utf8"), where: r.where }),
  failed: (t, e) => void failed.push(`${t.ref}: ${e}`),
});

const pc = pairDevice("tiny", "Tiny Mac");
const o = { server: "http://server.test", token: pc.token, beatMs: 20, fetch: (u: string, i?: RequestInit) => Promise.resolve(app.request(u, i)) };
const c = client(o);
const claim = async (tasks: string[]) => (await c.post<{ task?: TaskPackage }>("work/claim", { v: WORK_V, steps: [], tasks })).task;

describe("computer tasks", () => {
  it("waits with the line while no computer is online and the server's video work is off", async () => {
    writeServerWork({ on: false });
    const got = await startTask("test-upper", "a", "tiny", null, { word: "hi" });
    expect(got).toMatchObject({ state: "queued", line: expect.stringMatching(/^Waits for one of your computers/) });
    await taskTick();
    expect(applied).toEqual([]);
    expect(taskFor("test-upper", "a")?.state).toBe("queued");
  });

  it("a computer that runs the kind claims it, runs it and the server files its result", async () => {
    // an older worker names no kinds: never handed one
    expect(await claim([])).toBeUndefined();
    const t = await claim(["test-upper"]);
    expect(t).toMatchObject({ task: { kind: "test-upper", actor: "tiny" }, input: { word: "hi" } });
    expect(await runTaskJob(t!, c, o)).toBe("done");
    expect(applied).toEqual([{ ref: "a", text: "hi TINY ACROBATICS", where: "computer" }]);
    expect(taskFor("test-upper", "a")?.state).toBe("done");
  });

  it("a computer that names the kind is woken for a queued one", async () => {
    await startTask("test-upper", "b", "tiny", null, { word: "yo" });
    const { deviceOf } = await import("../lib/devices");
    expect(await workWaits(deviceOf(pc.device.id)!)).toBe(true);
    const t = await claim(["test-upper"]);
    // a claim answered for someone else's computer, or after the task was taken back, is refused
    const other = pairDevice("someone", "Other Mac");
    const res = await app.request(`/api/devices/relay/work/task/${t!.task.id}/done`, {
      method: "POST",
      headers: { authorization: `Bearer ${other.token}`, "x-ct-claim": t!.task.claim, "content-type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(410);
    expect(await runTaskJob(t!, c, o)).toBe("done");
  });

  it("with the server's video work on and no computer online the server runs it itself", async () => {
    writeServerWork({ on: true });
    const { setDeviceWork } = await import("../lib/devices");
    setDeviceWork(pc.device.id, { v: WORK_V, steps: [] }); // the computer no longer runs tasks
    const got = await startTask<{ word: string }, { where: string }>("test-upper", "c", "tiny", null, { word: "ok" });
    expect(got).toEqual({ state: "done", result: { where: "server" } });
    expect(applied.at(-1)).toEqual({ ref: "c", text: "ok TINY ACROBATICS", where: "server" });
    writeServerWork({ on: false });
  });

  it("This Mac runs it at once: the server is the person's own computer", async () => {
    process.env.CT_LOCAL = "1";
    try {
      expect((await startTask("test-upper", "d", "tiny", null, { word: "mac" })).state).toBe("done");
      // onComputer tasks write into a named computer's folder, so they still queue for a real device even on This Mac
      taskKind<null, null>("test-on-computer", { onComputer: true, run: async () => ({ result: null }), apply: () => {} });
      expect((await startTask("test-on-computer", "local-save", "tiny", null, null)).state).toBe("queued");
    } finally {
      delete process.env.CT_LOCAL;
    }
    expect(failed).toEqual([]);
  });

  it("a picture and the studio's frame wait for a computer: never made here with the server's video work off", async () => {
    writeServerWork({ on: false });
    const { pictureMade } = await import("../lib/clip-frame");
    const { frameJpeg } = await import("../review");
    const { existsSync } = await import("node:fs");
    const to = path.join(root, "small.jpg");
    const said = await pictureMade("nobody", { files: { src: source }, out: [], ext: "jpg", to, fit: { side: 64, bytes: 4096 } }, 50);
    expect(said).toMatch(/^Waits for one of your computers/);
    expect(existsSync(to)).toBe(false);
    await expect(frameJpeg(source, 0, 64)).rejects.toThrow(/^Waits for one of your computers/);
  });
});

describe("a long run of tasks a computer can't take", () => {
  it("never hides the one behind it: sixty files held for another computer, then a task of this one's", async () => {
    taskKind<{ mine: boolean }, null>("test-picky", { onComputer: true, can: (_d, t) => t.input.mine, run: async () => ({ result: null }), apply: () => {} });
    for (let i = 0; i < 60; i++) await startTask("test-picky", `away-${i}`, "tiny", null, { mine: false });
    await startTask("test-picky", "here", "tiny", null, { mine: true });
    expect(await claim(["test-picky"])).toMatchObject({ task: { kind: "test-picky" }, input: { mine: true } });
    expect(taskFor("test-picky", "away-0")?.state).toBe("queued"); // the others wait on, untouched
  });

  it("fences stale claims: an older worker's upload, done, and fail are rejected with 410 after lease re-claim", async () => {
    writeServerWork({ on: false });
    await startTask("test-upper", "fence", "tiny", null, { word: "v2" });
    const first = await claim(["test-upper"]);
    expect(first).toBeDefined();
    // Simulate lease expiry so a second claim acquires the task with a fresh claim_id
    const { libraryDb } = await import("../library/db");
    libraryDb().prepare("UPDATE computer_tasks SET lease_until = 1 WHERE id = ?").run(first!.task.id);
    await taskTick();
    libraryDb().prepare("UPDATE computer_tasks SET run_after = 0 WHERE id = ?").run(first!.task.id);
    const second = await claim(["test-upper"]);
    expect(second).toBeDefined();
    expect(second!.task.id).toBe(first!.task.id);
    expect(second!.task.claim).not.toBe(first!.task.claim);

    const staleHeaders = { authorization: `Bearer ${pc.token}`, "x-ct-claim": first!.task.claim };
    const putStale = await app.request(`/api/devices/relay/work/task/${first!.task.id}/file?name=out.txt`, {
      method: "PUT",
      headers: staleHeaders,
      body: "STALE",
    });
    expect(putStale.status).toBe(410);
    const failStale = await app.request(`/api/devices/relay/work/task/${first!.task.id}/fail`, {
      method: "POST",
      headers: { ...staleHeaders, "content-type": "application/json" },
      body: JSON.stringify({ error: "stale crash", wait: true }),
    });
    expect(failStale.status).toBe(410);
    const doneStale = await app.request(`/api/devices/relay/work/task/${first!.task.id}/done`, {
      method: "POST",
      headers: { ...staleHeaders, "content-type": "application/json" },
      body: JSON.stringify({ result: { where: "stale" } }),
    });
    expect(doneStale.status).toBe(410);
    // The current holder still completes cleanly
    expect(await runTaskJob(second!, c, o)).toBe("done");
    expect(applied.at(-1)).toEqual({ ref: "fence", text: "v2 TINY ACROBATICS", where: "computer" });
  });
});


describe("an input's file on this computer", () => {
  it("is used where the task names it, and with its size given only while the file there is still that size", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "ct-local-input-"));
    const file = path.join(dir, "Tiny_A_D2.preview.mp4");
    writeFileSync(file, "tiny cut v1");
    expect(localInput({ paths: { src: file } }, "src")).toBe(file);
    expect(localInput({ paths: { src: file }, sizes: { src: 11 } }, "src")).toBe(file);
    // a voice change rendered the cut again at the same path: the older version's frame comes from the server's copy
    expect(localInput({ paths: { src: file }, sizes: { src: 9 } }, "src")).toBeUndefined();
    expect(localInput({ paths: { src: path.join(dir, "gone.mp4") } }, "src")).toBeUndefined();
    expect(localInput({}, "src")).toBeUndefined();
    rmSync(dir, { recursive: true, force: true });
  });

  it("cold-start paired Mac polling /relay/wait with work: 1 is woken for queued tasks before its first work/claim", async () => {
    writeServerWork({ on: false });
    const { deviceOf, setDeviceWork } = await import("../lib/devices");
    const { notePoll } = await import("./poll-state");
    const cold = pairDevice("cold-user", "Cold Mac");
    setDeviceWork(cold.device.id, { v: WORK_V, steps: [] });
    await startTask("test-upper", "cold-1", "cold-user", null, { word: "wake" });
    // Before polling /relay/wait with work: 1, empty-steps device is not woken
    expect(await workWaits(deviceOf(cold.device.id)!)).toBe(false);
    // Once it polls /relay/wait with work: 1, cold-start Mac is recognized and woken
    notePoll(cold.device.id);
    expect(await workWaits(deviceOf(cold.device.id)!)).toBe(true);
  });

  it("uploads output files in chunks under the per-request limit and rejects mismatched offsets", async () => {
    writeServerWork({ on: false });
    await startTask("test-upper", "chunked", "tiny", null, { word: "chunk" });
    const t = await claim(["test-upper"]);
    expect(t).toBeDefined();

    // Empty offset must be rejected with 400 (never coerced to 0)
    const emptyOff = await app.request(`/api/devices/relay/work/task/${t!.task.id}/file?name=out.txt&offset=`, {
      method: "PUT",
      headers: { authorization: `Bearer ${pc.token}`, "x-ct-claim": t!.task.claim },
      body: "oops",
    });
    expect(emptyOff.status).toBe(400);

    // Bad offset before any bytes exist must be rejected with 409
    const bad = await app.request(`/api/devices/relay/work/task/${t!.task.id}/file?name=out.txt&offset=5`, {
      method: "PUT",
      headers: { authorization: `Bearer ${pc.token}`, "x-ct-claim": t!.task.claim },
      body: "oops",
    });
    expect(bad.status).toBe(409);

    // Upload in 4-byte parts and verify the server reassembles the exact output
    expect(await runTaskJob(t!, c, { ...o, partBytes: 4 })).toBe("done");
    expect(applied.at(-1)).toEqual({ ref: "chunked", text: "chunk TINY ACROBATICS", where: "computer" });
  });
});
