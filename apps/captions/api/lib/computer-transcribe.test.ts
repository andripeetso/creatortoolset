import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { TRANSCRIBE_KIND } from "../../contracts/devices";
import type { Device } from "../../contracts/providers";

process.env.DATA_DIR = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "computer-transcribe-"));
process.env.APP_SECRET = "computer-transcribe-secret";
vi.mock("../plugins.gen", () => ({ serverPlugins: [] }));

const { createUser, newApiKey } = await import("../users");
const app = (await import("../boot")).default;
const { deviceOf, pairDevice, setDeviceKinds, setDeviceStt, touchDevice } = await import("./devices");
const { strongest, transcribeOnComputer, transcriptWaits, ComputerOff, COMPUTER_LIMITS, EDITOR_LIMITS, MIC_LIMITS, isMac, modelsOutOfStep } = await import("./computer-transcribe");
const { availableEngines, resolvedOne, speechFor, speechJob, writeVoicePrefs } = await import("./speech");
const { editorWordsFromComputer } = await import("../transcribe");
const { saveMyKey } = await import("../my-keys");

const ana = createUser("ana", "password1");
const key = `Bearer ${newApiKey(ana, "full")}`;
const json = (body: unknown, extra: Record<string, string> = {}, method = "POST") => ({ method, headers: { "content-type": "application/json", ...extra }, body: JSON.stringify(body) });
const as = (token: string) => ({ authorization: `Bearer ${token}` });
const report = (token: string, machine: Record<string, unknown>) => app.request("/api/devices/relay/report", json({ drivers: [], homes: [], machine }, as(token)));
const claim = async (token: string, models: string[] = [], getting: string[] = [], asked: string[] = []) =>
  (await (await app.request("/api/devices/relay/editor/claim", json({ kinds: [TRANSCRIBE_KIND], models, getting, asked }, as(token)))).json()) as { job: { id: number; model: string } | null; models: string[] };
const voice = async () => (await (await app.request("/api/voice-prefs", { headers: { authorization: key } })).json()) as { computers: { name: string; models: { id: string; state: string }[] }[] };
const want = (computer: string, model: string, keep: boolean) => app.request("/api/voice-prefs/models", json({ computer, model, keep }, { authorization: key }, "PUT"));

// two computers of ana's: a Mac (no graphics card in its report) and a PC with a large one
const mac = pairDevice("ana", "Tiny Mac");
const pc = pairDevice("ana", "Tiny PC");
await report(mac.token, { os: "mac", cpus: 12, memGb: 32, freeGb: 16 });
await report(pc.token, { os: "linux", cpus: 32, memGb: 64, freeGb: 40, gpu: "RTX", gpuMemGb: 16 });

describe("which computer gets a transcript", () => {
  it("the strongest first: a graphics card before cores, a preference before both, Off last; no report still counts", () => {
    const d = (id: string, machine?: Record<string, unknown>) => ({ id, ...(machine ? { report: { machine } } : {}) }) as unknown as Device;
    const list = [d("bare"), d("mac", { cpus: 12, memGb: 32 }), d("pc", { cpus: 8, memGb: 32, gpuMemGb: 16 })];
    expect(strongest(list, {}).map((x) => x.id)).toEqual(["pc", "mac", "bare"]);
    expect(strongest(list, { mac: 100 }).map((x) => x.id)).toEqual(["mac", "pc", "bare"]);
    expect(strongest(list, { pc: 0 }).map((x) => x.id)).toEqual(["mac", "bare", "pc"]);
  });

  it("goes to the strongest computer that has the model; the Mac without it is never handed it", async () => {
    // both say what they have: the PC turbo, the Mac turbo and Parakeet
    expect((await claim(pc.token, ["whisper-large-v3-turbo"])).models).toEqual(["whisper-large-v3-turbo"]);
    await claim(mac.token, ["whisper-large-v3-turbo", "parakeet-tdt-0.6b-v3"]);
    const audio = path.join(process.env.DATA_DIR!, "a.wav");
    writeFileSync(audio, "RIFF-tiny");
    const done = transcribeOnComputer("ana", "whisper-large-v3-turbo", ["en"], audio);
    expect((await claim(mac.token, ["whisper-large-v3-turbo", "parakeet-tdt-0.6b-v3"])).job).toBeNull();
    const got = (await claim(pc.token, ["whisper-large-v3-turbo"])).job!;
    expect(got).toMatchObject({ kind: TRANSCRIBE_KIND, model: "whisper-large-v3-turbo", languages: ["en"] });
    expect(got).not.toHaveProperty("soon");
    // the audio only to the computer that holds it
    expect((await app.request(`/api/devices/relay/transcribe/${got.id}`, { headers: as(mac.token) })).status).toBe(404);
    expect(await (await app.request(`/api/devices/relay/transcribe/${got.id}`, { headers: as(pc.token) })).text()).toBe("RIFF-tiny");
    // what it sends back is checked before it ends the transcript
    expect((await app.request(`/api/devices/relay/transcribe/${got.id}`, json({ words: [{ text: "hi", start: 2, end: 1 }] }, as(pc.token)))).status).toBe(400);
    const sent = await app.request(`/api/devices/relay/transcribe/${got.id}`, json({ words: [{ text: " hello ", start: 0, end: 0.4 }], language: "en" }, as(pc.token)));
    expect(sent.status).toBe(200);
    expect(await done).toEqual({ words: [{ text: "hello", start: 0, end: 0.4 }], language: "en" });
    // Parakeet only the Mac has: it goes there
    const p = transcribeOnComputer("ana", "parakeet-tdt-0.6b-v3", [], audio);
    const failed = expect(p).rejects.toThrow("Out of memory");
    const j = (await claim(mac.token, ["whisper-large-v3-turbo", "parakeet-tdt-0.6b-v3"])).job!;
    expect(j.model).toBe("parakeet-tdt-0.6b-v3");
    await app.request(`/api/devices/relay/transcribe/${j.id}/fail`, json({ error: "Out of memory" }, as(mac.token)));
    await failed;
    // the AI Editor's never go to a Mac (its Core ML Parakeet drops fillers the editor cuts at): with only the Mac
    // holding Parakeet, an editor transcript says it waits for a computer, and the Mac is never handed it
    await expect(transcribeOnComputer("ana", "parakeet-tdt-0.6b-v3", ["en"], audio, EDITOR_LIMITS)).rejects.toBeInstanceOf(ComputerOff);
    expect(availableEngines("ana", "editor")).not.toContain("local");
    expect(availableEngines("ana", "captions")).toContain("local");
    // a mic recording tells the computer someone waits on it (it answers with a model it has loaded, or refuses at once)
    const mic = transcribeOnComputer("ana", "whisper-large-v3-turbo", ["en"], audio, MIC_LIMITS);
    const micRefused = expect(mic).rejects.toThrow("isn't loaded");
    const mj = (await claim(pc.token, ["whisper-large-v3-turbo"])).job as { id: number; soon?: boolean };
    expect(mj.soon).toBe(true);
    await app.request(`/api/devices/relay/transcribe/${mj.id}/fail`, json({ error: "Whisper large-v3 turbo isn't loaded on this Mac yet." }, as(pc.token)));
    await micRefused;
  });

  it("with no computer that has the model on, it waits and says for what", async () => {
    await expect(transcribeOnComputer("ana", "whisper-large-v3", [], "x.wav")).rejects.toBeInstanceOf(ComputerOff);
    await expect(transcribeOnComputer("ana", "whisper-large-v3", [], "x.wav")).rejects.toThrow("Waits for a computer with Whisper large-v3 to be on");
  });
});

describe("a transcript never waits for ever", () => {
  const audio = () => {
    const f = path.join(process.env.DATA_DIR!, "b.wav");
    writeFileSync(f, Buffer.alloc(32_000 * 60)); // a minute of audio
    return f;
  };
  const tick = (ms: number, keep: string[] = []) => vi.advanceTimersByTimeAsync(ms).then(() => keep.forEach((id) => touchDevice(id)));

  it("its computer goes off: it waits and says so", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    try {
      await claim(pc.token, ["whisper-large-v3-turbo"]);
      const p = transcribeOnComputer("ana", "whisper-large-v3-turbo", [], audio());
      const off = expect(p).rejects.toBeInstanceOf(ComputerOff);
      await tick(60_000);
      await off;
    } finally {
      vi.useRealTimers();
    }
  });

  it("a computer that is on but never claims it: it waits; one that claims and never answers: it fails, a try", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    const both = [pc.device.id, mac.device.id];
    try {
      touchDevice(pc.device.id);
      const p = transcribeOnComputer("ana", "whisper-large-v3-turbo", [], audio());
      const waits = expect(p).rejects.toBeInstanceOf(ComputerOff);
      for (let t = 0; t <= COMPUTER_LIMITS.unclaimedMs; t += 15_000) await tick(15_000, both);
      await waits;
      const q = transcribeOnComputer("ana", "whisper-large-v3-turbo", [], audio());
      const slow = expect(q).rejects.toThrow("did not transcribe it in 10 minutes");
      expect((await claim(pc.token, ["whisper-large-v3-turbo"])).job).not.toBeNull();
      for (let t = 0; t <= COMPUTER_LIMITS.takeMs; t += 15_000) await tick(15_000, both);
      await slow;
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("speechFor with computers", () => {
  it("local with no model chosen: the first model a computer that is on has, that hears the person's languages", () => {
    writeVoicePrefs("ana", { stt: { default: { engine: "local" } } });
    // Estonian: Parakeet hears English only, so turbo
    writeVoicePrefs("ana", { languages: ["et"] });
    expect(speechFor("ana", "transcripts")).toMatchObject({ engine: "local", model: "whisper-large-v3-turbo", on: "computers" });
    // a project in English and only the Mac's Parakeet chosen: there it runs
    writeVoicePrefs("ana", { stt: { per: { transcripts: { engine: "local", model: "parakeet-tdt-0.6b-v3" } } } });
    expect(speechFor("ana", "transcripts", ["en"])).toMatchObject({ model: "parakeet-tdt-0.6b-v3", on: "computers" });
    // a model no computer has says which one is needed
    writeVoicePrefs("ana", { stt: { per: { transcripts: { engine: "local", model: "whisper-large-v3" } } } });
    expect(speechFor("ana", "transcripts")).toEqual({ needs: "Needs Whisper large-v3 on one of your computers" });
    // the server's own model is not on this server (no CT_LOCAL)
    writeVoicePrefs("ana", { stt: { per: { transcripts: { engine: "local", model: "whisper-base" } } } });
    expect(speechFor("ana", "transcripts")).toEqual({ needs: "Needs a speech model on one of your computers" });
  });

  // the AI Editor cuts at restarts and "um"s: on a computer only with Parakeet (EDITOR_COMPUTER_MODEL), only when picked,
  // only for an edit in English alone; anything else stays on Deepgram, as before
  it("the AI Editor: offered a computer with Parakeet, never on Automatic, Deepgram for another model or language", async () => {
    // the PC gets Parakeet too: a Mac never runs the editor's (isMac)
    await claim(pc.token, ["whisper-large-v3-turbo", "parakeet-tdt-0.6b-v3"]);
    writeVoicePrefs("ana", { languages: ["en"], stt: { default: { engine: "auto" }, per: { transcripts: null } } });
    const v = (await (await app.request("/api/voice-prefs", { headers: { authorization: key } })).json()) as { available: string[]; availableFor: Record<string, string[]>; resolved: { use: string }[] };
    expect(v.availableFor.transcripts).toContain("local");
    expect(v.availableFor.captions).toContain("local");
    expect(v.availableFor.mic).toContain("local");
    expect(v.availableFor.editor).toContain("local");   // the PC has Parakeet
    expect(v.available).not.toContain("local");
    // Automatic with no key: the others run on a computer, the AI Editor is never sent there unasked
    expect(speechFor("ana", "transcripts")).toMatchObject({ engine: "local", on: "computers" });
    expect(speechFor("ana", "captions")).toMatchObject({ engine: "local", on: "computers" });
    expect(speechFor("ana", "mic")).toMatchObject({ engine: "local", on: "computers" });
    expect(speechFor("ana", "editor")).toEqual({ needs: "Add your Deepgram (or OpenAI) key in Settings → API keys", key: "DEEPGRAM_API_KEY" });
    // picked, for an English edit: Parakeet on her computers, and the worker is told so (never a key)
    writeVoicePrefs("ana", { stt: { per: { editor: { engine: "local" } } } });
    expect(speechFor("ana", "editor")).toEqual({ engine: "local", model: "parakeet-tdt-0.6b-v3", on: "computers", languages: ["en"] });
    expect(speechJob("ana", "editor", ["en"])).toEqual({ engine: "local", model: "parakeet-tdt-0.6b-v3", languages: ["en"] });
    // an edit in another language, in two, or in none known: Deepgram, and the row says why
    saveMyKey("ana", "DEEPGRAM_API_KEY", "dg-ana");
    const english = "Runs on Deepgram: your computers are used for edits in English only.";
    expect(speechFor("ana", "editor", ["et"])).toEqual({ engine: "deepgram", model: "nova-3", key: "dg-ana", languages: ["et"], note: english });
    expect(speechJob("ana", "editor", ["en", "et"])).toEqual({ engine: "deepgram", model: "nova-3", languages: ["en", "et"] });
    writeVoicePrefs("ana", { languages: [] });
    expect(resolvedOne("ana", "editor")).toEqual({ use: "editor", engine: "deepgram", model: "nova-3", note: english });
    // another model on computers: Deepgram too
    writeVoicePrefs("ana", { languages: ["en"], stt: { per: { editor: { engine: "local", model: "whisper-large-v3-turbo" } } } });
    expect(speechFor("ana", "editor")).toMatchObject({ engine: "deepgram", note: "Runs on Deepgram: your computers are used with Parakeet only." });
    // the Default set to computers does not move the AI Editor: only its own row does
    writeVoicePrefs("ana", { stt: { default: { engine: "local" }, per: { editor: null } } });
    expect(speechFor("ana", "editor")).toMatchObject({ engine: "deepgram", note: "Runs on Deepgram: your computers are used only when chosen on this row." });
    // with a key, Automatic stays on Deepgram
    writeVoicePrefs("ana", { stt: { default: { engine: "auto" } } });
    expect(speechFor("ana", "editor")).toMatchObject({ engine: "deepgram", model: "nova-3" });
    saveMyKey("ana", "DEEPGRAM_API_KEY", null);
    // no Deepgram key and an edit Parakeet can't hear: the plain need
    writeVoicePrefs("ana", { stt: { per: { editor: { engine: "local" } } } });
    expect(speechFor("ana", "editor", ["et"])).toEqual({ needs: "Needs a Deepgram key", key: "DEEPGRAM_API_KEY" });
    writeVoicePrefs("ana", { languages: [], stt: { default: { engine: "auto" }, per: { editor: null, mic: null } } });
    // the PC as the tests after this one know it: turbo only
    await claim(pc.token, ["whisper-large-v3-turbo"]);
  });

  it("the AI Editor needs Parakeet itself: a computer with only Whisper is not offered for it", () => {
    const solo = pairDevice("eli", "Tiny Laptop");
    setDeviceKinds(solo.device.id, [TRANSCRIBE_KIND]);
    setDeviceStt(solo.device.id, { want: [], held: ["whisper-large-v3-turbo"], getting: [], claimed: true });
    writeVoicePrefs("eli", { languages: ["en"], stt: { per: { editor: { engine: "local" } } } });
    expect(availableEngines("eli", "editor")).not.toContain("local");
    expect(availableEngines("eli", "captions")).toContain("local");
    expect(speechFor("eli", "editor")).toEqual({ needs: "Needs Parakeet TDT 0.6B v3 on one of your computers" });
    expect(speechJob("eli", "editor")).toEqual({ languages: ["en"] });   // the worker stays on Deepgram
  });
});

describe("the mic on a Mac: only with dictation's model loaded", () => {
  it("offers its computers for the mic only where a Mac has the model loaded, says why otherwise, and never hands one a mic recording it can't hear", async () => {
    createUser("mia", "password1");
    const studio = pairDevice("mia", "Tiny Mia Mac");
    await report(studio.token, { os: "mac", cpus: 10, memGb: 16, freeGb: 8 });
    setDeviceKinds(studio.device.id, [TRANSCRIBE_KIND]);
    const claimWith = async (ready?: string[]) =>
      (await (await app.request("/api/devices/relay/editor/claim", json({ kinds: [TRANSCRIBE_KIND], models: ["whisper-large-v3-turbo"], getting: [], asked: [], ...(ready ? { ready } : {}) }, as(studio.token)))).json()) as { job: { soon?: boolean } | null };
    // its dictation is off (nothing loaded): captions may run there, the mic is not offered it
    await claimWith([]);
    expect(availableEngines("mia", "captions")).toContain("local");
    expect(availableEngines("mia", "mic")).not.toContain("local");
    writeVoicePrefs("mia", { languages: ["en"], stt: { per: { mic: { engine: "local", model: "whisper-large-v3-turbo" } } } });
    expect(speechFor("mia", "mic")).toEqual({ needs: "Needs dictation on with Whisper large-v3 turbo on your Mac" });
    await expect(transcribeOnComputer("mia", "whisper-large-v3-turbo", ["en"], "x.wav", MIC_LIMITS)).rejects.toBeInstanceOf(ComputerOff);
    // loaded: offered, and the recording goes there
    await claimWith(["whisper-large-v3-turbo"]);
    expect(availableEngines("mia", "mic")).toContain("local");
    expect(speechFor("mia", "mic")).toMatchObject({ engine: "local", model: "whisper-large-v3-turbo", on: "computers" });
    // an older Mac app says nothing: as before
    await claimWith();
    expect(availableEngines("mia", "mic")).toContain("local");
    writeVoicePrefs("mia", { languages: [], stt: { per: { mic: null } } });
  });
});

describe("an edit's sound goes only to its owner's computers", () => {
  it("an edit by A never reaches B's computer, even when only B's has Parakeet on", async () => {
    createUser("abe", "password1");
    createUser("bea", "password1");
    const a = pairDevice("abe", "Abe's PC");
    const b = pairDevice("bea", "Bea's PC");
    await report(a.token, { os: "linux", cpus: 8, memGb: 16, freeGb: 20 });
    await report(b.token, { os: "linux", cpus: 64, memGb: 128, freeGb: 90, gpu: "RTX", gpuMemGb: 48 });
    for (const who of ["abe", "bea"]) writeVoicePrefs(who, { languages: ["en"], stt: { per: { editor: { engine: "local" } } } });
    const parakeet = ["parakeet-tdt-0.6b-v3"];
    // only B's computer has Parakeet: A's edit is not sent to any computer
    expect((await claim(b.token, parakeet)).job).toBeNull();
    expect(await editorWordsFromComputer("abe", ["en"], new Uint8Array([1, 2, 3]))).toEqual({ why: "Not set to run on your computers" });
    expect((await claim(b.token, parakeet)).job).toBeNull();
    // A's computer gets Parakeet too and stays quiet: A's window waits for it; B's stronger computer is never handed it
    await claim(a.token, parakeet);
    const words = editorWordsFromComputer("abe", ["en"], new TextEncoder().encode("RIFF-abe"));
    await vi.waitFor(() => expect(transcriptWaits(deviceOf(a.device.id)!, { on: true, weights: {} })).toBe(true));
    expect((await claim(b.token, parakeet)).job).toBeNull();
    const got = (await claim(a.token, parakeet)).job!;
    expect(got).toMatchObject({ kind: TRANSCRIBE_KIND, model: "parakeet-tdt-0.6b-v3", languages: ["en"] });
    // its sound only to A's computer, and only A's computer can answer it
    expect((await app.request(`/api/devices/relay/transcribe/${got.id}`, { headers: as(b.token) })).status).toBe(404);
    expect(await (await app.request(`/api/devices/relay/transcribe/${got.id}`, { headers: as(a.token) })).text()).toBe("RIFF-abe");
    const um = { words: [{ text: "Uh,", start: 0, end: 0.3 }, { text: "if", start: 0.4, end: 0.5 }], language: "en" };
    expect((await app.request(`/api/devices/relay/transcribe/${got.id}`, json(um, as(b.token)))).status).toBe(404);
    expect((await app.request(`/api/devices/relay/transcribe/${got.id}`, json(um, as(a.token)))).status).toBe(200);
    expect(await words).toEqual(um);   // no confidence: Parakeet has none
  });
});

describe("Download and Remove", () => {
  it("a press reaches the computer on its next claim; nothing is deleted that was not asked", async () => {
    expect((await want(pc.device.id, "whisper-base", true)).status).toBe(400);
    expect((await want("nobody", "whisper-large-v3", true)).status).toBe(400);
    expect((await want(pc.device.id, "whisper-large-v3", true)).status).toBe(200);
    expect((await voice()).computers[0]).toMatchObject({ name: "Tiny PC", models: [{ id: "whisper-large-v3-turbo", state: "ready" }, { id: "whisper-large-v3", state: "asked" }] });
    expect((await claim(pc.token, ["whisper-large-v3-turbo"])).models).toEqual(["whisper-large-v3-turbo", "whisper-large-v3"]);
    await claim(pc.token, ["whisper-large-v3-turbo"], ["whisper-large-v3"]);
    expect((await voice()).computers[0]!.models.find((m) => m.id === "whisper-large-v3")?.state).toBe("downloading");
    expect((await want(pc.device.id, "whisper-large-v3-turbo", false)).status).toBe(200);
    expect((await claim(pc.token, ["whisper-large-v3-turbo", "whisper-large-v3"])).models).toEqual(["whisper-large-v3"]);
    // the Mac's two models were never asked about: they stay
    expect((await claim(mac.token, ["whisper-large-v3-turbo", "parakeet-tdt-0.6b-v3"])).models).toEqual(["whisper-large-v3-turbo", "parakeet-tdt-0.6b-v3"]);
  });

  it("with large-v3 and turbo both downloaded and none chosen, turbo runs: it is the default", async () => {
    await claim(pc.token, ["whisper-large-v3", "whisper-large-v3-turbo"]);
    writeVoicePrefs("ana", { languages: [], stt: { default: { engine: "local" }, per: { transcripts: null } } });
    expect(speechFor("ana", "transcripts")).toMatchObject({ model: "whisper-large-v3-turbo", on: "computers" });
  });

  it("a Mac: offered only what it runs, and what its person did on it (Dictation) is the wish", async () => {
    const studio = pairDevice("ana", "Tiny Studio Mac");
    await report(studio.token, { os: "mac", cpus: 10, memGb: 16, freeGb: 8 });
    setDeviceKinds(studio.device.id, [TRANSCRIBE_KIND]);
    // a Mac runs Core ML models, a Linux helper the others
    expect((await want(studio.device.id, "whisper-large-v3", true)).status).toBe(400);
    expect((await want(pc.device.id, "whisper-small", true)).status).toBe(400);
    // Download pressed before its first claim, with turbo already on it from before: both stay
    expect((await want(studio.device.id, "whisper-small", true)).status).toBe(200);
    expect((await claim(studio.token, ["whisper-large-v3-turbo"])).models).toEqual(["whisper-small", "whisper-large-v3-turbo"]);
    expect((await claim(studio.token, ["whisper-large-v3-turbo", "whisper-small"])).models).toEqual(["whisper-small", "whisper-large-v3-turbo"]);
    // a model a person downloaded on the Mac itself is kept, not deleted on its next claim
    const got = await claim(studio.token, ["whisper-large-v3-turbo", "whisper-small", "whisper-base.en"], [], ["whisper-base.en"]);
    expect(got.models).toEqual(["whisper-small", "whisper-large-v3-turbo", "whisper-base.en"]);
    // one removed there is not downloaded again
    expect((await claim(studio.token, ["whisper-large-v3-turbo", "whisper-base.en"])).models).toEqual(["whisper-large-v3-turbo", "whisper-base.en"]);
    // the page offers it the Mac's models only
    const shown = (await voice()).computers.find((c) => c.name === "Tiny Studio Mac") as { os?: string } | undefined;
    expect(shown?.os).toBe("mac");
  });

  // Parakeet on a Mac needs the app that runs it (macSince): every call from the Mac app names its version
  it("an older Mac app is never offered Parakeet, and a wish it can't fill doesn't keep it claiming", async () => {
    const old = pairDevice("ana", "Tiny Old Mac");
    await report(old.token, { os: "mac", cpus: 10, memGb: 16, freeGb: 8 });
    setDeviceKinds(old.device.id, [TRANSCRIBE_KIND]);
    const claimAs = async (ua: string, models: string[]) =>
      (await (await app.request("/api/devices/relay/editor/claim", json({ kinds: [TRANSCRIBE_KIND], models, getting: [], asked: [] }, { ...as(old.token), "user-agent": ua }))).json()) as { models: string[] };
    await claimAs("CreatorToolsetMac/0.15.37", ["whisper-large-v3-turbo"]);
    expect((await want(old.device.id, "parakeet-tdt-0.6b-v3", true)).status).toBe(400);
    expect((await want(old.device.id, "parakeet-tdt-0.6b-v2", true)).status).toBe(400);
    expect((await want(old.device.id, "whisper-small", true)).status).toBe(200);
    expect((await voice()).computers.find((c) => c.name === "Tiny Old Mac")).toMatchObject({ version: "0.15.37" });
    // a wish from before (pressed while the server let it): dropped, so the Mac is not told to claim again and again
    setDeviceStt(old.device.id, { ...deviceOf(old.device.id)!.stt!, want: ["whisper-large-v3-turbo", "whisper-small", "parakeet-tdt-0.6b-v3"] });
    expect(modelsOutOfStep(deviceOf(old.device.id)!)).toBe(true);   // whisper-small is still to come
    expect((await claimAs("CreatorToolsetMac/0.15.37", ["whisper-large-v3-turbo", "whisper-small"])).models).toEqual(["whisper-large-v3-turbo", "whisper-small"]);
    expect(modelsOutOfStep(deviceOf(old.device.id)!)).toBe(false);
    // the same Mac after its update: offered, and taken
    await claimAs("CreatorToolsetMac/0.15.38", ["whisper-large-v3-turbo", "whisper-small"]);
    expect((await want(old.device.id, "parakeet-tdt-0.6b-v3", true)).status).toBe(200);
  });

  it("a computer that has not said what it is gets no AI Editor transcript: only one that said it is not a Mac", async () => {
    const quiet = pairDevice("ana", "Tiny Quiet Box");
    setDeviceKinds(quiet.device.id, [TRANSCRIBE_KIND]);
    setDeviceStt(quiet.device.id, { want: ["parakeet-tdt-0.6b-v3"], held: ["parakeet-tdt-0.6b-v3"], getting: [], claimed: true });
    touchDevice(quiet.device.id);
    expect(isMac(deviceOf(quiet.device.id)!)).toBe(true);
    expect(isMac(deviceOf(pc.device.id)!)).toBe(false);
    await expect(transcribeOnComputer("ana", "parakeet-tdt-0.6b-v3", ["en"], "x.wav", EDITOR_LIMITS)).rejects.toBeInstanceOf(ComputerOff);
  });
});

describe("with no Deepgram key", () => {
  it("a Video Note's or an Analyzer post's sound is written by the person's own computers; with none on, it says so", async () => {
    const { transcribeAsSet, wavBlock } = await import("../transcribe");
    createUser("bo", "password1");
    const bo = { username: "bo", role: "user" as const, cloud: true, off: [] };
    const box = pairDevice("bo", "Bo's PC");
    setDeviceKinds(box.device.id, [TRANSCRIBE_KIND]);
    setDeviceStt(box.device.id, { want: [], held: ["whisper-large-v3-turbo"], getting: [], claimed: true });
    const sound = new TextEncoder().encode("RIFF-tiny");
    // it has a model, so nothing is skipped for a key; it has not come on yet, so the transcript says why it failed
    expect(wavBlock(bo, ["et"])).toBeNull();
    expect(await transcribeAsSet(sound, bo, { languages: ["et"] })).toEqual({ error: "Your computers are off", reason: "unavailable" });
    // on: it is handed the sound, and its words come back
    await report(box.token, { os: "linux", cpus: 8, memGb: 16, freeGb: 8 });
    await claim(box.token, ["whisper-large-v3-turbo"]);
    const done = transcribeAsSet(sound, bo, { languages: ["et"] });
    const got = await vi.waitFor(async () => {
      const j = (await claim(box.token, ["whisper-large-v3-turbo"])).job;
      if (!j) throw new Error("not handed yet");
      return j;
    });
    expect((await app.request(`/api/devices/relay/transcribe/${got.id}`, json({ words: [{ text: "tere", start: 0, end: 0.4 }], language: "et" }, as(box.token)))).status).toBe(200);
    expect(await done).toEqual({ words: [{ text: "tere", start: 0, end: 0.4 }], language: "et" });
    // a language none of its models hears: the key is asked for, as before (a model that hears English only)
    setDeviceStt(box.device.id, { want: [], held: ["whisper-small.en"], getting: [], claimed: true });
    expect(wavBlock(bo, ["et"])).toBeTruthy();
    expect(wavBlock(bo, ["en"])).toBeNull();
    // setup asks the same question: with no language chosen an English-only model does not meet the Content Analyzer's row
    const { haveFor } = await import("../setup");
    expect(await haveFor(bo)).not.toContain("computerTranscripts");
  });

  it("their own computers write it ahead of a Deepgram key they also have, and the key does when the computers are off; an OpenAI key alone is enough", async () => {
    const { transcribeAsSet, wavBlock } = await import("../transcribe");
    createUser("cy", "password1");
    const cy = { username: "cy", role: "user" as const, cloud: true, off: [] };
    const sound = new TextEncoder().encode("RIFF-tiny");
    // nothing writes it: both roads are named, never Deepgram alone
    expect(wavBlock(cy, ["en"])).toBe("needs a speech model on one of your computers, or a Deepgram or OpenAI key");
    saveMyKey("cy", "OPENAI_API_KEY", "oa-cy");
    expect(wavBlock(cy, ["en"])).toBeNull();
    saveMyKey("cy", "OPENAI_API_KEY", null);
    saveMyKey("cy", "DEEPGRAM_API_KEY", "dg-cy");
    const box = pairDevice("cy", "Cy's PC");
    setDeviceKinds(box.device.id, [TRANSCRIBE_KIND]);
    setDeviceStt(box.device.id, { want: [], held: ["whisper-large-v3-turbo"], getting: [], claimed: true });
    await report(box.token, { os: "linux", cpus: 8, memGb: 16, freeGb: 8 });
    await claim(box.token, ["whisper-large-v3-turbo"]);
    // and setup says the Content Analyzer's transcripts have what they need: a model the person downloaded
    const { haveFor } = await import("../setup");
    expect(await haveFor(cy)).toContain("computerTranscripts");
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => (asked.push(String(url)), new Response("{}", { status: 401 })));
    try {
      // on: the computer is handed the sound, and Deepgram is asked nothing
      const done = transcribeAsSet(sound, cy, { languages: ["en"] });
      const got = await vi.waitFor(async () => {
        const j = (await claim(box.token, ["whisper-large-v3-turbo"])).job;
        if (!j) throw new Error("not handed yet");
        return j;
      });
      await app.request(`/api/devices/relay/transcribe/${got.id}`, json({ words: [{ text: "hi", start: 0, end: 0.4 }], language: "en" }, as(box.token)));
      expect(await done).toEqual({ words: [{ text: "hi", start: 0, end: 0.4 }], language: "en" });
      expect(asked).toEqual([]);
      // picked Deepgram on the row: the key writes it, the computer is not asked
      writeVoicePrefs("cy", { stt: { per: { transcripts: { engine: "deepgram" } } } });
      await transcribeAsSet(sound, cy, { languages: ["en"] });
      expect(asked.some((u) => u.includes("api.deepgram.com"))).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
