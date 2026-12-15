import { expect, it } from "vitest";
import type { AssistantMessage } from "../contracts/assistant";
import { jobStatus, latestJob, resumeNote, stepLabel } from "./assistant-progress";

const ask: AssistantMessage = { id: "ask", role: "user", at: 1, text: "Edit the tiny film" };
const started: AssistantMessage = { id: "start", role: "assistant", status: "done", at: 2, text: "Started", steps: ["Command: private arguments"] };
const check: AssistantMessage = { ...ask, id: "check", text: "status?" };

it("keeps the original brief and job id after a steer", () => {
  const steer = { ...ask, id: "extra", text: "Add a title", steerOf: started.id };
  const job = latestJob([ask, steer, { ...started, status: "error" }]);
  expect(job?.original.id).toBe(ask.id);
  expect(job?.reply.id).toBe(started.id);
});

it("can recover a legacy job with no saved card after a failed status check, without assuming completion", () => {
  const messages = [ask, started, check, { ...started, id: "empty", status: "error" as const, text: "Empty answer", steps: undefined }];
  const job = latestJob(messages)!;
  expect(job.resumable).toBe(true);
  expect(job.reply.id).toBe("start");
  expect(jobStatus(job)).toContain("can’t verify");
  expect(jobStatus(job)).not.toContain("private");
  expect(resumeNote(job, "")).toContain(ask.text);
  expect(latestJob([...messages, { ...ask, id: "other", text: "New request" }, { ...started, id: "other-reply" }])?.resumable).toBe(false);
});

it("keeps the original job on another interruption and does not resume a live worker", () => {
  const work = { id: "background:tiny", kind: "background" as const, status: "running" as const, title: "Export", href: "" };
  const active = { ...started, work: [work], status: "error" as const };
  expect(latestJob([ask, active])?.resumable).toBe(false);
  const retry = { ...ask, id: "resume", text: "Resume", resumeOf: "start" };
  const next = { ...started, id: "resumed", text: "*Stopped.*" };
  const job = latestJob([ask, { ...active, work: [{ ...work, status: "stopped" }] }, retry, next])!;
  expect(job.original).toBe(ask);
  expect(job.reply).toBe(next);
  expect(resumeNote(job, "")).toContain("background:tiny (stopped)");
});

it("keeps safe legacy labels and removes private arguments from old computer steps", () => {
  expect(stepLabel("Read attached/01-shot.png")).toBe("Read attached/01-shot.png");
  expect(stepLabel("Read /home/example/private")).toBe("Reading a file");
  expect(stepLabel("Request Bearer private")).toBe("Using a tool");
  expect(stepLabel("Looking through Review")).toBe("Looking through Review");
});

it("resumes with the latest checkpoint for this request only and keeps private paths out of status", () => {
  const saved = { ...started, checkpoint: { completed: "Selected opening shots", evidence: "/footage/selects.csv", next: "Check the sound" } };
  const stopped = { ...started, id: "end", status: "error" as const };
  const job = latestJob([ask, saved, { ...ask, woke: true, id: "auto" }, stopped])!;
  expect(jobStatus(job)).toContain("Selected opening shots");
  expect(jobStatus(job)).not.toContain("/footage");
  expect(resumeNote(job, "")).toContain("/footage/selects.csv");
  expect(resumeNote(job, "")).toContain("Check the sound");
  const other = latestJob([ask, saved, { ...ask, id: "new", text: "New request" }, stopped])!;
  expect(resumeNote(other, "")).not.toContain("selects.csv");
});
