import { describe, expect, it } from "vitest";
import type { EditSummary } from "@contracts/editor";
import type { ReviewAsset } from "@/lib/review";
import type { ActivityRow } from "@contracts/activity";
import type { ExportJob } from "@/lib/exports";
import type { SessionSummary } from "@/lib/workshop-summary";
import { activityLines, runningByTile, todoRows, withStatus } from "./HomeActivity";

const edit = (id: string, state: EditSummary["last"]): EditSummary => ({
  id,
  name: `Tiny Acrobatics ${id}`,
  createdBy: "tinyacrobatics",
  createdAt: 0,
  updatedAt: 0,
  sources: [],
  last: state,
});
const asset = (id: string, status: ReviewAsset["approval"]["status"]): ReviewAsset =>
  ({ id, name: `Clip ${id}`, approval: { status }, versions: [], download: false, createdAt: 0 }) as ReviewAsset;

describe("todoRows", () => {
  it("lists videos waiting for review and edits whose last step failed or needs a key", () => {
    const rows = todoRows(
      [edit("e1", { kind: "draft", state: "failed" }), edit("e2", { kind: "script", state: "needs_key" }), edit("e3", { kind: "preview", state: "done" })],
      [asset("a1", "needs_review"), asset("a2", "approved")],
    );
    expect(rows.map((r) => r.key)).toEqual(["r:a1", "e:e1", "e:e2"]);
    expect(rows[0].to).toBe("/review/a1");
    expect(rows[1].text).toContain("last step failed");
    expect(rows[2].icon).toBe("key");
  });

  it("drops the review rows that were cleared, and brings back one whose clear failed", () => {
    const assets = [asset("a1", "needs_review"), asset("a2", "needs_review"), asset("a3", "approved")];
    const cleared = withStatus(assets, ["a1", "a2"], "none");
    expect(todoRows([], cleared)).toEqual([]);
    expect(cleared[2].approval.status).toBe("approved");
    expect(todoRows([], withStatus(cleared, ["a2"], "needs_review")).map((r) => r.asset)).toEqual(["a2"]);
  });

  it("leaves out a video whose newest ready version its owner has opened, until a newer one comes in", () => {
    const v = (n: number, status = "ready") => ({ n, status, removed: false }) as ReviewAsset["versions"][number];
    const a = { ...asset("a1", "needs_review"), versions: [v(1), v(2)], looked: 2 };
    expect(todoRows([], [a])).toEqual([]);
    expect(todoRows([], [{ ...a, versions: [v(1), v(2), v(3, "processing")] }])).toEqual([]);
    expect(todoRows([], [{ ...a, versions: [v(1), v(2), v(3)] }]).map((r) => r.asset)).toEqual(["a1"]);
    expect(todoRows([], [{ ...a, approval: { status: "rejected" }, looked: 0 }])).toEqual([]);
  });

  it("lists an edit that waits for the person's go (a held pass, a look sheet) as waiting, not failed", () => {
    const rows = todoRows([{ ...edit("e1", { kind: "cards", state: "queued" }), waits: "go" }], []);
    expect(rows.map((r) => [r.text.split(": ")[1], r.icon])).toEqual([["waits for your go", "review"]]);
  });

  it("is empty when nothing waits on the account", () => {
    expect(todoRows([edit("e1", null)], [asset("a1", "none")])).toEqual([]);
  });

  it("leaves out an edit whose last step the person stopped", () => {
    expect(todoRows([edit("e1", { kind: "draft", state: "failed", stopped: true })], [])).toEqual([]);
  });

  it("gives failed and needs_key edits a Retry action when editable, and forwards it to waiting lines", () => {
    const rows = todoRows(
      [
        edit("e1", { id: 7, kind: "critique", state: "failed" }),
        edit("e2", { id: 8, kind: "broll", state: "needs_key" }),
        { ...edit("e3", { id: 9, kind: "cards", state: "queued" }), waits: "go" },
      ],
      [],
    );
    expect(rows.map((r) => r.choices)).toEqual([
      [{ label: "Retry", post: "/api/editor/e1/jobs/7/retry" }],
      [{ label: "Retry", post: "/api/editor/e2/jobs/8/retry" }],
      undefined,
    ]);
    expect(activityLines([], [], rows).waiting[0]!.choices).toEqual([{ label: "Retry", post: "/api/editor/e1/jobs/7/retry" }]);
    expect(todoRows([edit("e1", { id: 7, kind: "critique", state: "failed" })], [], false)[0]!.choices).toBeUndefined();
  });
});

const row = (id: string, href: string, more: Partial<ActivityRow> = {}): ActivityRow => ({ id, title: "Media Library", detail: `Row ${id}`, state: "working", href, ...more });
const session = (id: string, working: boolean, ready: boolean) => ({ id, title: `Tiny ${id}`, working, ready }) as SessionSummary;
const limit = "Your Claude plan's weekly limit is reached; it resets 5pm. They continue then.";

describe("activityLines", () => {
  it("a row of another workspace names it and its buttons work there (every workspace's list)", () => {
    const stop = { label: "Stop", post: "/api/editor/e1/stop" };
    const { running, waiting } = activityLines(
      [{ ...row("editor:e1", "/editor/e1", { state: "working", choices: [stop] }), workspace: "game" }],
      [],
      todoRows([], [{ ...asset("a1", "needs_review"), workspace: "ba" }]),
    );
    expect(running[0]).toMatchObject({ workspace: "game", choices: [{ ...stop, workspace: "game" }] });
    expect(waiting[0]).toMatchObject({ workspace: "ba", asset: "a1" });
  });

  it("a waiting row keeps its buttons (a key out of credit: Top up, …)", () => {
    const choices = [{ label: "Top up", url: "https://aistudio.google.com/billing" }, { label: "Continue without", post: "/api/activity/credit/GEMINI_API_KEY/without" }];
    const { waiting } = activityLines([row("credit:GEMINI_API_KEY", "/settings/keys", { state: "ready", choices })], [], []);
    expect(waiting[0]!.choices).toEqual(choices);
  });

  it("puts working rows and replies being written under Running, and what needs you under Waiting on you", () => {
    const { running, waiting } = activityLines(
      [row("l", "/library"), row("k", "/library", { state: "ready" }), row("mac", "/editor", { actions: [{ id: "s", title: "Stop", run: "stop", label: "x" }] })],
      [session("s1", true, false), session("s2", false, true), session("s3", false, false)],
      [{ key: "r:a1", to: "/review/a1", text: "Clip a1: needs review", icon: "review" }],
    );
    expect(running.map((l) => l.key)).toEqual(["l", "s:s1"]);
    expect(waiting.map((l) => l.key)).toEqual(["r:a1", "s:s2", "k"]);
    expect(running[1].to).toBe("/workshop/sessions/s1");
  });

  it("says library work held for a computer with its own mark: stuck and waits running, a computer need waiting on you", () => {
    const stuck = row("library:l:stuck:files", "/settings/devices", { mark: "stuck", reason: "Mac Studio hasn't started on these" });
    const waits = row("library:l:waits:look", "/settings/devices", { mark: "waits", reason: "Linux box is offline", devices: ["linux", "mac"] });
    const needs = row("library:l:computer:files", "/settings/devices", { state: "ready", mark: "computer", reason: "Mac Studio is Off in Load balancing" });
    const { running, waiting } = activityLines([stuck, waits, needs], [], []);
    expect(running.map((l) => [l.key, l.icon, l.mark])).toEqual([["library:l:stuck:files", "stuck", "stuck"], ["library:l:waits:look", "waits", "waits"]]);
    expect(waiting.map((l) => [l.key, l.icon])).toEqual([["library:l:computer:files", "computer"]]);
    // a computer wait leaves the tile as it was: no "waiting" chip
    expect(runningByTile([row("s", "/library", { mark: "stuck", reason: "x" }), row("w", "/library", { mark: "waits", reason: "y" })], 0)).toEqual({});
    expect(runningByTile([row("p", "/library", { progress: 0.4 }), row("w", "/library", { mark: "waits", reason: "y" })], 0)["/library"]?.text).toBe("40%");
  });

  it("in the Mac app, an offline wait naming this Mac with its switch off is the person's to switch on", () => {
    const waits = row("library:l:waits:look", "/settings/devices", { mark: "waits", reason: "Linux box is offline", devices: ["linux", "mac"] });
    const off = activityLines([waits], [], [], { aiOn: false, device: "mac", computer: "Mac Studio" });
    expect(off.running).toEqual([]);
    expect(off.waiting.map((l) => [l.icon, l.reason, l.to])).toEqual([["computer", "Take work from this server is off on Mac Studio", "/settings/devices#use-this-mac"]]);
    for (const bridge of [{ aiOn: true, device: "mac" }, { aiOn: false, device: "other" }, null]) {
      const { running, waiting } = activityLines([waits], [], [], bridge);
      expect([running.map((l) => l.reason), waiting]).toEqual([["Linux box is offline"], []]);
    }
  });

  it("lists an in-window screen recording export under Running with progress, workspace, link, and Stop", () => {
    const job = { href: "/record/rec-1", title: "Screen recording", step: "Exporting", pct: 37, workspace: "ws-t3" };
    const { running, waiting } = activityLines([], [], [], undefined, job);
    expect(waiting).toEqual([]);
    expect(running).toHaveLength(1);
    expect(running[0]).toMatchObject({
      key: "screen-export:/record/rec-1",
      to: "/record/rec-1",
      title: "Screen recording",
      detail: "Exporting 37%",
      icon: "running",
      progress: 0.37,
      workspace: "ws-t3",
    });
    expect(running[0]!.choices?.map((c) => c.label)).toEqual(["Stop"]);
    expect(typeof running[0]!.choices?.[0]!.run).toBe("function");
  });

  it("places active exports under Running without duplicating server rows, failed exports under Waiting on you, and finished exports under Exports", () => {
    const job = (id: string, status: ExportJob["status"], more: Partial<ExportJob> = {}): ExportJob => ({
      id,
      kind: "burn",
      format: "h264",
      ext: "mp4",
      filename: `${id}.mp4`,
      status,
      progress: status === "running" ? 0.62 : status === "done" ? 1 : 0,
      createdAt: 0,
      ...more,
    });
    const { running, waiting, exports } = activityLines(
      // server already reported the running export: exportJobs replaces it without duplication
      [row("export:run-1", "/captions", { title: "run-1.mp4", detail: "Exporting · 60%" }), row("l", "/library")],
      [],
      [],
      undefined,
      null,
      [
        job("run-1", "running", { projectId: "p1" }),
        job("err-1", "error", { projectId: "p2" }),
        job("done-1", "done", { bytes: 14_200_000, projectId: "p3" }),
        job("done-zip", "done", { ext: "zip", format: "png" }),
      ],
      { library: true, saved: { "done-1": "saved" }, onSaveLibrary: () => {} },
    );
    expect(running.map((l) => l.key)).toEqual(["export:run-1", "l"]);
    expect(running[0]).toMatchObject({
      to: "/captions?project=p1",
      title: "run-1.mp4",
      detail: "MP4 · H.264 · exporting 62%",
      progress: 0.62,
      choices: [{ label: "Stop", post: "/api/exports/run-1/stop" }],
    });
    expect(waiting).toHaveLength(1);
    expect(waiting[0]).toMatchObject({
      key: "export:err-1",
      to: "/captions?project=p2",
      title: "err-1.mp4",
      detail: "MP4 · H.264",
      icon: "failed",
      reason: "Could not export video",
    });
    expect(waiting[0]!.dismiss?.label).toBe("Dismiss");
    expect(exports.map((l) => l.key)).toEqual(["export:done-1", "export:done-zip"]);
    expect(exports[0]).toMatchObject({
      to: "/captions?project=p3",
      detail: "MP4 · H.264 · 14 MB",
      icon: "done",
    });
    expect(exports[0]!.choices?.map((c) => [c.label, !!c.disabled])).toEqual([
      ["Download", false],
      ["In the Media Library", true],
    ]);
    // zip exports skip Send to Media Library
    expect(exports[1]!.choices?.map((c) => c.label)).toEqual(["Download"]);
    expect(exports[0]!.dismiss?.label).toBe("Hide");
  });
});

describe("runningByTile", () => {
  it("says how far the library is, how many edits and exports run, and how many replies are being written", () => {
    const chips = runningByTile(
      [row("a", "/library", { progress: 0.45 }), row("e1", "/editor/e1"), row("e2", "/editor/e2"), row("x", "/captions?project=p")],
      2,
    );
    expect(chips["/library"]).toMatchObject({ text: "45%", moving: true });
    // a folder still being taken in and its clips being prepared: the stage furthest behind
    expect(runningByTile([row("a", "/library", { progress: 0.92 }), row("p", "/library", { progress: 0.39 })], 0)["/library"]?.text).toBe("39%");
    expect(chips["/editor"]).toMatchObject({ text: "2 editing", moving: true });
    expect(chips["/captions?view=projects"]?.text).toBe("1 exporting");
    expect(chips["/workshop"]?.text).toBe("2 writing");
  });

  it("never counts the menu bar's own rows (a worker with a Start button)", () => {
    const start = { actions: [{ id: "start", title: "Start", run: "start" as const, label: "com.example.worker" }] };
    expect(runningByTile([row("e1", "/editor/e1"), row("w", "/editor", start)], 0)["/editor"]?.text).toBe("1 editing");
  });

  it("counts each tool's running things with its own word, and two kinds of work at one tool as working", () => {
    const chips = runningByTile(
      [
        row("p1", "/instagram/p1", { title: "@tiny" }), row("a1", "/instagram/accounts/a1"), row("i", "/instagram"),
        row("n1", "/clips/n1"), row("s1", "/enhance/s1"), row("r1", "/review/r1"), row("g1", "/documents"),
        row("c1", "/captions?view=projects"),
      ],
      0,
    );
    expect(Object.fromEntries(Object.entries(chips).map(([tile, c]) => [tile, c.text]))).toEqual({
      "/instagram": "3 reading",
      "/clips": "1 processing",
      "/enhance": "1 enhancing",
      "/review": "1 preparing",
      "/documents": "1 writing",
      "/captions?view=projects": "1 captioning",
    });
    // the hover names the things
    expect(chips["/instagram"]?.title.split("\n")[0]).toBe("@tiny");
    // captions being made and an export at once: one count, one word
    const both = runningByTile([row("c1", "/captions?view=projects"), row("x", "/captions?project=p")], 0);
    expect(both["/captions?view=projects"]).toMatchObject({ text: "2 working", moving: true });
    // a Workshop source being read while a reply is written: one count, one word
    expect(runningByTile([row("k1", "/workshop")], 1)["/workshop"]).toMatchObject({ text: "2 working", moving: true });
    expect(runningByTile([row("k1", "/workshop")], 0)["/workshop"]?.text).toBe("1 reading");
    // a row that is not working (it failed, it ended) gives no chip
    expect(runningByTile([row("n1", "/clips/n1", { state: "ready" })], 0)).toEqual({});
  });

  it("says when work held by a plan's limit carries on, without a spinner, and nothing for a tool with no work", () => {
    const chips = runningByTile([row("l", "/library", { reason: limit })], 0);
    expect(chips).toEqual({ "/library": { text: "until 5pm", title: limit, moving: false } });
    expect(runningByTile([row("r", "/library", { state: "ready" })], 0)).toEqual({});
  });

  it("lights up the Screen Recorder tile only in the workspace where the local recording exports", () => {
    const job = { href: "/record/rec-1", title: "Demo take", step: "Exporting", pct: 20, workspace: "ws-t3" };
    expect(runningByTile([], 0, job)["/record"]).toEqual({ text: "1 exporting", title: "Demo take", moving: true });
    expect(runningByTile([], 0, job, "ws-t3")["/record"]).toEqual({ text: "1 exporting", title: "Demo take", moving: true });
    expect(runningByTile([], 0, job, "ws-vlogs")).toEqual({});
    expect(runningByTile([], 0, job, null)).toEqual({});
  });
});
