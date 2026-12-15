import { expect, it } from "vitest";
import { Steering, steerReply } from "./steering";

it("delivers once through the worker's tool result when no native reader is attached", async () => {
  const { signal } = new AbortController();
  const input = new Steering(signal);
  const pending = steerReply(signal, "Use the newer clip");
  expect(input.takeForTool()).toBe("Use the newer clip");
  expect(input.takeForTool()).toBeUndefined();
  expect(await pending).toBe(true);
  input.close();
  expect(await steerReply(signal, "Too late")).toBe(false);
});

it("keeps an unmatched or declined message pending in the sender's queue", async () => {
  const { signal } = new AbortController();
  const input = new Steering(signal);
  const poll = input.listen();
  const pending = steerReply(signal, "First");
  expect(input.takeForTool()).toBeUndefined();
  const message = await poll;
  expect(await steerReply(signal, "Second")).toBe(false);
  input.ack("unrelated", true);
  expect(await input.listen()).toEqual(message);
  input.close();
  expect(await pending).toBe(false);
});

it("a completed request releases its long poll and leaves the next request alone", async () => {
  const { signal } = new AbortController();
  const first = new Steering(signal);
  const poll = first.listen();
  const second = new Steering(signal);
  first.close();
  expect(await poll).toEqual({});
  const pending = steerReply(signal, "Again");
  expect(second.takeForTool()).toBe("Again");
  expect(await pending).toBe(true);
  second.close();
});
