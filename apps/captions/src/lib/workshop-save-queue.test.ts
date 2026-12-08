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
  it("serializes saves for the same piece so the second waits for the first to advance its base", async () => {
    const queue = createPieceSaveQueue();
    const bases = new Map<string, string>([["doc-1", "v0"]]);
    const sent: Array<{ text: string; base: string }> = [];
    const first = deferred<void>();
    const second = deferred<void>();

    const p1 = queue.enqueue("doc-1", async () => {
      const base = bases.get("doc-1")!;
      sent.push({ text: "v1", base });
      expect(queue.pendingCount("doc-1")).toBe(1);
      await first.promise;
      // Save 2 is now queued behind Save 1, so Save 1 advances base to v1
      expect(queue.pendingCount("doc-1")).toBe(2);
      bases.set("doc-1", "v1");
      return true;
    });

    const p2 = queue.enqueue("doc-1", async () => {
      const base = bases.get("doc-1")!;
      sent.push({ text: "v2", base });
      await second.promise;
      bases.set("doc-1", "v2");
      return true;
    });

    // Save 2 must NOT start while Save 1 is still in flight
    await Promise.resolve();
    expect(sent).toEqual([{ text: "v1", base: "v0" }]);
    expect(queue.pendingCount("doc-1")).toBe(2);
    expect(queue.totalPending()).toBe(2);

    first.resolve();
    expect(await p1).toBe(true);

    // Now Save 2 starts with base = v1 (advanced by Save 1)
    await Promise.resolve();
    expect(sent).toEqual([
      { text: "v1", base: "v0" },
      { text: "v2", base: "v1" },
    ]);
    expect(queue.pendingCount("doc-1")).toBe(1);

    second.resolve();
    expect(await p2).toBe(true);
    expect(queue.pendingCount("doc-1")).toBe(0);
    expect(queue.totalPending()).toBe(0);
  });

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

  it("continues the queue after a failed save without advancing the base", async () => {
    const queue = createPieceSaveQueue();
    let base = "v0";
    const seenBases: string[] = [];

    const p1 = queue.enqueue("doc-1", async () => {
      seenBases.push(base);
      return false; // simulated failure: base does not advance
    });
    const p2 = queue.enqueue("doc-1", async () => {
      seenBases.push(base);
      base = "v2";
      return true;
    });

    expect(await p1).toBe(false);
    expect(await p2).toBe(true);
    expect(seenBases).toEqual(["v0", "v0"]);
    expect(base).toBe("v2");
    expect(queue.totalPending()).toBe(0);
  });

  it("whenIdle waits for in-flight saves and reports whether they succeeded", async () => {
    const queue = createPieceSaveQueue();
    expect(await queue.whenIdle()).toBe(true);

    const gate = deferred<boolean>();
    const p = queue.enqueue("doc-1", () => gate.promise);

    let idleResolved = false;
    const idle = queue.whenIdle().then((ok) => {
      idleResolved = true;
      return ok;
    });

    await Promise.resolve();
    expect(idleResolved).toBe(false);

    gate.resolve(true);
    expect(await p).toBe(true);
    expect(await idle).toBe(true);
    expect(idleResolved).toBe(true);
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
});
