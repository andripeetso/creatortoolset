import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./audio", () => ({
  extractAudio: vi.fn(async () => ({
    pcm: new Float32Array(16000),
    peaks: new Float32Array(64),
    duration: 1,
  })),
}));

import { buildRecoveryProject } from "./local-recovery";
import { extractAudio } from "./audio";
import {
  enqueueTranscription,
  loadClipSlots,
  useStudio,
  type ClipInfo,
  type ClipSnapshot,
} from "./store";
import { CLOUD_MODEL_ID } from "./transcribe";
import { DEFAULT_STYLE } from "./types";

const CLIP_ID = "clip-cloud-regression";

function slot(pcm: Float32Array | null): ClipSnapshot {
  return {
    words: [],
    cues: [],
    originalWords: null,
    style: DEFAULT_STYLE,
    posSegments: [],
    texts: [],
    cadenceApplied: false,
    cadenceFit: null,
    cadenceDirty: false,
    done: false,
    peaks: null,
    pcm,
    file: new File([new Uint8Array(8)], "clip.mp4", { type: "video/mp4" }),
  };
}

function stuckUploadClip(): ClipInfo {
  return {
    id: CLIP_ID,
    name: "clip.mp4",
    videoUrl: "blob:local",
    duration: 1,
    sourceWidth: 1080,
    sourceHeight: 1920,
    srcFps: 30,
    status: { phase: "idle" },
    transcribed: false,
    // The source upload NEVER advances — the exact production deadlock.
    uploadState: "local",
    uploadPct: 0,
    uploadError: null,
    hasOriginal: false,
    originalBytes: 0,
    done: false,
  };
}

function seedStudio(pcm: Float32Array | null): void {
  loadClipSlots([[CLIP_ID, slot(pcm)]]);
  useStudio.setState({
    projectId: "project-1",
    fileName: "clip",
    model: CLOUD_MODEL_ID,
    autoCadence: false,
    clips: [stuckUploadClip()],
    activeClipId: CLIP_ID,
    videoUrl: "blob:local",
    words: [],
    cues: [],
    style: DEFAULT_STYLE,
    posSegments: [],
    texts: [],
    status: { phase: "idle" },
    duration: 1,
    sourceWidth: 1080,
    sourceHeight: 1920,
    videoWidth: 1080,
    videoHeight: 1920,
  });
}

interface FetchCall {
  url: string;
  contentType: string | null;
  body: BodyInit | null | undefined;
}

function stubCloudFetch(): FetchCall[] {
  const calls: FetchCall[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const headers = new Headers(init?.headers);
      calls.push({
        url,
        contentType: headers.get("Content-Type"),
        body: init?.body,
      });
      if (url.split("?")[0] === "/api/transcribe") {
        return new Response(
          JSON.stringify({
            words: [{ text: "hello", start: 0, end: 0.5 }],
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }),
  );
  return calls;
}

describe("cloud transcription without a finished source upload", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    loadClipSlots([]);
    useStudio.setState({
      clips: [],
      activeClipId: null,
      previewProject: undefined,
      texts: [],
      videoUrl: null,
      words: [],
      cues: [],
      status: { phase: "idle" },
    });
  });

  it("keeps corrected captions recoverable until a replacement succeeds", async () => {
    const pcm = new Float32Array([0.5]);
    seedStudio(pcm);
    const words = [{ text: "corrected", id: 1, start: 0, end: 0.5 }];
    const cues = [{ id: 1, start: 0, end: 0.5, words }];
    loadClipSlots([[CLIP_ID, { ...slot(pcm), words, cues }]]);
    useStudio.setState({ words, cues, previewProject: "project-1" });
    let finish!: (r: Response) => void;
    const waiting = new Promise<Response>((resolve) => { finish = resolve; });
    vi.stubGlobal("fetch", () => waiting);
    enqueueTranscription([CLIP_ID]);
    await vi.waitFor(() => expect(useStudio.getState().status.phase).toBe("transcribing"));
    expect(buildRecoveryProject(useStudio.getState())?.clips[0].slot).toMatchObject({ words, cues });
    finish(Response.json({ words: [] }));
    await vi.waitFor(() => expect(useStudio.getState().status.phase).toBe("done"));
    expect(useStudio.getState()).toMatchObject({ words, cues });
    expect(useStudio.getState().clips[0].captionIssue).toBeTruthy();
    stubCloudFetch();
    enqueueTranscription([CLIP_ID]);
    await vi.waitFor(() => expect(useStudio.getState().words[0].text).toBe("hello"));
    expect(useStudio.getState().clips[0].captionIssue).toBeUndefined();
  });

  it("lets a title save after first captioning fails", async () => {
    seedStudio(new Float32Array([0.5]));
    useStudio.setState({ previewProject: "project-1" });
    vi.stubGlobal("fetch", async () => Response.json({ error: "Unavailable" }, { status: 400 }));
    enqueueTranscription([CLIP_ID]);
    await vi.waitFor(() => expect(useStudio.getState().clips[0].captionIssue).toBeTruthy());
    expect(useStudio.getState().status.phase).toBe("idle");
    useStudio.getState().addTextAt(0);
    expect(buildRecoveryProject(useStudio.getState())?.clips[0].slot.texts).toHaveLength(1);
  });

  it("completes from a cached PCM while the upload never advances", async () => {
    seedStudio(new Float32Array(16000));
    const calls = stubCloudFetch();

    enqueueTranscription([CLIP_ID]);
    await vi.waitFor(
      () => {
        expect(useStudio.getState().words).toHaveLength(1);
      },
      { timeout: 5000 },
    );

    const cloudCall = calls.find((call) => call.url === "/api/transcribe?project=project-1");
    expect(cloudCall).toBeDefined();
    expect(cloudCall?.contentType).toBe("audio/wav");
    expect(calls.some((c) => c.url.includes("/transcribe/project/"))).toBe(
      false,
    );
    // WAV payload: RIFF header, not the multi-hundred-megabyte source video
    const bytes = new Uint8Array(await (cloudCall!.body as Blob).arrayBuffer());
    expect(String.fromCharCode(...bytes.slice(0, 4))).toBe("RIFF");
    // the stuck upload is untouched — transcription never gated on it
    expect(useStudio.getState().clips[0].uploadState).toBe("local");
    expect(extractAudio).not.toHaveBeenCalled();
  });

  it("extracts audio in the worker and sends the WAV, still without the upload", async () => {
    seedStudio(null);
    const calls = stubCloudFetch();

    enqueueTranscription([CLIP_ID]);
    await vi.waitFor(
      () => {
        expect(useStudio.getState().words).toHaveLength(1);
      },
      { timeout: 5000 },
    );

    expect(extractAudio).toHaveBeenCalledOnce();
    const cloudCall = calls.find((call) => call.url === "/api/transcribe?project=project-1");
    expect(cloudCall).toBeDefined();
    expect(calls.some((c) => c.url.includes("/transcribe/project/"))).toBe(
      false,
    );
    expect(useStudio.getState().clips[0].uploadState).toBe("local");
  });
});
