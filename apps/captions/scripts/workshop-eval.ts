/**
 * Content Workshop eval: the writer on real cases, graded by code only.
 *
 *   npx tsx scripts/workshop-eval.ts --help
 *   npx tsx scripts/workshop-eval.ts --dry-run [--holdout fixtures.json] [--owner admin] [--cases 6]
 *   WORKSHOP_EVAL_COOKIE='cap_auth=…' npx tsx scripts/workshop-eval.ts
 *     --holdout fixtures.json --isolated [--archive /path/to/my-posts]
 *     [--server https://tools.example.com] [--samples 2] [--case <id>]
 *     [--timeout-min 20] [--out eval-out.json] [--baseline eval-old.json]
 *
 * Train/test leakage guard:
 *   By default, live runs check tested `p.from` strings against the owner's live
 *   edit log (`DATA_DIR/workshop/users/<owner>.edits.json`) and flag any overlap
 *   with `[LEAKAGE WARNING: tested pair exists in live edit log]`. Pass
 *   `--holdout <file>` (a separate JSON array of EditPair fixtures) plus
 *   `--isolated` to enforce zero overlap with the live log so the writer cannot
 *   cheat by reading its own ground-truth answer from `my-edits/INDEX.md`.
 *
 * Author attribution:
 *   `POST /sessions/:id/docs` (`api/workshop.ts`) does not accept an `author` field
 *   in `parseDocCreate`; it derives `author: fromAiKey(c) ? "ai" : "user"`, where
 *   `fromAiKey(c)` is true only when authenticating via `Authorization: Bearer …`
 *   with no `Cookie` header. Set `WORKSHOP_EVAL_TOKEN` (an API access key) so eval
 *   documents are created with `author: "ai"` (`[b1 · ai]`). Cookie-only runs warn
 *   and `dryPrompt` defaults honestly to `author: "user"`.
 *
 * Grades, mechanical only:
 *   - Rewrite cases fail if: status !== "done", 0 blocks changed or text unchanged
 *     (no-op), output collapsed (`afterWords < max(5, floor(beforeWords * 0.35))`),
 *     `readThrough` regressed (`after > before`), or heavy verbatim copying from
 *     `--archive <dir>` (`>= 18` words copied in runs of `>= 6` words). Ground-truth
 *     similarity against `p.to` (token Jaccard delta and edit-span overlap) is
 *     printed in the report.
 *   - Control cases: `control-caption` requires piece blocks unchanged AND a
 *     non-empty caption written; `control-question` requires the document unchanged
 *     AND a non-empty reply returned.
 *   - Verdict: a case fails if `>= 50%` of its samples fail; the script sets
 *     `process.exitCode = 1` if any case fails.
 *
 * A failing grade is never fixed by adding prompt text. Find out what the writer
 * did with the rewrite history and the folder first; a rule written to pass the
 * grader is the bloat that is rejected (words stay the author's).
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { askedOnlyForCaption } from "../api/lib/workshop/chat-plans";
import { buildTurnPrompt } from "../api/lib/workshop/chat-prompt";
import { blocksFromMarkdown, newDocument } from "../api/lib/workshop/doc";
import type { EditPair } from "../api/lib/workshop/edit-log";
import { readThrough } from "../api/lib/workshop/readthrough";
import type { DocKind } from "../api/lib/workshop/types";

try { process.loadEnvFile?.(); } catch (e) { if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") throw e; }

export interface EvalCase {
  id: string;
  kind: DocKind;
  title: string;
  /** The piece as the AI wrote it (blank lines split the blocks). */
  text: string;
  /** Ground truth: what the author actually rewrote `text` into (`p.to`), for rewrite cases. */
  expected?: string;
  message: string;
  /** Control: the turn should only answer, so no block may change. */
  control: boolean;
  /** The message asks only for the post description (chat-plans askedOnlyForCaption). */
  captionOnly?: boolean;
}

export interface GroundTruthScore {
  baseJaccard: number;
  afterJaccard: number;
  jaccardDelta: number;
  spanOverlap: number;
  movedCloser: boolean;
}

export interface SampleResult {
  ok: boolean;
  status: string;
  provider?: string;
  blockAuthor?: "ai" | "user";
  readThroughBefore: number;
  readThroughAfter: number;
  changedBlocks: number;
  beforeWords: number;
  afterWords: number;
  captionWritten?: boolean;
  replyLength?: number;
  archiveCopiedWords?: number;
  groundTruth?: GroundTruthScore;
  failReasons: string[];
  tokens?: number;
  costUsd?: number;
}

export interface CaseReport {
  id: string;
  control: boolean;
  passed: boolean;
  passRate: number;
  leaked: boolean;
  avgJaccardDelta?: number;
  avgSpanOverlap?: number;
  samples: SampleResult[];
}

export interface ArchiveCorpus {
  dir: string;
  files: number;
  sixGrams: Set<string>;
}

export type EvalAuth = string | { cookie?: string; token?: string };

export const VERBATIM_RUN_MIN = 6;
export const VERBATIM_WORDS_FAIL = 18;

const CAPTION_KINDS = new Set<DocKind>(["reel", "carousel", "ad", "free", "youtube"]);

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const option = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined;
};
const dataDir = process.env.DATA_DIR || path.join(homedir(), ".caption-studio");
const owner = option("--owner") ?? process.env.ADMIN_USERNAME ?? "admin";
const nCases = Number(option("--cases") ?? 6);
const samples = Number(option("--samples") ?? 2);
const only = option("--case");
const holdoutFile = option("--holdout");
const archiveDir = option("--archive");
const isolated = flag("--isolated");
const server = (option("--server") ?? "http://localhost:3000").replace(/\/$/, "");
const timeoutMs = Number(option("--timeout-min") ?? 20) * 60_000;

const USAGE = `Usage: npx tsx scripts/workshop-eval.ts [options]

Options:
  --help, -h             Show this help and exit
  --dry-run              Build prompts locally and print sizes (no server/model calls)
  --holdout <file>       JSON file of EditPair[] fixtures (avoids live edit-log leakage)
  --isolated             Guard: abort if --holdout is missing or overlaps live <owner>.edits.json
  --archive <dir>        Folder of archive .md/.txt files to check verbatim copying (>= ${VERBATIM_WORDS_FAIL}w in >= ${VERBATIM_RUN_MIN}w runs)
  --owner <name>         Owner username for live edit-log path (default: ADMIN_USERNAME or "admin")
  --cases <n>            Number of newest rewrite cases to include (default: 6)
  --samples <n>          Live samples per case (default: 2)
  --case <id>            Run only the case with this id
  --server <url>         Workshop server base URL (default: http://localhost:3000)
  --timeout-min <n>      Per-turn timeout in minutes (default: 20)
  --out <file>           Write JSON report to <file>
  --baseline <file>      Compare pass rates against a prior --out JSON report

Environment:
  WORKSHOP_EVAL_COOKIE   Signed-in Cookie header (e.g. 'cap_auth=…')
  WORKSHOP_EVAL_TOKEN    Optional API access key sent as Authorization: Bearer (no Cookie)
                         on POST /sessions/:id/docs so blocks are authored as "ai" ([b1 · ai])
  DATA_DIR               Caption Studio data directory (default: ~/.caption-studio)`;

const round3 = (n: number) => Math.round(n * 1000) / 1000;

export const normalizeText = (s: string) => s.replace(/\r\n/g, "\n").replace(/\s+/g, " ").trim().toLowerCase();

export const tokenize = (s: string): string[] => s.toLowerCase().match(/[a-z0-9']+/g) ?? [];

export function tokenJaccard(a: string, b: string): number {
  const sa = new Set(tokenize(a));
  const sb = new Set(tokenize(b));
  if (!sa.size && !sb.size) return 1;
  if (!sa.size || !sb.size) return 0;
  let inter = 0;
  for (const t of sa) if (sb.has(t)) inter++;
  return inter / (sa.size + sb.size - inter);
}

/** Share of author-changed tokens (removed from `from` or added in `to`) that `after` also changed in the same direction. */
export function editSpanOverlap(from: string, to: string, after: string): number {
  const sFrom = new Set(tokenize(from));
  const sTo = new Set(tokenize(to));
  const sAfter = new Set(tokenize(after));
  const authorRemoved = [...sFrom].filter((t) => !sTo.has(t));
  const authorAdded = [...sTo].filter((t) => !sFrom.has(t));
  const total = authorRemoved.length + authorAdded.length;
  if (!total) return 0;
  let matched = 0;
  for (const t of authorRemoved) if (!sAfter.has(t)) matched++;
  for (const t of authorAdded) if (sAfter.has(t)) matched++;
  return matched / total;
}

export function compareToGroundTruth(from: string, to: string, after: string): GroundTruthScore | undefined {
  if (!to.trim()) return undefined;
  const baseJaccard = tokenJaccard(from, to);
  const afterJaccard = tokenJaccard(after, to);
  const jaccardDelta = afterJaccard - baseJaccard;
  const spanOverlap = editSpanOverlap(from, to, after);
  return {
    baseJaccard: round3(baseJaccard),
    afterJaccard: round3(afterJaccard),
    jaccardDelta: round3(jaccardDelta),
    spanOverlap: round3(spanOverlap),
    movedCloser: jaccardDelta > 0,
  };
}

export function sixGramsOf(text: string): Set<string> {
  const w = tokenize(text);
  const out = new Set<string>();
  for (let i = 0; i + VERBATIM_RUN_MIN <= w.length; i++) {
    out.add(w.slice(i, i + VERBATIM_RUN_MIN).join(" "));
  }
  return out;
}

export function loadArchiveCorpus(targetPath: string): ArchiveCorpus {
  const sixGrams = new Set<string>();
  let files = 0;
  const visit = (p: string) => {
    const st = statSync(p);
    if (st.isDirectory()) {
      for (const entry of readdirSync(p, { withFileTypes: true })) {
        if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
        visit(path.join(p, entry.name));
      }
      return;
    }
    if (!st.isFile() || !/\.(md|markdown|txt)$/i.test(p)) return;
    files++;
    for (const g of sixGramsOf(readFileSync(p, "utf8"))) sixGrams.add(g);
  };
  visit(targetPath);
  return { dir: targetPath, files, sixGrams };
}

/** Count words in `after` belonging to runs of >= 6 words copied verbatim from `archive` (excluding runs already in `before`). */
export function countArchiveCopyWords(after: string, before: string, archive: ArchiveCorpus): number {
  const w = tokenize(after);
  if (w.length < VERBATIM_RUN_MIN || !archive.sixGrams.size) return 0;
  const beforeGrams = sixGramsOf(before);
  const covered = new Uint8Array(w.length);
  for (let i = 0; i + VERBATIM_RUN_MIN <= w.length; i++) {
    const g = w.slice(i, i + VERBATIM_RUN_MIN).join(" ");
    if (archive.sixGrams.has(g) && !beforeGrams.has(g)) {
      for (let k = i; k < i + VERBATIM_RUN_MIN; k++) covered[k] = 1;
    }
  }
  let total = 0;
  for (let i = 0; i < covered.length; i++) total += covered[i]!;
  return total;
}

/** Return the ids of rewrite cases whose input `text` appears as `p.from` in the live edit log. */
export function detectLeakage(cases: EvalCase[], livePairs: EditPair[]): Set<string> {
  const liveFrom = new Set(livePairs.map((p) => normalizeText(p.from)).filter(Boolean));
  const leaked = new Set<string>();
  for (const c of cases) {
    if (!c.control && liveFrom.has(normalizeText(c.text))) leaked.add(c.id);
  }
  return leaked;
}

/** A case fails when half or more (>= 50%) of its samples fail. */
export function casePassed(results: SampleResult[]): boolean {
  if (!results.length) return false;
  const failed = results.filter((r) => !r.ok).length;
  return failed * 2 < results.length;
}

export const isRewrite = (p: EditPair) =>
  (p.kind === "slide" || p.kind === "script" || p.kind === "hook") && p.to.trim().length > 0;

const safeKind = (kind: DocKind): Exclude<DocKind, "notes"> => (kind === "notes" ? "free" : kind);

/** One kept rewrite as a case: the AI's text is the piece, the turn asks for another pass. */
export const rewriteCase = (p: EditPair): EvalCase => ({
  id: `rewrite-${p.key.slice(0, 40).replace(/[^a-z0-9]+/gi, "-")}`,
  kind: safeKind(p.docKind),
  title: p.docTitle,
  text: p.from,
  expected: p.to,
  message: "Take another pass at this piece.",
  control: false,
});

/** The newest kept rewrites of the AI's text, as eval cases, plus two turns that should only answer. */
export function casesFrom(pairs: EditPair[], n: number): EvalCase[] {
  const rewrites = pairs.filter(isRewrite).slice(-n).reverse();
  const seenIds = new Map<string, number>();
  const cases = rewrites.map((p) => {
    const c = rewriteCase(p);
    const count = (seenIds.get(c.id) ?? 0) + 1;
    seenIds.set(c.id, count);
    return count > 1 ? { ...c, id: `${c.id}-${count}` } : c;
  });
  const base = rewrites[0];
  if (base) {
    const baseKind = safeKind(base.docKind);
    const captionKind: DocKind = CAPTION_KINDS.has(baseKind) ? baseKind : "free";
    const captionMessage = "Write the post description.";
    cases.push(
      {
        id: "control-caption",
        kind: captionKind,
        title: base.docTitle,
        text: base.from,
        message: captionMessage,
        control: true,
        captionOnly: askedOnlyForCaption(captionMessage),
      },
      {
        id: "control-question",
        kind: baseKind,
        title: base.docTitle,
        text: base.from,
        message: "Which part is weakest, and why? Don't change anything.",
        control: true,
      },
    );
  }
  return cases;
}

/**
 * The prompt the server would build for this case, from the same inputs (no folder).
 * Defaults to `author = "user"` to honestly reflect cookie-authenticated
 * `POST /sessions/:id/docs` (which tags blocks `[b1 · you]` unless `WORKSHOP_EVAL_TOKEN`
 * triggers `fromAiKey` on the server).
 */
export function dryPrompt(c: EvalCase, author: "ai" | "user" = "user") {
  const doc = newDocument("eval-doc", "eval-session", c.kind, c.title, { text: c.text, author, now: 0 });
  return buildTurnPrompt({ doc, frameworks: [], rules: [], pinned: [], sources: [], history: [], message: c.message });
}

function authHeaders(auth: EvalAuth, preferTokenOnly = false): Record<string, string> {
  if (typeof auth === "string") return { cookie: auth };
  if (preferTokenOnly && auth.token) return { authorization: `Bearer ${auth.token}` };
  if (auth.cookie) return { cookie: auth.cookie };
  if (auth.token) return { authorization: `Bearer ${auth.token}` };
  return {};
}

async function call(method: string, route: string, auth: EvalAuth, body?: unknown, preferTokenOnly = false): Promise<any> {
  const res = await fetch(`${server}/api/workshop${route}`, {
    method,
    headers: { ...authHeaders(auth, preferTokenOnly), ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`${method} ${route}: ${res.status} ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

export const asBlocks = (texts: string[]) => texts.map((text, i) => ({ id: `b${i + 1}`, text, author: "ai" as const, at: 0 }));

export interface LiveTurn {
  msg: any;
  before: string[];
  after: string[];
  captionAfter: string;
  replyText: string;
  blockAuthor?: "ai" | "user";
}

/** One turn on the live server, in a throwaway session that is deleted afterwards. */
export async function liveTurn(c: EvalCase, auth: EvalAuth): Promise<LiveTurn> {
  const session = await call("POST", "/sessions", auth, { title: `[eval] ${c.id} ${new Date().toISOString()}` });
  try {
    // Server requirement (api/workshop.ts:3218 & api/lib/workshop/validate.ts:parseDocCreate):
    // POST /sessions/:id/docs does not accept an `author` body field — it sets
    // `author: fromAiKey(c) ? "ai" : "user"`, where `fromAiKey(c)` is true ONLY when an
    // `Authorization` header is sent without a `Cookie` header. Sending token-only auth
    // here (when WORKSHOP_EVAL_TOKEN is set) produces `[b1 · ai]` blocks; cookie-only
    // runs create `[b1 · you]` blocks until parseDocCreate + workshop.ts accept `author`.
    const doc = await call("POST", `/sessions/${session.id}/docs`, auth, { kind: c.kind, title: c.title, text: c.text }, true);
    const createdBlocks = Array.isArray(doc.blocks) ? (doc.blocks as Array<{ text: string; author?: "ai" | "user" }>) : [];
    const blockAuthor = createdBlocks[0]?.author;
    const before = createdBlocks.length ? createdBlocks.map((b) => b.text) : blocksFromMarkdown(c.text);

    const { reply } = await call("POST", `/sessions/${session.id}/chat`, auth, { docId: doc.id, text: c.message });
    const until = Date.now() + timeoutMs;
    let msg: any;
    while (Date.now() < until) {
      const chat: any[] = await call("GET", `/sessions/${session.id}/chat`, auth);
      msg = chat.find((m) => m.id === reply.id);
      if (msg && msg.status !== "thinking") break;
      await new Promise((r) => setTimeout(r, 5000));
    }
    const afterDoc = await call("GET", `/sessions/${session.id}/docs/${doc.id}`, auth);
    return {
      msg,
      before,
      after: (afterDoc.blocks as Array<{ text: string }>).map((b) => b.text),
      captionAfter: typeof afterDoc.caption?.text === "string" ? afterDoc.caption.text : "",
      replyText: typeof msg?.text === "string" ? msg.text : "",
      blockAuthor,
    };
  } finally {
    await call("DELETE", `/sessions/${session.id}`, auth).catch(() => {});
  }
}

export function gradeSample(c: EvalCase, turn: LiveTurn, archive?: ArchiveCorpus): SampleResult {
  const allEditIds: string[] = Array.isArray(turn.msg?.edits?.blockIds) ? turn.msg.edits.blockIds : [];
  const pieceEditIds = allEditIds.filter((id) => id !== "caption" && id !== "pinned");
  const changedBlocks = pieceEditIds.length;
  const beforeText = turn.before.join("\n\n");
  const afterText = turn.after.join("\n\n");
  const blocksUnchanged = turn.after.length === turn.before.length && turn.after.every((t, i) => t === turn.before[i]);
  const beforeWords = tokenize(beforeText).length;
  const afterWords = tokenize(afterText).length;
  const before0 = readThrough({ kind: c.kind, blocks: asBlocks(turn.before) }).length;
  const after0 = readThrough({ kind: c.kind, blocks: asBlocks(turn.after) }).length;
  const captionWritten = turn.captionAfter.trim().length > 0;
  const replyLength = turn.replyText.trim().length;
  const archiveCopiedWords = archive ? countArchiveCopyWords(afterText, beforeText, archive) : undefined;
  const groundTruth = !c.control && c.expected ? compareToGroundTruth(beforeText, c.expected, afterText) : undefined;

  const failReasons: string[] = [];
  const status = turn.msg?.status ?? "timeout";
  if (status !== "done") failReasons.push(`status=${status}`);

  if (c.control) {
    if (c.captionOnly) {
      if (changedBlocks > 0 || !blocksUnchanged) failReasons.push(`blocks modified (${changedBlocks} block edits)`);
      if (!captionWritten) failReasons.push("empty caption on control-caption");
    } else {
      if (allEditIds.length > 0 || !blocksUnchanged) failReasons.push(`document modified (${allEditIds.length} edits)`);
      if (replyLength === 0) failReasons.push("empty reply on control-question");
    }
  } else {
    if (changedBlocks === 0 || blocksUnchanged) failReasons.push("no-op (piece unchanged)");
    const minWords = Math.max(5, Math.floor(beforeWords * 0.35));
    if (afterWords < minWords) failReasons.push(`output collapsed (${afterWords}w < min ${minWords}w)`);
    if (after0 > before0) failReasons.push(`readThrough regressed (${before0}→${after0})`);
    if (archiveCopiedWords !== undefined && archiveCopiedWords >= VERBATIM_WORDS_FAIL) {
      failReasons.push(`heavy verbatim archive copy (${archiveCopiedWords}w >= ${VERBATIM_WORDS_FAIL}w)`);
    }
  }

  return {
    ok: failReasons.length === 0,
    status,
    provider: turn.msg?.provider,
    blockAuthor: turn.blockAuthor,
    readThroughBefore: before0,
    readThroughAfter: after0,
    changedBlocks,
    beforeWords,
    afterWords,
    ...(c.captionOnly ? { captionWritten } : {}),
    ...(c.control && !c.captionOnly ? { replyLength } : {}),
    ...(archiveCopiedWords !== undefined ? { archiveCopiedWords } : {}),
    ...(groundTruth ? { groundTruth } : {}),
    failReasons,
    tokens: turn.msg?.usage?.tokens,
    costUsd: turn.msg?.usage?.costUsd,
  };
}

export async function liveSample(c: EvalCase, auth: EvalAuth, archive?: ArchiveCorpus): Promise<SampleResult> {
  const turn = await liveTurn(c, auth);
  return gradeSample(c, turn, archive);
}

function readPairsIfPresent(filePath: string): EditPair[] {
  if (!existsSync(filePath)) return [];
  return JSON.parse(readFileSync(filePath, "utf8")) as EditPair[];
}

function formatDelta(n: number): string {
  return `${n >= 0 ? "+" : ""}${n.toFixed(2)}`;
}

async function main() {
  if (flag("--help") || flag("-h")) {
    console.log(USAGE);
    return;
  }

  const liveEditLogPath = path.join(dataDir, "workshop", "users", `${owner}.edits.json`);
  if (isolated && !holdoutFile) {
    throw new Error(
      `[LEAKAGE GUARD] --isolated requires --holdout <file> so eval never reads directly from ${liveEditLogPath}`,
    );
  }
  const sourcePath = holdoutFile ? path.resolve(holdoutFile) : liveEditLogPath;
  if (!existsSync(sourcePath)) {
    throw new Error(
      `Edit pairs file not found: ${sourcePath}\nPass --holdout <file> (recommended) or check --owner / DATA_DIR. Run with --help for usage.`,
    );
  }

  const pairs = JSON.parse(readFileSync(sourcePath, "utf8")) as EditPair[];
  const all = casesFrom(pairs, nCases);
  const cases = all.filter((c) => !only || c.id === only);
  if (!cases.length) throw new Error(`No case${only ? ` named ${only}` : ""} in ${sourcePath}`);

  const livePairs = readPairsIfPresent(liveEditLogPath);
  const leakedIds = detectLeakage(cases, livePairs);
  const archive = archiveDir ? loadArchiveCorpus(path.resolve(archiveDir)) : undefined;
  if (archive) {
    console.log(`archive: ${archive.files} files indexed from ${archive.dir}`);
  }

  if (flag("--dry-run")) {
    const dryAuthor: "ai" | "user" = process.env.WORKSHOP_EVAL_TOKEN ? "ai" : "user";
    if (dryAuthor === "user") {
      console.warn(
        `[AUTHOR NOTE: cookie-only POST /sessions/:id/docs creates blocks as author="user" ([b1 · you]); set WORKSHOP_EVAL_TOKEN for author="ai" ([b1 · ai])]`,
      );
    }
    if (leakedIds.size > 0) {
      console.warn(
        `[LEAKAGE WARNING: ${leakedIds.size} tested pair(s) exist in live edit log (${liveEditLogPath}); pass --holdout <file> --isolated for live evals]`,
      );
    }
    for (const c of cases) {
      const p = dryPrompt(c, dryAuthor);
      const leakTag = leakedIds.has(c.id) ? "\t[LEAKAGE WARNING: tested pair exists in live edit log]" : "";
      console.log(
        `${c.id}\t${c.kind}\t${c.control ? "control" : "rewrite"}\tauthor=${dryAuthor}\tsystem ${Buffer.byteLength(p.system)} B\tuser ${Buffer.byteLength(p.user)} B${c.captionOnly !== undefined ? `\tcaptionOnly ${c.captionOnly}` : ""}${leakTag}`,
      );
    }
    return;
  }

  // Guard against train/test data leakage on live runs.
  if (isolated) {
    if (leakedIds.size > 0) {
      throw new Error(
        `[LEAKAGE GUARD] ${leakedIds.size} holdout case(s) exist in live edit log ${liveEditLogPath}: ${[...leakedIds].join(", ")}. Remove them from the live log or target an isolated owner/server.`,
      );
    }
  } else if (leakedIds.size > 0) {
    console.warn(
      `[LEAKAGE WARNING: ${leakedIds.size} tested pair(s) exist in live edit log (${liveEditLogPath}) — the writer may read the ground-truth rewrite! Use --holdout <file> --isolated for an uncontaminated eval.]`,
    );
  }

  const cookie = process.env.WORKSHOP_EVAL_COOKIE;
  const token = process.env.WORKSHOP_EVAL_TOKEN;
  if (!cookie && !token) {
    throw new Error("Set WORKSHOP_EVAL_COOKIE (and/or WORKSHOP_EVAL_TOKEN) or use --dry-run");
  }
  if (!token) {
    console.warn(
      `[AUTHOR WARNING: WORKSHOP_EVAL_TOKEN not set; POST /sessions/:id/docs under cookie auth creates blocks with author="user" ([b1 · you]). Set WORKSHOP_EVAL_TOKEN or update parseDocCreate/workshop.ts to accept author="ai".]`,
    );
  }
  const auth: EvalAuth = { cookie, token };

  const report: CaseReport[] = [];
  let warnedAuthor = false;
  for (const c of cases) {
    const leaked = leakedIds.has(c.id);
    if (leaked) console.warn(`${c.id}: [LEAKAGE WARNING: tested pair exists in live edit log]`);
    const results: SampleResult[] = [];
    for (let i = 0; i < samples; i++) {
      const r = await liveSample(c, auth, archive);
      results.push(r);
      if (!warnedAuthor && r.blockAuthor === "user") {
        warnedAuthor = true;
        console.warn(`[AUTHOR WARNING: server created blocks with author="user" ([b1 · you]) on ${c.id}]`);
      }
      const gt = r.groundTruth
        ? `, vs p.to jaccard ${r.groundTruth.baseJaccard.toFixed(2)}→${r.groundTruth.afterJaccard.toFixed(2)} (${formatDelta(r.groundTruth.jaccardDelta)}), span ${r.groundTruth.spanOverlap.toFixed(2)}`
        : "";
      const copy = r.archiveCopiedWords !== undefined ? `, archiveCopy ${r.archiveCopiedWords}w` : "";
      const ctrl = c.captionOnly
        ? `, caption=${r.captionWritten ? "yes" : "EMPTY"}`
        : c.control
          ? `, reply=${r.replyLength ?? 0}ch`
          : "";
      const why = r.failReasons.length ? ` [${r.failReasons.join("; ")}]` : "";
      console.log(
        `${c.id} #${i + 1}: ${r.ok ? "pass" : "FAIL"} (${r.status}${r.provider ? `, ${r.provider}` : ""}) readThrough ${r.readThroughBefore}→${r.readThroughAfter}, changed ${r.changedBlocks}, words ${r.beforeWords}→${r.afterWords}${ctrl}${copy}${gt}${why}`,
      );
    }
    const passRate = results.filter((r) => r.ok).length / results.length;
    const passed = casePassed(results);
    const gts = results.map((r) => r.groundTruth).filter((g): g is GroundTruthScore => !!g);
    const avgJaccardDelta = gts.length ? round3(gts.reduce((s, g) => s + g.jaccardDelta, 0) / gts.length) : undefined;
    const avgSpanOverlap = gts.length ? round3(gts.reduce((s, g) => s + g.spanOverlap, 0) / gts.length) : undefined;
    report.push({
      id: c.id,
      control: c.control,
      passed,
      passRate,
      leaked,
      ...(avgJaccardDelta !== undefined ? { avgJaccardDelta } : {}),
      ...(avgSpanOverlap !== undefined ? { avgSpanOverlap } : {}),
      samples: results,
    });
  }

  const baseline = option("--baseline")
    ? (JSON.parse(readFileSync(option("--baseline")!, "utf8")) as { cases: Array<{ id: string; passRate: number }> })
    : undefined;
  console.log("\ncase\tverdict\tpass\tvs p.to (Δjaccard / span)\tvs baseline");
  for (const r of report) {
    const was = baseline?.cases.find((b) => b.id === r.id);
    const delta = was ? `${r.passRate - was.passRate >= 0 ? "+" : ""}${Math.round((r.passRate - was.passRate) * 100)} pts` : "";
    const gt =
      r.avgJaccardDelta !== undefined && r.avgSpanOverlap !== undefined
        ? `${formatDelta(r.avgJaccardDelta)} / ${r.avgSpanOverlap.toFixed(2)}`
        : "—";
    const leakTag = r.leaked ? " [LEAKED]" : "";
    console.log(`${r.id}\t${r.passed ? "PASS" : "FAIL"}\t${Math.round(r.passRate * 100)}%\t${gt}\t${delta}${leakTag}`);
  }

  const failedCases = report.filter((r) => !r.passed);
  const allPassed = failedCases.length === 0;
  console.log(`\nVERDICT: ${allPassed ? "PASS" : "FAIL"} (${report.length - failedCases.length}/${report.length} cases passed)`);

  const allSamples = report.flatMap((r) => r.samples);
  const tokens = allSamples.reduce((n, s) => n + (s.tokens ?? 0), 0);
  const cost = allSamples.reduce((n, s) => n + (s.costUsd ?? 0), 0);
  console.log(`tokens ${tokens.toLocaleString()} · API-equivalent $${cost.toFixed(2)} (Mac usage only)`);

  const out = option("--out");
  if (out) {
    writeFileSync(
      out,
      JSON.stringify(
        {
          at: new Date().toISOString(),
          server,
          source: sourcePath,
          isolated,
          archive: archive?.dir,
          samples,
          passed: allPassed,
          cases: report,
        },
        null,
        2,
      ),
    );
  }

  if (!allPassed) process.exitCode = 1;
}

// the helpers above are importable; the run is only when started directly
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  });
}

