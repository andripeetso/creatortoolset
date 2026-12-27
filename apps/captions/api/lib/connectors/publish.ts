import { openAsBlob } from "node:fs";
import { shortTitle, type Trial } from "../../../contracts/publish";
import { META_VERSION } from "../instagram/graph";
import type { StoredAccount } from "./store";

/**
 * One video to one Instagram account or Facebook Page as a Reel, or to YouTube as a Short.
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

/** The public request was sent, but the platform hasn't confirmed whether it succeeded. */
export class UnconfirmedPost extends Error {}
/** Meta explicitly refused the request. A network error or unreadable reply is different. */
class Rejected extends Error {}
type Published = { mediaId?: string; url?: string; warning?: string };

export interface ReelJob {
  account: Pick<StoredAccount, "platform" | "platformId" | "handle" | "token">;
  caption: string;
  label?: string;
  type?: string;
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
  if (res.ok && !body.error && !body.debug_info && body.success !== false) return body;
  const e = rec(body.error);
  const code = Number(e.code);
  const said = str(e.error_user_msg) || str(e.message) || str(rec(body.debug_info).message) || (res.ok ? "Meta rejected the request" : `HTTP ${res.status}`);
  if (code === 190) throw new Rejected(`The sign-in for @${job.account.handle} expired. Sign in again in Settings → Social accounts.`);
  if (code === 10 || (code >= 200 && code < 300)) throw new Rejected(`The sign-in for @${job.account.handle} doesn't allow publishing. Sign in again in Settings → Social accounts and allow it. Meta said: ${said}`);
  if (res.status >= 500 || res.status === 408 || e.is_transient) throw new Error(said);
  throw new Rejected(said);
}
const post = (job: ReelJob, path: string, body: Rec) =>
  meta(job, `${META}/${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

async function upload(job: ReelJob, to: string): Promise<void> {
  // the token goes along: only ever to Meta's own upload host
  if (new URL(to).origin !== "https://rupload.facebook.com") throw new Error("Meta gave an unknown upload address");
  const body = await openAsBlob(await job.file());
  await meta(job, to, { method: "POST", headers: { offset: "0", file_size: String(body.size), "Content-Type": "application/octet-stream" }, body }, 30 * 60_000);
}

async function instagram(job: ReelJob): Promise<Published> {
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
    if (s.status_code === "PUBLISHED") return {};
    if (s.status_code === "FINISHED") break;
    if (s.status_code === "ERROR" || s.status_code === "EXPIRED") throw new Error(`Instagram couldn't process the video. ${str(s.status)}`.trim());
    if (n >= PACE.tries) throw new Error("Instagram took too long to process the video. Nothing was posted.");
    await pause();
  }
  job.posting();
  let result: Rec = {};
  try {
    result = await post(job, `${job.account.platformId}/media_publish`, { creation_id: id });
  } catch (e) {
    if (e instanceof Rejected) throw e;
  }
  const media = str(result.id);
  if (!media) {
    // Check the same container, never repeat the publish request. FINISHED only means ready.
    for (let n = 0; n < 3; n++) {
      if (n) await pause();
      const s = await status().catch(() => null);
      if (s?.status_code === "PUBLISHED") return {};
      if (s?.status_code === "ERROR" || s?.status_code === "EXPIRED") throw new Error("Instagram couldn't publish the Reel.");
    }
    throw new UnconfirmedPost("Instagram didn't confirm the post. Check the account before publishing it again.");
  }
  const link = await meta(job, `${META}/${media}?fields=permalink`).catch(() => null);
  const warning = result.config_issue === "CAPTION_NOT_ATTACHED" ? "Instagram published the Reel without its caption. Edit the post on Instagram to add it." : undefined;
  return { mediaId: media, url: str(link?.permalink) || undefined, warning };
}

async function facebook(job: ReelJob): Promise<Published> {
  const reels = `${job.account.platformId}/video_reels`;
  const start = await post(job, reels, { upload_phase: "start" });
  const id = str(start.video_id);
  if (!id) throw new Error("Facebook didn't accept the video");
  await upload(job, str(start.upload_url));
  job.posting();
  try {
    await post(job, reels, { upload_phase: "finish", video_id: id, video_state: "PUBLISHED", description: job.caption });
  } catch (e) {
    // An interrupted response can still mean success. Check the video id returned at the start.
    if (e instanceof Rejected) throw e;
  }
  for (let n = 0; n < PACE.tries; n++) {
    const reply = await meta(job, `${META}/${id}?fields=status`).catch((e) => {
      if (e instanceof Rejected) throw new UnconfirmedPost(`Facebook couldn't confirm the post. Check the Page before publishing it again. ${e.message}`);
      return null;
    });
    const s = rec(reply?.status);
    const phases = [s.uploading_phase, s.processing_phase, s.publishing_phase].map(rec);
    const phase = phases[2]!;
    const bad = phases.find((p) => p.status === "error" || p.error);
    if (bad || phase.publish_status === "error" || ["error", "expired", "upload_failed"].includes(str(s.video_status)))
      throw new Error(str(rec(bad?.error).message) || "Facebook couldn't process the video");
    if (phase.publish_status === "published" || (!phase.publish_status && /^completed?$/.test(str(phase.status))))
      return { mediaId: id, url: `https://www.facebook.com/reel/${id}` };
    if (phase.publish_status === "draft" || phase.publish_status === "scheduled")
      throw new UnconfirmedPost("Facebook reported a draft or scheduled Reel. Check the Page before publishing it again.");
    await pause();
  }
  throw new UnconfirmedPost("Facebook didn't confirm the post. Check the Page before publishing it again.");
}

// videos.insert uploads to the channel selected at consent. It has no channel-id parameter.
const GOOGLE = "https://www.googleapis.com";
async function youtube(job: ReelJob): Promise<Published> {
  const auth = { Authorization: `Bearer ${job.account.token}` };
  const channel = await fetch(GOOGLE + "/youtube/v3/channels?part=id&mine=true", {
    headers: auth, signal: AbortSignal.timeout(60_000), redirect: "error",
  });
  const items = rec(await channel.json().catch(() => null)).items;
  if (!channel.ok || !Array.isArray(items) || items.length !== 1 || rec(items[0]).id !== job.account.platformId)
    throw new Error("Could not verify this YouTube channel. Sign in again in Settings → Social accounts.");

  // Resumable upload in one stream. Creating a session cannot post anything. Sending its body can.
  const file = await openAsBlob(await job.file());
  const type = job.type?.startsWith("video/") ? job.type : "application/octet-stream";
  const session = await fetch(GOOGLE + "/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status", {
    method: "POST", signal: AbortSignal.timeout(60_000), redirect: "error",
    headers: { ...auth, "Content-Type": "application/json", "X-Upload-Content-Length": String(file.size), "X-Upload-Content-Type": type },
    body: JSON.stringify({
      snippet: { title: shortTitle(job.caption, job.label ?? ""), description: job.caption },
      status: { privacyStatus: "public" },
    }),
  });
  if (!session.ok) throw await youtubeError(session);
  const location = session.headers.get("location");
  if (!location || !URL.canParse(location) || new URL(location).origin !== GOOGLE)
    throw new Error("YouTube did not return a valid upload address.");

  job.posting();
  const uploaded = await fetch(location, {
    method: "PUT", signal: AbortSignal.timeout(30 * 60_000), redirect: "error",
    headers: { ...auth, "Content-Type": type }, body: file,
  }).catch(() => null);
  if (uploaded && uploaded.status >= 400 && uploaded.status < 500 && uploaded.status !== 408) throw await youtubeError(uploaded);
  const result = rec(await uploaded?.json().catch(() => null));
  const mediaId = str(result.id);
  if (!uploaded?.ok || !mediaId) throw new UnconfirmedPost("YouTube did not confirm the upload. Check YouTube Studio before trying again.");
  const status = rec(result.status);
  if (["failed", "rejected", "deleted"].includes(str(status.uploadStatus))) throw new Error("YouTube rejected this upload. Check YouTube Studio.");
  if (status.privacyStatus !== "public")
    throw new UnconfirmedPost(`YouTube accepted the upload but did not confirm public visibility. Check https://studio.youtube.com/video/${encodeURIComponent(mediaId)}/edit before trying again.`);
  return { mediaId, url: "https://www.youtube.com/shorts/" + encodeURIComponent(mediaId) };
}

async function youtubeError(response: Response) {
  const errors = rec(rec(await response.json().catch(() => null)).error).errors;
  const reason = Array.isArray(errors) ? rec(errors[0]).reason : undefined;
  if (reason === "quotaExceeded" || reason === "uploadLimitExceeded") return new Error("YouTube’s upload limit was reached. Try again later.");
  if (response.status === 401 || response.status === 403)
    return new Error("YouTube did not allow this upload. Sign in again in Settings → Social accounts and allow publishing.");
  return new Error(`YouTube rejected the upload (HTTP ${response.status}).`);
}

export function publishReel(job: ReelJob): Promise<Published> {
  if (job.account.platform === "youtube") return youtube(job);
  return job.account.platform === "facebook" ? facebook(job) : instagram(job);
}
