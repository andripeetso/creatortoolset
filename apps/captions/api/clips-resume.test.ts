import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "clips-resume-"));
delete process.env.APP_SECRET; // one local account: the notes run as it

/** A note on disk as a restart left it: still marked processing, no job running. */
const stopped = (resumes?: number, opts?: { withTranscript?: boolean; status?: string; step?: string }) => {
  const id = randomUUID();
  const dir = path.join(process.env.DATA_DIR!, "clips", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "recording"), "not a video");
  if (opts?.withTranscript) {
    writeFileSync(path.join(dir, "thumb.jpg"), "fake-jpg");
    writeFileSync(
      path.join(dir, "transcript.json"),
      JSON.stringify({ words: [{ text: "Welcome", start: 0, end: 0.5 }, { text: "back", start: 0.6, end: 1.0 }] }),
    );
  }
  writeFileSync(
    path.join(dir, "meta.json"),
    JSON.stringify({
      id,
      name: "Walkthrough",
      owner: "local",
      duration: opts?.withTranscript ? 12 : 0,
      bytes: 11,
      mime: "video/mp4",
      status: opts?.status ?? "processing",
      step: opts?.step ?? "transcribe",
      progress: 0.4,
      createdAt: 1,
      updatedAt: 1,
      resumes,
    }),
  );
  return id;
};
// there before the server starts, as a restart leaves them
const [once, often, withWords] = [stopped(), stopped(3), stopped(undefined, { withTranscript: true, step: "title" })];

const app = (await import("./boot")).default;
const { taskFor } = await import("./work/tasks");
const get = async (id: string) => (await (await app.request(`/api/clips/${id}`)).json()) as { status: string; step?: string; error?: string; resumes?: number; hasTranscript?: boolean };

describe("a Video Note a server restart stopped", () => {
  it("starts processing again instead of failing", async () => {
    const note = await get(once);
    expect(note.status).toBe("processing");
    expect(note.resumes).toBe(1);
    expect(note.error).toBeUndefined();
  });

  it("reuses already-completed transcription words on restart without starting over from the thumbnail", async () => {
    // finishes cleanly using the saved transcript.json without queueing a new notes task
    await new Promise((r) => setTimeout(r, 80));
    const note = await get(withWords);
    expect(note.status).toBe("ready");
    expect(note.hasTranscript).toBe(true);
    expect(taskFor("notes", withWords)).toBeUndefined();
    const saved = JSON.parse(readFileSync(path.join(process.env.DATA_DIR!, "clips", withWords, "transcript.json"), "utf-8")) as { words: Array<{ text: string }> };
    expect(saved.words.map((w) => w.text)).toEqual(["Welcome", "back"]);
  });

  it("reuses saved transcript on retry by default and restarts from thumbnail when force is true", async () => {
    const failed = stopped(undefined, { withTranscript: true, status: "error", step: "title" });
    const retried = (await (await app.request(`/api/clips/${failed}/retry`, { method: "POST" })).json()) as { status: string; step?: string };
    expect(["processing", "ready"]).toContain(retried.status);
    if (retried.status === "processing") expect(retried.step).toBe("title");
    await new Promise((r) => setTimeout(r, 80));
    expect((await get(failed)).status).toBe("ready");
    expect(taskFor("notes", failed)).toBeUndefined();

    const forcedId = stopped(undefined, { withTranscript: true, status: "error", step: "title" });
    const forced = (await (
      await app.request(`/api/clips/${forcedId}/retry`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ force: true }),
      })
    ).json()) as { status: string; step?: string };
    expect(forced.status).toBe("processing");
    expect(forced.step).toBe("thumbnail");
  });

  it("fails after being started again too often, so a file that takes the server down doesn't loop", async () => {
    const note = await get(often);
    expect(note.status).toBe("error");
    expect(note.error).toMatch(/server restarted/);
  });

  it("is picked up at start, never by a read: reading a note changes nothing", async () => {
    const id = stopped(); // put there after the start: no restart stopped it, so nothing picks it up
    const file = path.join(process.env.DATA_DIR!, "clips", id, "meta.json");
    const before = readFileSync(file, "utf-8");
    expect(await get(id)).toMatchObject({ status: "processing" });
    expect((await get(id)).resumes).toBeUndefined();
    expect(readFileSync(file, "utf-8")).toBe(before);
  });
});
