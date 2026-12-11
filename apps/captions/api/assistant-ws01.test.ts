import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { AssistantView } from "../contracts/assistant";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "assistant-ws01-"));
process.env.APP_SECRET = "assistant-ws01-secret";
process.env.PUBLIC_ORIGIN = "http://localhost";

const confirmedCalls: string[] = [];
const { MODULES } = await import("./mcp-tools/index");
MODULES.push({
  defs: [{ name: "ws01_confirm_step", description: "Needs confirmation.", inputSchema: { type: "object", properties: { label: { type: "string" } } } }],
  handlers: {
    ws01_confirm_step: async (args, ctx) => {
      const label = String(args.label ?? "item");
      await ctx.sure(`Run step ${label}?`);
      confirmedCalls.push(label);
      return { ok: true, label };
    },
  },
});

const { createUser } = await import("./users");
const app = (await import("./boot")).default;
const { JOB_TOKEN_MS } = await import("./auth");
const {
  ASSISTANT_TIMEOUT_MS,
  checkWork,
  DOCK_CONTEXT_MAX,
  MAC_NOTE,
  NO_TOOLS_NOTE,
  NO_TOOLS_SYSTEM,
  noteStep,
  noteWork,
  promptFor,
  sweepWork,
  SYSTEM,
  workEnded,
  workspaceNote,
} = await import("./assistant");
const { pairDevice } = await import("./lib/devices");
const { saveSettings } = await import("./lib/providers");
const { DEFAULT_SETTINGS } = await import("../contracts/providers");

createUser("alex", "password1", { role: "admin" });
const mac = pairDevice("alex", "Alex's Mac");
await saveSettings(
  {
    ...structuredClone(DEFAULT_SETTINGS),
    instances: [
      { id: "claude", driver: "claude", name: "Claude", enabled: true, device: mac.device.id },
      { id: "codex", driver: "codex", name: "Codex", enabled: true, device: mac.device.id },
      { id: "opencode", driver: "opencode", name: "OpenCode", enabled: true, device: mac.device.id },
      { id: "musecode", driver: "musecode", name: "Muse Code", enabled: true, device: mac.device.id },
    ],
    default: { instance: "claude", model: "claude-opus-5-5", effort: "xhigh" },
  },
  "alex",
);

const json = (body: unknown, extra: Record<string, string> = {}) => ({ headers: { "content-type": "application/json", ...extra }, body: JSON.stringify(body) });
const cookie = (await app.request("/api/auth/login", { method: "POST", ...json({ username: "alex", password: "password1" }) })).headers.get("set-cookie")!.split(";")[0]!;
const viewOf = async () => (await (await app.request("/api/assistant", { headers: { cookie } })).json()) as AssistantView;
const newChat = async () => expect((await app.request("/api/assistant", { method: "DELETE", headers: { cookie } })).status).toBe(200);

type RelayJob = {
  id: string;
  driver?: string;
  instance?: string;
  system: string;
  user: string;
  files?: Record<string, string>;
  asks?: boolean;
  permissionMode?: string;
  mcp?: { url: string; token: string };
};

const claim = async (): Promise<RelayJob> => {
  const res = await app.request("/api/devices/relay/wait", { method: "POST", ...json({}, { authorization: `Bearer ${mac.token}` }) });
  return (await res.json()) as RelayJob;
};

const finish = async (id: string, text = "Done.") => {
  await app.request(`/api/devices/relay/${id}/done`, { method: "POST", ...json({ text }, { authorization: `Bearer ${mac.token}` }) });
  await vi.waitFor(async () => expect((await viewOf()).messages.at(-1)?.status).toBe("done"));
};

const callTool = async (token: string, name: string, args: Record<string, unknown> = {}) => {
  const res = await app.request("/api/mcp", { method: "POST", ...json({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, { authorization: `Bearer ${token}` }) });
  return (await res.json()) as { result: { content: Array<{ text: string }>; isError?: boolean } };
};

// tiny 1x1 PNG
const TINY_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

describe("WS-01: prompt hygiene, compact non-tool system, and 16k workspace cap", () => {
  it("removes Reels dogma and contradictory rules from SYSTEM and MAC_NOTE", () => {
    expect(SYSTEM).not.toContain("face on camera in the first 1.5 s");
    expect(SYSTEM).not.toContain("Start with my usual setup");
    expect(SYSTEM).not.toContain("At most two fix rounds");
    expect(SYSTEM).toContain("media_inspect");
    expect(SYSTEM).toContain("Never assume vertical talking-head Reels");
    expect(MAC_NOTE).not.toContain("Never use Bash");
    expect(MAC_NOTE).toContain("folder_list");
    expect(MAC_NOTE).toContain("render_check");
    expect(MAC_NOTE).not.toContain("JS syntax/dry-run verification");
  });

  it("sends compact NO_TOOLS_SYSTEM + NO_TOOLS_NOTE (not the full MCP manual) to non-tool drivers and full tools to OpenCode", async () => {
    await newChat();
    const res = await app.request("/api/assistant/turn", {
      method: "POST",
      ...json({ text: "Quick question", ai: { instance: "musecode", model: "muse-1", effort: "high" } }, { cookie }),
    });
    expect(res.status).toBe(202);
    const job = await claim();
    expect(job.mcp).toBeUndefined();
    expect(job.system).toContain(NO_TOOLS_SYSTEM);
    expect(job.system).toContain(NO_TOOLS_NOTE.trim());
    expect(job.system).not.toContain("editor_rebuild");
    expect(job.system.length).toBeLessThan(SYSTEM.length / 2);
    await finish(job.id, "Answered.");

    await newChat();
    const oc = await app.request("/api/assistant/turn", {
      method: "POST",
      ...json({ text: "Edit with OpenCode", ai: { instance: "opencode", model: "qwen3-coder", effort: "high" } }, { cookie }),
    });
    expect(oc.status).toBe(202);
    const ocJob = await claim();
    expect(ocJob.mcp).toBeDefined();
    expect(ocJob.asks).toBe(true);
    await finish(ocJob.id, "Done.");
  });

  it("caps inline workspaceContext at DOCK_CONTEXT_MAX (16,000 chars) and points to workspace_files", async () => {
    expect(DOCK_CONTEXT_MAX).toBe(16_000);
    const big = "Brand guide line. ".repeat(2000); // > 35,000 chars
    const proj = (await (await app.request("/api/workshop/projects", {
      method: "POST",
      ...json({ name: "BigBrand", notes: big }, { cookie }),
    })).json()) as { id: string };
    const note = await workspaceNote("alex", proj.id);
    expect(note).toContain("workspace_files");
    expect(note.length).toBeLessThan(20_000);
  });

  it("places live hour:minute clock at the dynamic tail of promptFor rather than in SYSTEM", () => {
    expect(SYSTEM).not.toMatch(/\b\d{2}:\d{2}\b/);
    const prompt = promptFor(
      "alex",
      [{ id: "u1", role: "user", text: "Hello", at: 1 }],
      { text: "Hello", images: [], pasted: [], fileIds: [], files: [], paths: [], local: [], clipIds: [], clips: [], refInputs: [], refs: [], dir: "", context: { path: "/editor", title: "Editor", timezone: "America/New_York" } },
      true,
      { ledger: { recentTools: [{ tool: "editor_get", summary: "edit_42 ready", at: 1 }] }, hasReadTool: true },
    );
    const workingIdx = prompt.indexOf("[Working state]");
    const pageIdx = prompt.indexOf("The user is on /editor");
    const tzIdx = prompt.indexOf("The user's time zone is America/New_York");
    const tailIdx = prompt.indexOf("Answer the user's last message.");
    expect(workingIdx).toBeGreaterThan(-1);
    expect(pageIdx).toBeGreaterThan(workingIdx);
    expect(tzIdx).toBeGreaterThan(pageIdx);
    expect(tailIdx).toBeGreaterThan(tzIdx);
  });
});

describe("WS-01: persistent ledger, internal MAC_NOTE, multimodal parity, and token lifetime", () => {
  it("aligns JOB_TOKEN_MS to 65 minutes (exceeding ASSISTANT_TIMEOUT_MS)", () => {
    expect(JOB_TOKEN_MS).toBe(65 * 60_000);
    expect(JOB_TOKEN_MS).toBeGreaterThan(ASSISTANT_TIMEOUT_MS);
  });

  it("persists tool trace, fixRounds, and active checklists into [Working state] and keeps MAC_NOTE on internal auto-resumes", async () => {
    await newChat();
    expect((await app.request("/api/assistant/turn", { method: "POST", ...json({ text: "Patch edit e77" }, { cookie }) })).status).toBe(202);
    const job1 = await claim();
    const replyId = (await viewOf()).messages.at(-1)!.id;
    noteStep("alex", replyId, "editor_view: inspected edit e77");
    noteWork("alex", replyId, { id: "edit:e77:patch:1", kind: "edit", title: "Patch e77", href: "/editor/e77", status: "running" }, false, "Verify patched render with editor_look.");
    await finish(job1.id, "- [x] Trim intro\n- [ ] Verify audio sync on e77");

    // Trigger auto-resume via workEnded
    expect(workEnded("alex", "edit:e77:patch:1", { status: "done", detail: "Rendered" })).toBe(true);
    const resumed = await claim();
    // Working state carries entity IDs, tool trace, active checklist, and fix round count
    expect(resumed.user).toContain("[Working state]");
    expect(resumed.user).toContain("editor_view: inspected edit e77");
    expect(resumed.user).toContain("edit:e77:patch:1");
    expect(resumed.user).toContain("Verify audio sync on e77");
    expect(resumed.user).toContain("edit:e77=1");
    // Internal auto-resume keeps MAC_NOTE and preserves asks + auto permissionMode (default macPermissions is "auto")
    expect(resumed.system).toContain(MAC_NOTE.trim().slice(0, 60));
    expect(resumed.asks).toBe(true);
    expect(resumed.permissionMode).toBe("auto");
    await finish(resumed.id, "- [x] Trim intro\n- [x] Verify audio sync on e77");
  });

  it("gives non-Claude drivers (Codex) earlier and active chat images without the Claude-only Read tool hint", async () => {
    await newChat();
    const res1 = await app.request("/api/assistant/turn", {
      method: "POST",
      ...json({
        text: "Look at this frame",
        images: [{ name: "ref.png", type: "image/png", data: TINY_PNG }],
        ai: { instance: "codex", model: "gpt-5-codex", effort: "high" },
      }, { cookie }),
    });
    expect(res1.status).toBe(202);
    const j1 = await claim();
    expect(j1.driver).toBe("codex");
    expect(Object.keys(j1.files ?? {}).some((k) => k.endsWith(".png"))).toBe(true);
    expect(j1.user).not.toContain("(the Read tool shows a picture)");
    await finish(j1.id, "Got it.");

    // Second turn on Codex still receives the earlier attached picture (multimodal parity)
    const res2 = await app.request("/api/assistant/turn", {
      method: "POST",
      ...json({ text: "Now compare with the earlier picture" }, { cookie }),
    });
    expect(res2.status).toBe(202);
    const j2 = await claim();
    expect(j2.driver).toBe("codex");
    expect(Object.keys(j2.files ?? {}).some((k) => k.endsWith(".png"))).toBe(true);
    expect(j2.user).not.toContain("not with this turn");
    await finish(j2.id, "Compared.");
  });
});

describe("WS-01: dock rate-limit failover, confirmation resume, and WorkCard reliability", () => {
  it("fails over a dock chat turn to the next runnable provider on a usage limit before falling back to CONTINUE timer", async () => {
    await newChat();
    expect((await app.request("/api/assistant/turn", { method: "POST", ...json({ text: "Hello failover" }, { cookie }) })).status).toBe(202);
    const first = await claim();
    expect(first.instance).toBe("claude");

    // Primary hits usage limit before streaming any text
    const nextClaim = claim();
    await app.request(`/api/devices/relay/${first.id}/fail`, {
      method: "POST",
      ...json({ error: "You've hit your limit", limit: true }, { authorization: `Bearer ${mac.token}` }),
    });
    const fallback = await nextClaim;
    expect(fallback.instance).toBe("codex");
    expect(fallback.mcp?.token).toBeTruthy();
    await finish(fallback.id, "Answered by Codex failover!");
    expect((await viewOf()).messages.at(-1)?.text).toBe("Answered by Codex failover!");
  });

  it("resumes chat after POST /confirms/:id succeeds when pending multi-step checklist exists", async () => {
    await newChat();
    expect((await app.request("/api/assistant/turn", { method: "POST", ...json({ text: "Run multi-step workflow" }, { cookie }) })).status).toBe(202);
    const job = await claim();
    await callTool(job.mcp!.token, "ws01_confirm_step", { label: "cleanup" });
    await finish(job.id, "Waiting for confirmation:\n- [ ] Run cleanup\n- [ ] Publish final cut");

    const confirmCard = (await viewOf()).messages.at(-1)!.confirms![0]!;
    const resumeClaim = claim();
    const res = await app.request(`/api/assistant/confirms/${confirmCard.id}`, { method: "POST", ...json({ yes: true }, { cookie }) });
    expect(res.status).toBe(200);
    expect(confirmedCalls).toContain("cleanup");

    const resumed = await resumeClaim;
    expect(resumed.user).toContain("Confirmed and completed: ws01_confirm_step");
    await finish(resumed.id, "- [x] Run cleanup\n- [x] Publish final cut");
  });

  it("a No leaves out that one step and the rest of a pending checklist goes on", async () => {
    await newChat();
    expect((await app.request("/api/assistant/turn", { method: "POST", ...json({ text: "Run multi-step workflow" }, { cookie }) })).status).toBe(202);
    const job = await claim();
    await callTool(job.mcp!.token, "ws01_confirm_step", { label: "skipped-step" });
    await finish(job.id, "Waiting for confirmation:\n- [ ] Run cleanup\n- [ ] Publish final cut");

    const card = (await viewOf()).messages.at(-1)!.confirms![0]!;
    const resumeClaim = claim();
    expect((await app.request(`/api/assistant/confirms/${card.id}`, { method: "POST", ...json({ yes: false }, { cookie }) })).status).toBe(200);
    expect(confirmedCalls).not.toContain("skipped-step");

    const resumed = await resumeClaim;
    expect(resumed.user).toContain(`The user said no to: "${card.question}" Do not ask it again. Continue with the remaining steps without it.`);
    await finish(resumed.id, "- [x] Publish final cut");
  });

  it("matches exact WorkCard id before prefix fallback and recovers on error/skipped + sweepWork fast-job race", async () => {
    await newChat();
    expect((await app.request("/api/assistant/turn", { method: "POST", ...json({ text: "Start scoped jobs" }, { cookie }) })).status).toBe(202);
    const job = await claim();
    const replyId = (await viewOf()).messages.at(-1)!.id;

    // Exact match vs sibling scoped cards
    noteWork("alex", replyId, { id: "edit:e9:v1:cut:j1", kind: "edit", title: "Cut A", href: "/editor/e9", status: "running" });
    noteWork("alex", replyId, { id: "edit:e9:v1:cut:j2", kind: "edit", title: "Cut B", href: "/editor/e9", status: "running" });
    // Card with resumeOnError
    noteWork("alex", replyId, { id: "edit:e9:v2:render:j3", kind: "edit", title: "Render B", href: "/editor/e9", status: "running" }, false, "Inspect v2 render.", { resumeOnError: true });
    // Fast-job race card for sweepWork
    noteWork("alex", replyId, { id: "fast:race1", kind: "edit", title: "Fast job", href: "/editor/fast1", status: "running" }, false, "Continue after fast job finished.");
    await finish(job.id, "Started jobs.");

    // Exact finish of j1 leaves j2 running
    expect(workEnded("alex", "edit:e9:v1:cut:j1", { status: "done", detail: "Cut A done" })).toBe(true);
    const cardsAfterJ1 = (await viewOf()).messages.flatMap((m) => m.work ?? []);
    expect(cardsAfterJ1.find((w) => w.id === "edit:e9:v1:cut:j1")?.status).toBe("done");
    expect(cardsAfterJ1.find((w) => w.id === "edit:e9:v1:cut:j2")?.status).toBe("running");

    // Failure with resumeOnError wakes/resumes agent with error context
    const errResume = claim();
    expect(workEnded("alex", "edit:e9:v2:render:j3", { status: "error", error: "ffmpeg exited 1" })).toBe(true);
    const errJob = await errResume;
    expect(errJob.user).toContain("edit:e9:v2:render:j3 failed");
    expect(errJob.user).toContain("ffmpeg exited 1");
    await finish(errJob.id, "Recovered from render error.");

    // sweepWork fires missed w.resume once when fast:race1 already finished "done"
    checkWork("fast:race1", () => ({ status: "done", detail: "Finished fast" }));
    await sweepWork(); // first observation
    const sweepResume = claim();
    await sweepWork(); // second confirmation -> updates card AND fires missed resume once
    const sweepJob = await sweepResume;
    expect(sweepJob.user).toContain("Continue after fast job finished.");
    await finish(sweepJob.id, "Handled fast job completion.");
  });

  it("records actual tool name in ledger via noteStep and tracks real cut/critique fixRounds including re-runs", async () => {
    await newChat();
    expect((await app.request("/api/assistant/turn", { method: "POST", ...json({ text: "Run real cut and critique" }, { cookie }) })).status).toBe(202);
    const job1 = await claim();
    const replyId = (await viewOf()).messages.at(-1)!.id;

    // Friendly step label with explicit tool name (as mcp.ts sends)
    noteStep("alex", replyId, "Cutting draft v1", "editor_patch");
    // Real card ID formats emitted by editor.ts / editor-agent.ts
    noteWork("alex", replyId, { id: "cut:e88:v1", kind: "edit", title: "Cut v1", href: "/editor/e88", status: "running" });
    // Updating an already-running card must not double-count
    noteWork("alex", replyId, { id: "cut:e88:v1", kind: "edit", title: "Cut v1", href: "/editor/e88", status: "running", detail: "50%" });
    // Finishing and re-running the same card ID counts as a second round
    noteWork("alex", replyId, { id: "cut:e88:v1", kind: "edit", title: "Cut v1", href: "/editor/e88", status: "done" });
    noteWork("alex", replyId, { id: "cut:e88:v1", kind: "edit", title: "Cut v1", href: "/editor/e88", status: "running" });
    // Critique card ID format
    noteWork("alex", replyId, { id: "edit:e88:v1:critique", kind: "edit", title: "Critique v1", href: "/editor/e88", status: "running" }, false, "Review critique.");
    await finish(job1.id, "Running cut and critique.");

    const resumeClaim = claim();
    expect(workEnded("alex", "edit:e88:v1:critique", { status: "done", detail: "Critique ready" })).toBe(true);
    const resumed = await resumeClaim;
    expect(resumed.user).toContain("- editor_patch: Cutting draft v1");
    expect(resumed.user).toContain("edit:e88=3");
    await finish(resumed.id, "Done.");
  });
});
