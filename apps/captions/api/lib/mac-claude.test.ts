import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "mac-claude-")); // the usage tally lands here
const { isOnline, pairDevice } = await import("./devices");
const { backgroundRoom, driverLabel, macUsageLines, macUsageSince, patienceMs, recordUsage, relayRoutes, streamMacClaude: streamOnMac, usageIn, usageOf } = await import("./mac-claude");
const { providerChecks, recordCheck, saveSettings } = await import("./providers");
const { workspaceScope } = await import("./workshop/workspace");
import type { MacOpts, MacUsage } from "./mac-claude";

const mac = pairDevice("alex", "Test Mac").device;
const macClaudeApp = relayRoutes(() => mac.id);
const macOnline = () => isOnline(mac.id);
/** Every answer in this file runs on the test Mac unless a test names its provider. */
const onMac: MacOpts["provider"] = { instance: "claude", driver: "claude", model: "claude-opus-5-5", effort: "xhigh", device: mac.id, scope: "workspace" };
function streamMacClaude(system: string, user: string, cancel?: AbortSignal, onDelta: (t: string) => void | Promise<void> = () => {}, onUsage?: (u: MacUsage) => void, opts: MacOpts = {}) {
  return streamOnMac(system, user, cancel, onDelta, onUsage, { ...opts, provider: opts.provider ?? onMac });
}

const post = async (path: string, body: unknown = {}): Promise<Response> =>
  macClaudeApp.request(path, { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" } });

describe("Claude on the Mac", () => {
  it("hands a request to the waiting Mac, streams its text in order, resolves with usage", async () => {
    const wait = post("/wait"); // the Mac is polling
    await new Promise((r) => setTimeout(r, 5));
    expect(macOnline()).toBe(true);
    const seen: string[] = [];
    let usage: unknown;
    const answer = streamMacClaude("sys", "hello", undefined, async (t) => {
      await new Promise((r) => setTimeout(r, 10)); // a slow consumer keeps the order
      seen.push(t);
    }, (u) => (usage = u), { label: "Workshop" });
    const req = (await (await wait).json()) as { id: string; system: string; user: string };
    expect(req).toMatchObject({ system: "sys", user: "hello" });
    await post(`/${req.id}/text`, { text: '{"reply":"Hi' });
    await post(`/${req.id}/text`, { text: '{"reply":"Hi' }); // still thinking: no delta
    await post(`/${req.id}/text`, { text: '{"reply":"Hi there"' });
    await post(`/${req.id}/done`, { text: '{"reply":"Hi there"}', usage: { input: 10, output: 5, cache_read: 0, cache_write: 0, cost_usd: 0.25 } });
    expect(await answer).toBe('{"reply":"Hi there"}');
    expect(seen).toEqual(['{"reply":"Hi', '{"reply":"Hi there"']);
    expect(usage).toEqual({ tokens: 15, costUsd: 0.25, input: 10, cacheRead: 0, cacheWrite: 0, output: 5, model: "claude-opus-5-5" });
    expect(Object.values(await macUsageSince(Date.now() - 3_600_000))).toMatchObject([{ Workshop: { calls: 1, tokens: 15, costUsd: 0.25 } }]);
    expect((await post(`/${req.id}/text`, { text: "late" })).status).toBe(404); // gone: the Mac stops
  });

  it("Codex can replace an interim message with a shorter one, without blanking it on a heartbeat", async () => {
    const seen: string[] = [];
    const result = streamMacClaude("sys", "job", undefined, t => { seen.push(t); }, undefined, { provider: { ...onMac, driver: "codex" } });
    const job = await (await post("/wait")).json() as { id: string };
    for (const text of ["Looking at the first cut", "Mixing", "", "Mixing"]) await post(`/${job.id}/text`, { text });
    await post(`/${job.id}/done`, { text: "Done" });
    expect(await result).toBe("Done");
    expect(seen).toEqual(["Looking at the first cut", "Mixing"]);
  });

  it("a relay that keeps big files gets a hash for each and fetches it once; an old relay still gets the text", async () => {
    const book = "chapter\n".repeat(40_000);
    const run = async (body: unknown) => {
      const wait = post("/wait", body);
      await new Promise((r) => setTimeout(r, 5));
      const answer = streamMacClaude("sys", "read", undefined, () => {}, undefined, { files: { "context/book.md": book, "a.md": "small" } });
      const req = (await (await wait).json()) as { id: string; files: Record<string, string> };
      await post(`/${req.id}/done`, { text: "ok" });
      await answer;
      return req.files;
    };
    const keeps = await run({ blobs: true });
    expect(keeps["a.md"]).toBe("small");
    expect(keeps["context/book.md"]).toMatch(/^sha256:[0-9a-f]{64}$/);
    const blob = await post(`/blob/${keeps["context/book.md"]!.slice(7)}`);
    expect(((await blob.json()) as { text: string }).text).toBe(book);
    expect((await run({}))["context/book.md"]).toBe(book);
  });

  it("a picture goes as a hash whatever its size, so a chat's pictures cost one fetch each, not one per turn", async () => {
    const pic = "base64:/9j/4AAQSkZJRg==";
    const wait = post("/wait", { blobs: true });
    await new Promise((r) => setTimeout(r, 5));
    const answer = streamMacClaude("sys", "read", undefined, () => {}, undefined, { files: { "attached/5f0c2a91/01-1.jpg": pic } });
    const req = (await (await wait).json()) as { id: string; files: Record<string, string> };
    expect(req.files["attached/5f0c2a91/01-1.jpg"]).toMatch(/^sha256:[0-9a-f]{64}$/);
    const blob = await post(`/blob/${req.files["attached/5f0c2a91/01-1.jpg"]!.slice(7)}`);
    expect(((await blob.json()) as { text: string }).text).toBe(pic);
    await post(`/${req.id}/done`, { text: "ok" });
    await answer;
  });

  it("a Workshop folder's session goes to the Mac with its id and comes back with what became of it", async () => {
    const wait = post("/wait");
    await new Promise((r) => setTimeout(r, 5));
    const got: unknown[] = [];
    const answer = streamMacClaude("sys", "short", undefined, () => {}, undefined, {
      files: { "a.md": "1" },
      session: { key: "s-1", resume: "claude-7" },
      onSession: (s) => got.push(s),
    });
    const req = (await (await wait).json()) as Record<string, unknown>;
    expect(req).toMatchObject({ user: "short", session: "s-1", resume: "claude-7" });
    await post(`/${req.id}/done`, { text: "{}", usage: {}, session_id: "claude-7", session_state: "lost" });
    await answer;
    expect(got).toEqual([{ id: "claude-7", state: "lost" }]);
  });

  it("hands out what a person waits on first, and, after a person asked, one slot fewer to background requests", async () => {
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const bg = [1, 2, 3, 4].map((i) => streamMacClaude("sys", `bg${i}`, undefined, () => {}, undefined, { background: true, web: true }));
    const fg = streamMacClaude("sys", "now", undefined, () => {});
    for (const p of [...bg, fg]) p.catch(() => {});
    const got = async () => (await (await post("/wait")).json()) as { id: string; user: string; web: boolean };
    const first = await got();
    expect(first.user).toBe("now");
    const a = await got();
    const b = await got();
    const b2 = await got();
    expect([a.user, b.user, b2.user]).toEqual(["bg1", "bg2", "bg3"]);
    expect(a.web).toBe(true);
    const third = post("/wait");
    expect(await Promise.race([third.then(() => "claimed"), sleep(50).then(() => "waiting")])).toBe("waiting");
    await post(`/${a.id}/fail`, { error: "x" }); // a slot frees: the waiting poll gets bg4
    const c = (await (await third).json()) as { id: string; user: string };
    expect(c.user).toBe("bg4");
    for (const r of [first, b, b2, c]) await post(`/${r.id}/fail`, { error: "x" });
    // nobody asked for half an hour, or ever: background takes every slot
    expect(backgroundRoom(mac.id)).toBe(3);
    expect(backgroundRoom(mac.id, Date.now() + 30 * 60_000 + 1)).toBe(4);
    expect(backgroundRoom("never-asked")).toBe(4);
  });

  it("rejects when the Mac fails, so the caller can fall back", async () => {
    const answer = streamMacClaude("sys", "x", undefined, () => {});
    const req = (await (await post("/wait")).json()) as { id: string };
    await post(`/${req.id}/fail`, { error: "usage limit" });
    await expect(answer).rejects.toThrow(/usage limit/);
  });

  it("Test sends the selected model and thinking level, including the tool's own defaults", async () => {
    const { checkInstance } = await import("../providers");
    const inst = { id: "probe", driver: "codex" as const, name: "Codex", enabled: true, device: mac.id, model: "prior", effort: "low" as const };
    for (const pick of [{ model: "gpt-new", effort: "high" }, { model: "", effort: "recommended" }] as const) {
      const check = checkInstance("alex", inst, { instances: [inst], default: { instance: inst.id, ...pick }, jobs: {} });
      const req = await (await post("/wait")).json() as { id: string; model: string; effort?: string };
      expect(req.model).toBe(pick.model);
      expect(req.effort).toBe(pick.effort === "recommended" ? undefined : pick.effort);
      await post(`/${req.id}/done`, { text: "ready" });
      expect(await check).toMatchObject({ ok: true, model: pick.model });
    }
  });

  it("a provider check on a plan at its limit passes, with the one sentence a row shows; any other failure still fails it", async () => {
    const { checkInstance } = await import("../providers");
    const inst = { id: "local-claude", driver: "claude" as const, name: "Claude Code", enabled: true, device: mac.id };
    // Claude's own words on 2026-11-10: the login is signed in and reachable, its week is used up
    const limited = checkInstance("alex", inst, null);
    await post(`/${((await (await post("/wait")).json()) as { id: string }).id}/fail`, { error: "You've hit your weekly limit · resets Nov 11 at 5pm (America/Costa_Rica)", limit: true });
    expect(await limited).toMatchObject({ ok: true, note: "Your Claude plan's weekly limit is reached; it resets Nov 11 at 5pm." });
    const broken = checkInstance("alex", inst, null);
    await post(`/${((await (await post("/wait")).json()) as { id: string }).id}/fail`, { error: "boom" });
    const result = await broken;
    expect(result).toMatchObject({ ok: false, error: "Claude on the Mac: boom" });
    expect(result).not.toHaveProperty("note");
  });

  it("says why an answer did not come: a Stop, a Claude limit, or a failure", async () => {
    const stopped = new AbortController();
    const a = streamMacClaude("sys", "a", stopped.signal, () => {}).catch((e: unknown) => e);
    stopped.abort();
    expect(await a).toMatchObject({ kind: "stopped", message: "Stopped" });

    const b = streamMacClaude("sys", "b", undefined, () => {}).catch((e: unknown) => e);
    await post(`/${((await (await post("/wait")).json()) as { id: string }).id}/fail`, { error: "Claude AI usage limit reached|1700000000", limit: true });
    expect(await b).toMatchObject({ kind: "limit" });

    // a usage limit said as the answer itself is a limit too, never an answer to read
    const n = streamMacClaude("sys", "n", undefined, () => {}).catch((e: unknown) => e);
    await post(`/${((await (await post("/wait")).json()) as { id: string }).id}/done`, { text: "Usage Limit Reached\n\nYou have reached your current quota for this period. Your limit will reset in 3 days, 18 hours." });
    const said = (await n) as { kind: string; message: string; limited?: { until: number | null } };
    expect(said).toMatchObject({ kind: "limit", message: expect.stringContaining("limit is reached; it resets in 3 days, 18 hours.") });
    expect(said.limited?.until).toBeGreaterThan(Date.now() + 89 * 3600_000);

    const d = streamMacClaude("sys", "d", undefined, () => {}).catch((e: unknown) => e);
    await post(`/${((await (await post("/wait")).json()) as { id: string }).id}/fail`, { error: "No conversation found", gone: true });
    expect(await d).toMatchObject({ kind: "gone" });

    const c = streamMacClaude("sys", "c", undefined, () => {}).catch((e: unknown) => e);
    await post(`/${((await (await post("/wait")).json()) as { id: string }).id}/fail`, { error: "boom" });
    expect(await c).toMatchObject({ kind: "failed" });
  });

  it("keeps an assistant request queued while all four slots are verifiably busy", async () => {
    vi.useFakeTimers();
    try {
      const busy = Array.from({ length: 4 }, () => streamMacClaude("sys", "running", undefined, undefined, undefined, { timeoutMs: 0 }));
      const slots: string[] = [];
      for (const _ of busy) slots.push((await (await post("/wait")).json() as { id: string }).id);
      const keepAlive = vi.fn();
      const queued = streamMacClaude("sys", "queued", undefined, undefined, undefined, { timeoutMs: 0, keep: { kind: "assistant" }, onHeartbeat: keepAlive }).catch(e => e);
      for (let i = 0; i < 15; i++) {
        await vi.advanceTimersByTimeAsync(20_000);
        for (const id of slots) await post(`/${id}/text`, { text: "" });
      }
      for (const id of slots) await post(`/${id}/done`, { text: "ok" });
      await Promise.all(busy);
      await vi.advanceTimersByTimeAsync(5_000);
      const wait = post("/wait");
      await vi.advanceTimersByTimeAsync(25_001);
      const response = await wait;
      expect(response.status).toBe(200);
      const next = await response.json() as { id: string; user: string };
      expect(next.user).toBe("queued");
      await post(`/${next.id}/done`, { text: "finished" });
      expect(await queued).toBe("finished");
      expect(keepAlive).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a lost acknowledgement can be retried without counting or applying the answer twice", async () => {
    const session = vi.fn();
    const background = vi.fn();
    const answer = streamMacClaude("sys", "finish", undefined, undefined, undefined,
      { label: "One result", session: { key: "chat" }, onSession: session, onBackground: background });
    const { id } = await (await post("/wait")).json() as { id: string };
    const body = { text: "Ready", session_id: "saved", usage: { input: 2, output: 3 }, background: { id: "work-0044", tasks: ["Review"] } };
    const finish = () => post(`/${id}/done`, body);
    expect((await Promise.all([finish(), finish()])).map(r => r.status)).toEqual([200, 200]);
    expect(await answer).toBe("Ready");
    expect((await finish()).status).toBe(200);
    expect(session).toHaveBeenCalledTimes(1);
    expect(background).toHaveBeenCalledTimes(1);
    expect(Object.values(await macUsageSince(Date.now() - 3_600_000)).map(h => h["One result"]).filter(Boolean)).toMatchObject([{ calls: 1, tokens: 5 }]);
  });

  it("Stop during the final text write cannot commit a late session or background work", async () => {
    const stop = new AbortController();
    const onSession = vi.fn();
    let release!: () => void;
    const text = new Promise<void>(resolve => { release = resolve; });
    const answer = streamMacClaude("sys", "finish", stop.signal, () => text, undefined, { session: { key: "chat" }, onSession }).catch(e => e);
    const { id } = await (await post("/wait")).json() as { id: string };
    await post(`/${id}/text`, { text: "Writing" });
    const pending = post(`/${id}/done`, { text: "Ready", session_id: "late" });
    await new Promise(r => setTimeout(r, 5));
    stop.abort();
    release();
    expect(await answer).toMatchObject({ kind: "stopped" });
    expect((await pending).status).toBe(404);
    expect(onSession).not.toHaveBeenCalled();
  });

  it("gives a busy Mac three minutes", () => {
    expect(patienceMs(false, false)).toBe(15_000);
    expect(patienceMs(false, true)).toBe(180_000);
    expect(patienceMs(true, true)).toBe(600_000);
    // right after a restart the Macs' relays are backing off (their polls were cut): a request made then waits for them
    expect(patienceMs(false, false, 5_000)).toBe(45_000);
    expect(patienceMs(true, false, 5_000)).toBe(600_000);
    expect(patienceMs(false, false, 60_000)).toBe(15_000);
  });

  it("a running job keeps the Mac on: its posts count as polls", async () => {
    vi.useFakeTimers();
    try {
      const answer = streamMacClaude("sys", "long", undefined, () => {}).catch((e: unknown) => e);
      const req = (await (await post("/wait")).json()) as { id: string };
      await vi.advanceTimersByTimeAsync(45_000);
      expect(macOnline()).toBe(false); // no poll for 45 s
      await post(`/${req.id}/text`, { text: "still writing" });
      expect(macOnline()).toBe(true);
      await post(`/${req.id}/fail`, { error: "done" });
      expect(await answer).toMatchObject({ kind: "failed" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("a provider with no Mac runs nowhere: it is refused at once, as unclaimed", async () => {
    await expect(streamOnMac("sys", "x", undefined, () => {})).rejects.toMatchObject({ kind: "unclaimed" });
  });

  it("the 20 minutes count Claude's work, not the time a permission question waits for a person", async () => {
    vi.useFakeTimers();
    try {
      let status: "waiting" | "allowed" = "waiting";
      let settled = false;
      const answer = streamMacClaude("sys", "tidy", undefined, () => {}, undefined, { onAsk: () => status })
        .catch((e: unknown) => e)
        .finally(() => (settled = true));
      const req = (await (await post("/wait")).json()) as { id: string };
      // posts every 20 s, as the Mac does (an ask again every few seconds while it waits, text while it works)
      const run = async (minutes: number, send: () => Promise<Response>) => {
        for (let t = 0; t < minutes * 3; t++) {
          await vi.advanceTimersByTimeAsync(20_000);
          await send();
        }
      };
      const ask = () => post(`/${req.id}/ask`, { ask_id: "a1", tool: "Bash", detail: "mv a b" });
      const write = () => post(`/${req.id}/text`, { text: "working" });
      await run(15, ask); // the owner thinks it over for 15 minutes
      status = "allowed";
      await ask();
      await run(16, write); // 16 minutes of work: 31 in all, under 20 of them Claude's
      expect(settled).toBe(false);
      await run(5, write);
      expect(await answer).toMatchObject({ kind: "timeout" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("an unclaimed request gives up after its patience, as unclaimed", async () => {
    vi.useFakeTimers();
    try {
      const p = streamMacClaude("sys", "nobody", undefined, () => {}).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(await p).toMatchObject({ kind: "unclaimed" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops an aborted /wait immediately so the next request reaches a live waiter", async () => {
    const ac = new AbortController();
    const deadWait = macClaudeApp.request("/wait", { method: "POST", signal: ac.signal });
    const liveWait = post("/wait");
    ac.abort();
    await deadWait;
    const answer = streamMacClaude("sys", "alive", undefined, () => {});
    const req = (await (await liveWait).json()) as { id: string; user: string };
    expect(req.user).toBe("alive");
    await post(`/${req.id}/done`, { text: "ok" });
    expect(await answer).toBe("ok");
  });

  it("uses driverLabel for empty answers and supports timeout: true in /:id/fail", async () => {
    expect(driverLabel("codex")).toBe("Codex");
    expect(driverLabel("claude")).toBe("Claude");
    expect(driverLabel(undefined)).toBe("Claude");
    expect(driverLabel("unknown-driver")).toBe("Claude");

    const codex: MacOpts["provider"] = { instance: "codex", driver: "codex", model: "gpt-6-luna", effort: "high", device: mac.id, scope: "workspace" };
    const emptyAns = streamMacClaude("sys", "empty", undefined, () => {}, undefined, { provider: codex }).catch((e: unknown) => e);
    const reqEmpty = (await (await post("/wait")).json()) as { id: string };
    await post(`/${reqEmpty.id}/done`, { text: "   " });
    expect(await emptyAns).toMatchObject({ kind: "failed", message: "Codex returned an empty answer" });

    const claudeTimeout = streamMacClaude("sys", "t1", undefined, () => {}).catch((e: unknown) => e);
    const reqT1 = (await (await post("/wait")).json()) as { id: string };
    await post(`/${reqT1.id}/fail`, { error: "CLI timed out", timeout: true });
    expect(await claudeTimeout).toMatchObject({ kind: "timeout", message: "Claude on the Mac: CLI timed out" });

    const codexTimeout = streamMacClaude("sys", "t2", undefined, () => {}, undefined, { provider: codex }).catch((e: unknown) => e);
    const reqT2 = (await (await post("/wait")).json()) as { id: string };
    await post(`/${reqT2.id}/fail`, { error: "Codex: timed out", timeout: true });
    expect(await codexTimeout).toMatchObject({ kind: "timeout", message: "Codex: timed out" });
  });

  it("keeps a quiet tool alive for hours with no fake text, and still honors Stop", async () => {
    vi.useFakeTimers();
    try {
      const stop = new AbortController();
      const delta = vi.fn();
      const onHeartbeat = vi.fn();
      const result = streamMacClaude("sys", "run", stop.signal, delta, undefined, { timeoutMs: 0, onHeartbeat }).catch(e => e);
      const req = await (await post("/wait")).json() as { id: string; timeoutMs: number };
      expect(req.timeoutMs).toBe(0);
      for (let i = 0; i < 240; i++) {
        await vi.advanceTimersByTimeAsync(45_000);
        expect((await post(`/${req.id}/text`, { text: "" })).status).toBe(200);
      }
      expect(onHeartbeat).toHaveBeenCalledTimes(240);
      expect(delta).not.toHaveBeenCalled();
      stop.abort();
      expect(await result).toMatchObject({ kind: "stopped" });
      expect((await post(`/${req.id}/done`, { text: "late" })).status).toBe(404);
    } finally {
      vi.useRealTimers();
    }
  });

  it("enforces custom timeoutMs with driverLabel and minutes in the error message", async () => {
    vi.useFakeTimers();
    try {
      const codex: MacOpts["provider"] = { instance: "codex", driver: "codex", model: "gpt-6-luna", effort: "high", device: mac.id, scope: "workspace" };
      const answer = streamMacClaude("sys", "slow", undefined, () => {}, undefined, { provider: codex, timeoutMs: 9 * 60_000 }).catch((e: unknown) => e);
      const req = (await (await post("/wait")).json()) as { id: string };
      for (let i = 0; i < 27; i++) {
        await vi.advanceTimersByTimeAsync(20_000);
        if (i < 26) await post(`/${req.id}/text`, { text: "" });
      }
      expect(await answer).toMatchObject({ kind: "timeout", message: "Codex took over 9 minutes" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears a failed Codex check on the first real reply and ignores a slower test failure", async () => {
    const { checkInstance } = await import("../providers");
    const inst = { id: "active", name: "Codex", driver: "codex", enabled: true, device: mac.id };
    const selection = { instance: inst.id, model: "model-one", effort: "high" as const };
    const settings = { instances: [inst], default: selection, jobs: {} };
    const key = "alex:active";
    await saveSettings(settings, "alex");
    await recordCheck(key, { ok: false, model: selection.model, ms: 0, at: 1 });

    const slow = checkInstance("alex", inst, settings);
    const alsoTesting = checkInstance("alex", inst, settings);
    const probe = await (await post("/wait")).json() as { id: string };
    const provider = { ...selection, driver: inst.driver, device: mac.id, scope: "alex" };
    const answer = streamMacClaude("sys", "work", undefined, () => {}, undefined, { provider });
    const req = await (await post("/wait")).json() as { id: string; user: string };
    expect(req.user).toBe("work");
    await post(`/${req.id}/text`, { text: " " });
    expect(providerChecks()[key].ok).toBe(false);
    await post(`/${req.id}/text`, { text: "Working on it" });
    await vi.waitFor(() => expect(providerChecks()[key]).toMatchObject({ ok: true, model: selection.model }));
    await post(`/${probe.id}/fail`, { error: "Timed out" });
    expect(await slow).toMatchObject({ ok: true, model: selection.model });
    expect(await alsoTesting).toEqual(await slow);
    expect(providerChecks()[key].ok).toBe(true);
    await post(`/${req.id}/done`, { text: "Finished" });
    expect(await answer).toBe("Finished");
    // A later standalone failure still counts.
    const later = checkInstance("alex", inst, settings);
    const next = await (await post("/wait")).json() as { id: string };
    await post(`/${next.id}/fail`, { error: "Unavailable" });
    expect(await later).toMatchObject({ ok: false });
  });

  it("skipFailOutcome suppresses recording failed provider health while normal failures still record it", async () => {
    await saveSettings({
      instances: [{ id: "skip_inst", driver: "claude", name: "Claude Skip", enabled: true, device: mac.id }],
      default: { instance: "skip_inst", model: "claude-opus-5-5", effort: "xhigh" },
      jobs: {},
    });
    const prov: MacOpts["provider"] = { instance: "skip_inst", driver: "claude", model: "claude-opus-5-5", effort: "xhigh", device: mac.id, scope: "workspace" };
    const skipped = streamMacClaude("sys", "x", undefined, () => {}, undefined, { provider: prov, skipFailOutcome: true }).catch((e: unknown) => e);
    const r1 = (await (await post("/wait")).json()) as { id: string };
    await post(`/${r1.id}/fail`, { error: "timed out", timeout: true });
    expect(await skipped).toMatchObject({ kind: "timeout" });
    await new Promise((r) => setTimeout(r, 20));
    expect(providerChecks()["workspace:skip_inst"]).toBeUndefined();

    const recorded = streamMacClaude("sys", "y", undefined, () => {}, undefined, { provider: prov }).catch((e: unknown) => e);
    const r2 = (await (await post("/wait")).json()) as { id: string };
    await post(`/${r2.id}/fail`, { error: "timed out", timeout: true });
    expect(await recorded).toMatchObject({ kind: "timeout" });
    await vi.waitFor(() => expect(providerChecks()["workspace:skip_inst"]).toMatchObject({ ok: false, model: prov.model }));
  });
});


describe("usage per workspace", () => {
  const since = () => Date.now() - 3_600_000;
  const linesOf = async (label: string) => (await macUsageLines(since())).filter((l) => l.label === label).map(({ hour: _hour, label: _label, ...rest }) => rest);

  it("an answer counts under the workspace its request was in, though it arrives in the computer's own request", async () => {
    const wait = post("/wait");
    const answer = workspaceScope.run({ id: "brand-one" }, () => streamMacClaude("sys", "hi", undefined, () => {}, undefined, { label: "In a workspace" }));
    const req = (await (await wait).json()) as { id: string };
    await post(`/${req.id}/done`, { text: "ok", usage: { input: 4, output: 2, cost_usd: 0.5 } });
    await answer;
    await vi.waitFor(async () => expect(await linesOf("In a workspace")).toEqual([{ key: "workspace:claude", workspace: "brand-one", model: "claude-opus-5-5", calls: 1, tokens: 6, costUsd: 0.5, input: 4, cacheRead: 0, cacheWrite: 0, output: 2 }]));
  });

  it("work outside a request names its workspace; a call in none, or with an id that is not one, counts in none; the totals hold them all", async () => {
    const u = { tokens: 10, costUsd: 1 };
    await usageIn("brand-two", () => recordUsage("Split", u, "claude", "alex"));
    await workspaceScope.run({ id: "brand-one" }, () => usageIn("brand-two", () => recordUsage("Split", u))); // the work's own wins over the request's
    await recordUsage("Split", u, "claude", "alex");
    await workspaceScope.run({ id: "../not an id" }, () => recordUsage("Split", u));
    const none = { calls: 1, tokens: 10, costUsd: 1, input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }; // no split given
    expect(await linesOf("Split")).toEqual([
      { key: "alex:claude", workspace: "brand-two", ...none },
      { workspace: "brand-two", ...none },
      { key: "alex:claude", ...none },
      none,
    ]);
    expect(Object.values(await macUsageSince(since())).map((h) => h.Split).find(Boolean)).toMatchObject({ calls: 4, tokens: 40, by: { "alex:claude": { calls: 2 } } });
  });

  it("each model and its token types are a line of their own; calls recorded before models were kept stay a line with no model", async () => {
    await recordUsage("Mixed", { tokens: 10, costUsd: 1, input: 2, cacheRead: 4, cacheWrite: 0, output: 4, model: "m1" }, "claude", "alex", "brand-one");
    await recordUsage("Mixed", { tokens: 20, costUsd: 2, input: 5, output: 15, model: "m2" }, "claude", "alex", "brand-one");
    // two calls from before 2026-11-23, in the totals and their splits only (no leaf)
    const entry = Object.values(await macUsageSince(since())).map((h) => h.Mixed).find(Boolean)!;
    const old = (x: { calls: number; tokens: number; costUsd: number }) => Object.assign(x, { calls: x.calls + 2, tokens: x.tokens + 30, costUsd: x.costUsd + 3 });
    old(entry);
    old(entry.by!["alex:claude"]!);
    old(entry.ws!["brand-one"]!);
    old(entry.ws!["brand-one"]!.by!["alex:claude"]!);
    const at = { key: "alex:claude", workspace: "brand-one" };
    expect(await linesOf("Mixed")).toEqual([
      { ...at, model: "m1", calls: 1, tokens: 10, costUsd: 1, input: 2, cacheRead: 4, cacheWrite: 0, output: 4 },
      { ...at, model: "m2", calls: 1, tokens: 20, costUsd: 2, input: 5, cacheRead: 0, cacheWrite: 0, output: 15 },
      { ...at, calls: 2, tokens: 30, costUsd: 3 },
    ]);
  });

  it("a relay answer names its model: the one asked for among the answer's models, else the first", () => {
    expect(usageOf({ input: 1, output: 2, models: ["claude-haiku-5-5", "claude-opus-5-5"] }, "claude-opus-5-5")?.model).toBe("claude-opus-5-5");
    expect(usageOf({ input: 1, output: 2, models: ["gpt-5.5"] }, "")?.model).toBe("gpt-5.5");
    expect(usageOf({ input: 1, output: 2 }, "")).not.toHaveProperty("model");
  });
});
