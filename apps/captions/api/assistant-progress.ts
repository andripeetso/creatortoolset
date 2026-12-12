import type { AssistantMessage } from "../contracts/assistant";

/** Older computers sent the shell command, absolute path or search query as part of the step. */
export function stepLabel(step: string): string {
  if (/^(?:Command:|Bash[: ]|Shell:)/i.test(step)) return "Running a command";
  if (/^Read https?:/i.test(step)) return "Reading a page";
  if (/^Searched /i.test(step)) return "Searching";
  if (/^Looked for /i.test(step)) return "Looking for files";
  if (/(?:^|[\s"'])(?:~?\/|[a-z]:\\)|(?:bearer\s|[\r\n]|(?:token|password|secret|api[_ -]?key)\s*[:=])/i.test(step)) {
    if (/^Read /i.test(step)) return "Reading a file";
    if (/^Write /i.test(step)) return "Writing a file";
    if (/^Edit /i.test(step)) return "Editing a file";
    return "Using a tool";
  }
  return step;
}

/** An unqualified status question is answered from this chat without starting a new run. */
export const statusQuestion = (m: AssistantMessage) =>
  m.role === "user" && !m.internal && !m.woke && !m.resumeOf &&
  /^(?:status(?: update)?|progress(?: update)?|any updates?)\s*[?.!]*$/i.test(m.text.trim()) &&
  !m.files?.length && !m.images?.length && !m.pasted?.length && !m.localFiles?.length &&
  !m.clips?.length && !m.folders?.length && !m.adds?.length && !m.refs?.length && !m.quote;

/** Only the latest request can be continued. A status check doesn't replace it. */
export function latestJob(messages: AssistantMessage[]) {
  // A progress question can arrive during a pass. Exclude its local answer only.
  // Later automatic turns still belong to the same request.
  let failedCheck = false;
  const skipped = new Set<AssistantMessage>();
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role !== "user" || m.woke) continue;
    if (!statusQuestion(m)) break;
    skipped.add(m);
    const answer = messages[i + 1];
    if (answer?.role === "assistant") {
      skipped.add(answer);
      failedCheck ||= answer.status === "error";
    }
  }
  if (skipped.size) messages = messages.filter(m => !skipped.has(m));
  const end = messages.length;
  for (let i = end - 1; i >= 0; i--) {
    const ask = messages[i]!;
    if (ask.role !== "user" || ask.woke) continue;
    const replies = messages.slice(i + 1, end).filter((m) => m.role === "assistant");
    const reply = replies.at(-1);
    if (!reply || ask.internal) return;
    // Follow earlier Resume attempts back to the actual request, always moving backwards.
    let original = ask;
    let before = i;
    while (original.resumeOf) {
      const target = messages.findIndex((m) => m.id === original.resumeOf);
      if (target < 0 || target >= before) return;
      before = target - 1;
      while (before >= 0 && (messages[before]!.role !== "user" || messages[before]!.woke)) before--;
      if (before < 0) return;
      original = messages[before]!;
    }
    const work = replies.flatMap((m) => m.work ?? []);
    const history = messages.slice(before + 1, end).filter((m) => m.role === "assistant");
    const live = work.some((w) => w.status === "running") || replies.some((m) => m.status === "thinking");
    const stopped = reply.text.endsWith("*Stopped.*") || work.some((w) => w.status === "stopped");
    const failed = reply.status === "error" || work.some((w) => w.status === "failed");
    // An older app could lose a helper before saving its card. The failed check is evidence of uncertainty only.
    const unknown = failedCheck && !!reply.steps?.length && !work.length && !reply.media?.length && !reply.images?.length;
    const resumable = !live && !reply.limit && (stopped || failed || unknown) && !!(reply.checkpoint || reply.steps?.length || work.length || reply.error || ask.resumeOf);
    return { original, reply, work, stopped, failed, live, resumable, history };
  }
}

type Job = NonNullable<ReturnType<typeof latestJob>>;

const lastCheckpoint = (history: AssistantMessage[]) => [...history].reverse().find((m) => m.checkpoint)?.checkpoint;

/** Scope progress to the request. Follow-up turns can outlive the recent message window. */
export function checkpointNote(history: AssistantMessage[]): string {
  const point = lastCheckpoint(history);
  return point ? [`Last recorded milestone: ${point.completed}`, `Verify: ${point.evidence}`, `Remaining step: ${point.next}`].join("\n") : "";
}

export function jobStatus({ reply, work, stopped, failed, live, history }: Job): string {
  const step = reply.steps?.at(-1);
  const running = work.filter((w) => w.status === "running").length;
  const done = work.filter((w) => w.status === "done").length;
  const status = live ? (running ? `${running} of ${work.length} tasks still show as running.` : "The reply is still open.")
    : stopped ? "The reply or its background work stopped."
    : failed ? "The last attempt failed." : "The last reply ended.";
  const last = step ? `The last recorded step was “${stepLabel(step)}”.` : "";
  const result = reply.progress?.result ? `${reply.progress.result}.` : "";
  const point = lastCheckpoint(history);
  const milestone = point && (live || stopped || failed) ? `Last saved progress: ${stepLabel(point.completed)}.` : "";
  return [status, milestone, last, result, done ? `${done} of ${work.length} tasks reported completion.` : "",
    !live && !done ? "I can’t verify a finished result or whether work started separately is still running." : ""].filter(Boolean).join(" ");
}

/** Work cards and outputs are evidence to check, never permission to repeat a side effect. */
export function resumeNote(job: Job, attachments: string): string {
  const { original, reply, history } = job;
  const work = new Map(history.flatMap((m) => (m.work ?? []).map((w) => [w.id, w.status] as const)));
  const completed = history.map((m) => m.progress?.completed).filter(Boolean).at(-1);
  return [
    `Continue only the interrupted request below (reply ${reply.id}).`,
    original.text, attachments, jobStatus(job), checkpointNote(history),
    completed && `Last successful tool call: ${completed}.`,
    ...Array.from(work, ([id, status]) => `Recorded job ${id} (${status}).`),
    ...history.flatMap((m) => [...(m.media ?? []), ...(m.images ?? [])].map((item) => `Check existing output ${item.id}.`)),
    "Check the jobs, files and deliveries that already exist before acting. Reattach to any live job. Verify each output and continue only the missing steps. Never repeat a completed render, upload or delivery. If the state cannot be verified, explain what is unknown before attempting it again.",
  ].filter(Boolean).join("\n");
}
