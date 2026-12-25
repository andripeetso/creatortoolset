import { openAsBlob } from "node:fs";
import type { Trial } from "../../../contracts/publish";
import { META_VERSION } from "../instagram/graph";
import type { StoredAccount } from "./store";

/**
 * One video to one Instagram account or Facebook Page as a Reel, through Meta's own API.
 * Endpoints checked 2026-12-24 (Graph v27.0): Instagram content publishing (container, wait, media_publish) and the
 * Page video_reels phases. The login must carry instagram_content_publish / pages_manage_posts.
 */

const META = `https://graph.facebook.com/${META_VERSION}`;
/** Test seam: how often Meta is asked whether the video is ready, and how many times. */
export const PACE = { pollMs: 15_000, tries: 80 };

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec => (v && typeof v === "object" ? (v as Rec) : {});
const str = (v: unknown) => (typeof v === "string" ? v : "");
const pause = () => new Promise((r) => setTimeout(r, PACE.pollMs));

export interface ReelJob {
  account: Pick<StoredAccount, "platform" | "platformId" | "handle" | "token">;
  caption: string;
  trial?: Trial;
  /** An address Meta can fetch the file from, when this server has one. */
  url?: string;
  /** The file on this server's disk. */
  file: () => Promise<string>;
  /** Called right before the one step that makes the post public. */
  posting: () => void;
}

async function meta(job: ReelJob, url: string, init?: RequestInit, timeout = 60_000): Promise<Rec> {
  const res = await fetch(url, { ...init, headers: { Authorization: `OAuth ${job.account.token}`, ...init?.headers }, signal: AbortSignal.timeout(timeout) });
  const body = rec(await res.json().catch(() => null));
  if (res.ok && !body.error && !body.debug_info) return body;
  const e = rec(body.error);
  const code = Number(e.code);
  const said = str(e.error_user_msg) || str(e.message) || str(rec(body.debug_info).message) || `HTTP ${res.status}`;
  if (code === 190) throw new Error(`The sign-in for @${job.account.handle} expired. Sign in again in Settings → Social accounts.`);
  if (code === 10 || (code >= 200 && code < 300)) throw new Error(`The sign-in for @${job.account.handle} doesn't allow publishing. Sign in again in Settings → Social accounts and allow it. Meta said: ${said}`);
  throw new Error(said);
}
const post = (job: ReelJob, path: string, body: Rec) =>
  meta(job, `${META}/${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

async function upload(job: ReelJob, to: string): Promise<void> {
  // the token goes along: only ever to Meta's own upload host
  if (new URL(to).origin !== "https://rupload.facebook.com") throw new Error("Meta gave an unknown upload address");
  const body = await openAsBlob(await job.file());
  await meta(job, to, { method: "POST", headers: { offset: "0", file_size: String(body.size), "Content-Type": "application/octet-stream" }, body }, 30 * 60_000);
}

async function instagram(job: ReelJob): Promise<string | undefined> {
  // Meta's upload guide doesn't list trial_params: a trial sent that way could go out to every follower
  if (job.trial && !job.url) throw new Error("Trial reels need a server with a public https address: Instagram fetches the video from it.");
  const made = await post(job, `${job.account.platformId}/media`, {
    media_type: "REELS",
    caption: job.caption,
    ...(job.trial ? { trial_params: { graduation_strategy: job.trial === "auto" ? "SS_PERFORMANCE" : "MANUAL" } } : { share_to_feed: true }),
    ...(job.url ? { video_url: job.url } : { upload_type: "resumable" }),
  });
  const id = str(made.id);
  if (!id) throw new Error("Instagram didn't accept the video");
  if (!job.url) await upload(job, str(made.uri));
  const status = () => meta(job, `${META}/${id}?fields=status_code,status`);
  for (let n = 0; ; n++) {
    const s = await status();
    if (s.status_code === "FINISHED") break;
    if (s.status_code === "ERROR" || s.status_code === "EXPIRED") throw new Error(`Instagram couldn't process the video. ${str(s.status)}`.trim());
    if (n >= PACE.tries) throw new Error("Instagram took too long to process the video. Nothing was posted.");
    await pause();
  }
  job.posting();
  let media = "";
  try {
    media = str((await post(job, `${job.account.platformId}/media_publish`, { creation_id: id })).id);
  } catch (e) {
    // a lost answer is not a failed post: the container says whether it went out
    if ((await status().catch(() => ({}) as Rec)).status_code !== "PUBLISHED") throw e;
  }
  if (!media) return undefined;
  return str((await meta(job, `${META}/${media}?fields=permalink`).catch(() => ({}) as Rec)).permalink) || undefined;
}

async function facebook(job: ReelJob): Promise<string> {
  const reels = `${job.account.platformId}/video_reels`;
  const start = await post(job, reels, { upload_phase: "start" });
  const id = str(start.video_id);
  if (!id) throw new Error("Facebook didn't accept the video");
  await upload(job, str(start.upload_url));
  job.posting();
  await post(job, reels, { upload_phase: "finish", video_id: id, video_state: "PUBLISHED", description: job.caption });
  for (let n = 0; n < PACE.tries; n++) {
    const s = rec((await meta(job, `${META}/${id}?fields=status`).catch(() => ({}) as Rec)).status);
    const phases = [s.uploading_phase, s.processing_phase, s.publishing_phase].map(rec);
    const bad = phases.find((p) => p.status === "error" || p.error);
    if (bad || s.video_status === "error" || s.video_status === "upload_failed") throw new Error(str(rec(bad?.error).message) || "Facebook couldn't process the video");
    if (/^completed?$/.test(str(phases[2]!.status))) return `https://www.facebook.com/reel/${id}`;
    await pause();
  }
  throw new Error("Facebook is still processing the video. Check the Page before publishing it again.");
}

/** Publishes it and answers with the post's link, when the platform gives one. */
export const publishReel = (job: ReelJob): Promise<string | undefined> => (job.account.platform === "facebook" ? facebook(job) : instagram(job));
