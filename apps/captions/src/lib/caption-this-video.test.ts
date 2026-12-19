import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("./audio", () => ({
  extractAudio: vi.fn(async () => ({ pcm: new Float32Array(16000), peaks: new Float32Array(64), duration: 1 })),
}));
vi.mock("./transcribe", async (original) => ({
  ...(await original<typeof import("./transcribe")>()),
  detectDevice: vi.fn(async () => "wasm"),
  persistEngine: vi.fn(),
  transcribeAudio: vi.fn(() => ({
    promise: Promise.resolve([{ id: 0, text: "hello", start: 0, end: 0.5, timing: "approximate" }]),
    cancel: () => {},
  })),
}));

import { extractAudio } from "./audio";
import { captionThisVideo, skipPreviewCaptions, useStudio } from "./store";
import { FIRST_JOB_MODEL, persistEngine, transcribeAudio } from "./transcribe";

const video = (name: string) => new File([new Uint8Array(8)], name, { type: "video/mp4" });

describe("captionThisVideo", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("leaves everything alone for a file that isn't a video", () => {
    const before = useStudio.getState();
    expect(captionThisVideo(new File(["x"], "notes.txt", { type: "text/plain" }))).toBe(false);
    expect(useStudio.getState()).toBe(before);
    expect(transcribeAudio).not.toHaveBeenCalled();
  });

  it("sizes the first look for the displayed frame without changing a chosen look", () => {
    const wide = { w: 640, h: 360, duration: 5 };
    const file = video("scene.mp4");
    captionThisVideo(file, { noSound: true, dimensions: { ...wide, h: 640, w: 360 } });
    const portrait = useStudio.getState().style;
    captionThisVideo(file, { noSound: true, dimensions: wide });
    expect(useStudio.getState().style.fontSizePct).toBeGreaterThan(portrait.fontSizePct);
    expect(useStudio.getState().duration).toBe(5);
    captionThisVideo(file, { noSound: true, dimensions: wide, style: portrait });
    expect(useStudio.getState().style.fontSizePct).toBe(portrait.fontSizePct);
  });

  it("opens the video and transcribes it on this device with nothing to press", async () => {
    const fetched = vi.fn(async () => new Response("{}", { status: 404 }));
    vi.stubGlobal("fetch", fetched);
    expect(captionThisVideo(video("Tiny Acrobatics intro.MP4"))).toBe(true);

    const now = useStudio.getState();
    expect(now.setupPending).toBe(false); // no dialog
    expect(now.status.phase).toBe("extracting"); // busy at once: no Transcribe button
    expect(now.fileName).toBe("Tiny Acrobatics intro");
    expect(now.clips).toHaveLength(1);

    await vi.waitFor(() => expect(useStudio.getState().status.phase).toBe("done"));
    expect(vi.mocked(transcribeAudio).mock.calls[0].slice(1, 4)).toEqual([FIRST_JOB_MODEL, null, "wasm"]);
    expect(useStudio.getState().words.map((w) => w.text)).toEqual(["hello"]);
    expect(useStudio.getState().cues.length).toBeGreaterThan(0);
    // this run's model only: a person's own engine choice is never written
    expect(persistEngine).not.toHaveBeenCalled();
    // the words are the end: no AI pass is asked for after them
    expect(useStudio.getState().autoCadence).toBe(false);
    expect(fetched).not.toHaveBeenCalled();
  });

  it("stops the preview worker and ignores late results after a retry", async () => {
    const cancel = vi.fn();
    let finish!: () => void;
    const late = new Promise<[]>((resolve) => { finish = () => resolve([]); });
    vi.mocked(transcribeAudio).mockReturnValueOnce({ promise: late, cancel });
    vi.mocked(extractAudio).mockResolvedValueOnce({ pcm: new Float32Array([1]), peaks: new Float32Array(1), duration: 1 });
    captionThisVideo(video("talk.mp4"), { dimensions: { w: 640, h: 360, duration: 1 } });
    await vi.waitFor(() => expect(vi.mocked(transcribeAudio).mock.results.at(-1)?.value.cancel).toBe(cancel));
    skipPreviewCaptions();
    expect(cancel).toHaveBeenCalledOnce();
    expect(useStudio.getState().status.phase).toBe("idle");
    await useStudio.getState().runTranscription();
    await vi.waitFor(() => expect(useStudio.getState().status.phase).toBe("done"));
    finish();
    await late;
    expect(useStudio.getState().words.map((w) => w.text)).toEqual(["hello"]);
  });
});
