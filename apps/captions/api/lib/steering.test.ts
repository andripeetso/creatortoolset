import { expect, it } from "vitest";
import { Steering, steerReply } from "./steering";

it("releases a pending steer when the worker reports no native channel", async () => {
  const { signal } = new AbortController();
  const input = new Steering(signal);
  const pending = steerReply(signal, "Use the newer clip");
  input.unavailable();
  expect(await pending).toBe(false);
  expect(await steerReply(signal, "Still queued")).toBe(false);
  input.close();
});

it("keeps an unmatched or declined message pending in the sender's queue", async () => {
  const { signal } = new AbortController();
  const input = new Steering(signal);
  const poll = input.listen();
  const pending = steerReply(signal, "First");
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
  const message = await second.listen();
  expect(message.text).toBe("Again");
  second.ack(message.id!, true);
  expect(await pending).toBe(true);
  second.close();
});
