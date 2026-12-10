import { describe, expect, it } from "vitest";
import { createPieceSaveQueue } from "./workshop-save-queue";

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("createPieceSaveQueue", () => {

  it("allows different pieces to save concurrently without blocking each other", async () => {
    const queue = createPieceSaveQueue();
    const started: string[] = [];
    const gateA = deferred<void>();
    const gateB = deferred<void>();

    const a = queue.enqueue("doc-a", async () => {
      started.push("doc-a");
      await gateA.promise;
      return true;
    });
    const b = queue.enqueue("doc-b", async () => {
      started.push("doc-b");
      await gateB.promise;
      return true;
    });

    await Promise.resolve();
    expect(started).toEqual(["doc-a", "doc-b"]);
    expect(queue.totalPending()).toBe(2);

    gateB.resolve();
    expect(await b).toBe(true);
    expect(queue.pendingCount("doc-b")).toBe(0);
    expect(queue.pendingCount("doc-a")).toBe(1);

    gateA.resolve();
    expect(await a).toBe(true);
    expect(queue.totalPending()).toBe(0);
  });

  it("whenIdle keeps waiting for saves enqueued while awaiting earlier saves", async () => {
    const queue = createPieceSaveQueue();
    const g1 = deferred<boolean>();
    const g2 = deferred<boolean>();
    const g3 = deferred<boolean>();

    queue.enqueue("doc-1", () => g1.promise);
    let idleAllDone = false;
    const idleAll = queue.whenIdle().then((ok) => {
      idleAllDone = true;
      return ok;
    });

    // Enqueue a save on another piece while g1 is still in flight
    queue.enqueue("doc-2", () => g2.promise);
    g1.resolve(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(idleAllDone).toBe(false);

    // Enqueue another save on doc-1 while g2 is still in flight
    let idleDoc1Done = false;
    queue.enqueue("doc-1", () => g3.promise);
    const idleDoc1 = queue.whenIdle("doc-1").then((ok) => {
      idleDoc1Done = true;
      return ok;
    });

    g2.resolve(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(idleAllDone).toBe(false);
    expect(idleDoc1Done).toBe(false);

    g3.resolve(true);
    expect(await idleDoc1).toBe(true);
    expect(await idleAll).toBe(true);
    expect(idleDoc1Done).toBe(true);
    expect(idleAllDone).toBe(true);
    expect(queue.totalPending()).toBe(0);
  });

  it("retains and advances tracked base across queued saves even after external refs are cleared", async () => {
    const queue = createPieceSaveQueue<string>();
    const externalRefs = new Map<string, string>([["doc-1", "v0"]]);
    const sent: Array<{ text: string; base: string | undefined }> = [];
    const first = deferred<void>();
    const second = deferred<void>();

    const p1 = queue.enqueue(
      "doc-1",
      async (base, advanceBase) => {
        sent.push({ text: "v1", base });
        await first.promise;
        advanceBase("v1");
        return true;
      },
      externalRefs.get("doc-1"),
    );

    const p2 = queue.enqueue(
      "doc-1",
      async (base, advanceBase) => {
        sent.push({ text: "v2", base });
        await second.promise;
        advanceBase("v2");
        return true;
      },
      externalRefs.get("doc-1"),
    );

    // Simulate session switch / unmount clearing external refs before Save 1 resolves
    externalRefs.clear();

    first.resolve();
    expect(await p1).toBe(true);
    second.resolve();
    expect(await p2).toBe(true);

    expect(sent).toEqual([
      { text: "v1", base: "v0" },
      { text: "v2", base: "v1" },
    ]);
    expect(queue.totalPending()).toBe(0);
  });

  it("isolates whenIdle across separate per-session queues", async () => {
    const queues = new Map([
      ["session-a", createPieceSaveQueue<string>()],
      ["session-b", createPieceSaveQueue<string>()],
    ]);
    const slowA = deferred<boolean>();

    const pA = queues.get("session-a")!.enqueue("doc-1", () => slowA.promise, "v0");

    // Session B's queue settles immediately even while Session A has an in-flight save
    expect(await queues.get("session-b")!.whenIdle()).toBe(true);
    expect(queues.get("session-a")!.totalPending()).toBe(1);

    slowA.resolve(true);
    expect(await pA).toBe(true);
    expect(await queues.get("session-a")!.whenIdle()).toBe(true);
  });
});
