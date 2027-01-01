// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EditSummary, VoicesView } from "@contracts/editor";
import type { EditingStyle, EditingStylesView } from "@contracts/editor-styles";
import { NewEditSheet } from "./EditorPage";
import { openToolSetup, useSetup } from "@/lib/setup";
import { openOf } from "@/lib/editor";

// New edit and editing styles: an account with no style sends what it always sent, and its Style select offers to make
// one; with styles the sheet opens on the one used last, fills the fields it sets, and says which one the edit is made
// with. Files dropped on the page are added and picked.
// The server is stubbed: one library, one ready clip.

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("@/lib/setup", async (original) => ({
  ...(await original<typeof import("@/lib/setup")>()),
  confirmHeavy: async () => true,
  openToolSetup: vi.fn(),
}));
vi.mock("@/components/FootageFolderCard", () => ({ FootageFolderCard: () => null }));
// a file from this computer: filed without a server (the upload itself is the Media Library's, tested there)
vi.mock("@/lib/library", async (real) => ({
  ...(await real<typeof import("@/lib/library")>()),
  uploadFile: async (_library: string, file: File) => ({ assetId: `ast_${file.name}` }),
  changeFolderItems: async () => ({}),
  getAsset: async (_library: string, id: string) => ({ versionId: id.replace("ast_", "ver_"), title: id }),
}));

let posted: Record<string, unknown>[];
let calls: { url: string; body: Record<string, unknown> }[];
let installed: { folders: object[]; steps: object[] };
/** Every listing of the library's clips the sheet asked for, by its address. */
let listed: string[];
/** The person's ElevenLabs voices as GET /api/editor/voice answers; null: no key yet. */
let voices: VoicesView | null;
let failRead = 0;
let root: Root | undefined;
let host: HTMLDivElement | undefined;
const flush = () => act(async () => new Promise<void>((done) => setTimeout(done, 0)));

const style = (id: string, name: string, more: Partial<EditingStyle> = {}): EditingStyle => ({
  id, name, notes: "", versions: 1, targetS: 0, pace: "tight", punch: 1.15, grade: null, brollCollectionId: null, steps: null, createdAt: 0, updatedAt: 0, ...more,
});

beforeEach(() => {
  posted = [];
  calls = [];
  installed = { folders: [], steps: [] };
  listed = [];
  failRead = 0;
  voices = { voices: [{ id: "v_mine", name: "Jordan", own: true }, { id: "v_stock", name: "Sam", own: false, preview: "https://example.com/sam.mp3" }], last: null };
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    if (init?.method === "POST" && url === "/api/editor") {
      posted.push(JSON.parse(init.body as string));
      return reply({ id: "edit_1" });
    }
    if (url === "/api/editor/voice/favorite" && voices) {
      const { favorite, ...choice } = JSON.parse(init!.body as string);
      voices.favorites = favorite ? [choice] : [];
      return reply({ favorites: voices.favorites });
    }
    if (url === "/api/editor/voice") {
      if (voices === null) return new Response(JSON.stringify({ error: "Add your ElevenLabs key in Settings → API keys" }), { status: 400 });
      if (init?.method !== "POST") return reply(voices);
      calls.push({ url, body: JSON.parse(init.body as string) });
      const part = calls.filter(c => c.url === "/api/editor/voice").length;
      if (part === failRead) return new Response(JSON.stringify({ error: "Recording interrupted" }), { status: 502 });
      return reply({ versionId: part === 1 ? "ver_voice" : `ver_voice_${part}`, assetId: "ast_voice", libraryId: "lib_1", name: "Voice", voice: { id: "v_mine", name: "Jordan" } });
    }
    if (init?.method === "POST") {
      calls.push({ url, body: JSON.parse((init.body as string) ?? "{}") });
      return reply({});
    }
    if (url === "/api/library") return reply({ libraries: [{ id: "lib_1", name: "Tiny Acrobatics" }] });
    if (url === "/api/editor/footage-target") return reply({ libraryId: "lib_1", collectionId: "col_a" });
    if (url.includes("/collections")) return reply({ collections: installed.folders });
    if (url === "/api/edit-steps") return reply({ steps: installed.steps, canAdd: false });
    listed.push(url);
    return reply({ items: [{ id: "ast_1", versionId: "ver_1", title: "Take one", state: "ready", thumbUrl: null }] });
  });
});

afterEach(() => {
  if (root) act(() => root!.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
  useSetup.setState({ view: null });
  vi.unstubAllGlobals();
});

async function open(styles: EditingStylesView | null, onStyles?: () => Promise<unknown>, dropped?: File[]) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => {
    root!.render(
      <MemoryRouter>
        <NewEditSheet open onClose={() => {}} styles={styles} onStyles={onStyles} dropped={dropped} />
      </MemoryRouter>,
    );
  });
  await flush();
  await flush();
}

const field = <T extends HTMLElement>(id: string) => document.getElementById(id) as T | null;
async function choose(id: string, value: string) {
  const el = field<HTMLSelectElement>(id)!;
  act(() => {
    el.value = value;
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await flush();
}
/** Picks the clip and presses Start; gives back what was sent to POST /api/editor. */
async function create() {
  const clip = [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("Take one"))!;
  act(() => clip.click());
  await flush();
  act(() => void field<HTMLInputElement>("edit-name")!.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  await flush();
  await flush();
  return posted.at(-1)!;
}

it("offers setup for automatic edits alongside a usable manual timeline", async () => {
  useSetup.setState({ view: { done: false, tools: null, hidden: [], plan: null, detected: null, have: [], mcpTo: [] } });
  await open(null);
  const button = (text: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === text);
  expect(button("Empty timeline")?.disabled).toBe(false);
  expect(openToolSetup).not.toHaveBeenCalled();
  act(() => button("Set up automatic edits")!.click());
  expect(openToolSetup).toHaveBeenCalledWith("editor");
});

describe("New edit: the Style select", () => {

  it("with styles: None first, then each style; picking one fills versions and target length, which stay editable", async () => {
    const a = style("s_a", "Fast and warm", { versions: 3, targetS: 40 });
    await open({ styles: [a, style("s_b", "Slow")], last: null });
    const sel = field<HTMLSelectElement>("edit-style")!;
    expect([...sel.options].map((o) => o.textContent)).toEqual(["None", "Fast and warm", "Slow", "New editing style…"]);
    expect(sel.value).toBe("");
    await choose("edit-style", "s_a");
    expect(field<HTMLSelectElement>("edit-versions")!.value).toBe("3");
    expect(field<HTMLInputElement>("edit-target")!.value).toBe("40");
    await choose("edit-versions", "2");
    expect(await create()).toMatchObject({ style: "s_a", versions: 2, targetS: 40 });
  });

  it("opens on the style used last, with its fields filled; None sends null so the next one opens on None", async () => {
    const a = style("s_a", "Fast and warm", { versions: 3, targetS: 40 });
    await open({ styles: [a, style("s_b", "Slow")], last: "s_a" });
    expect(field<HTMLSelectElement>("edit-style")!.value).toBe("s_a");
    expect(field<HTMLSelectElement>("edit-versions")!.value).toBe("3");
    expect(field<HTMLInputElement>("edit-target")!.value).toBe("40");
    await choose("edit-style", "");
    expect(field<HTMLSelectElement>("edit-versions")!.value).toBe("3"); // what is in the fields stays
    expect(await create()).toMatchObject({ style: null, versions: 3 });
  });
});

describe("New edit: files dropped on the page", () => {
  const takes = () => [new File(["x"], "one.mp4", { type: "video/mp4" }), new File(["x"], "two.mov", { type: "video/quicktime" })];

  it("dropped by someone who has not answered How do you like to work?: the form comes at once, with them picked", async () => {
    await open({ styles: [], last: null }, async () => {}, takes());
    await flush();
    expect(document.body.textContent).not.toContain("How do you like to work?");
    expect(document.body.textContent).toContain("2 picked");
    expect(calls).toEqual([]); // and nothing is answered for them: New edit by its button still asks
  });
});

describe("New edit: opened with a take in hand (the Media Library's New edit on a clip)", () => {
  it("shows the form at once with the take picked, also for someone who has not answered How do you like to work?, and makes nothing until Start", async () => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() => root!.render(<MemoryRouter><NewEditSheet open onClose={() => {}} start={{ folder: "", name: "", pick: [{ versionId: "ver_9", title: "Take nine" }] }} styles={{ styles: [], last: null }} onStyles={async () => {}} /></MemoryRouter>));
    await flush();
    await flush();
    expect(document.body.textContent).not.toContain("How do you like to work?");
    expect(document.body.textContent).toContain("1 picked");
    expect(posted).toEqual([]);
    act(() => void field<HTMLInputElement>("edit-name")!.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    await flush();
    await flush();
    expect(posted.at(-1)).toMatchObject({ sources: ["ver_9"] });
  });
});

describe("New edit: How do you like to work?", () => {
  const button = (text: string) => [...document.querySelectorAll("button")].find((b) => b.textContent?.trim().startsWith(text))!;
  const press = async (text: string) => {
    act(() => button(text).click());
    await flush();
    await flush();
  };
  const blur = { id: "blur", title: "Blur faces", about: "", state: "on", use: true, values: { who: "everyone" } };

  it("Full edit: the B-roll folder and the post-processing steps switched on, 2 versions at 1080x1920, saved as My way; then the styles are read again", async () => {
    installed = { folders: [{ id: "col_1", name: "B-roll", parentId: null, kind: "manual", createdBy: "me" }], steps: [blur, { ...blur, id: "voice", title: "Voice", use: false }] };
    const done = vi.fn(async () => {});
    await open({ styles: [], last: null }, done);
    expect(button("Full edit").getAttribute("aria-pressed")).toBe("true");
    expect([...document.querySelectorAll('[role="switch"]')].map((s) => s.getAttribute("aria-checked"))).toEqual(["true", "false"]); // as Settings has them in use
    await press("Continue");
    expect(calls).toEqual([{ url: "/api/editor/styles", body: { name: "My way", first: true, versions: 2, size: { w: 1080, h: 1920 }, brollCollectionId: "col_1", steps: [{ id: "blur", values: { who: "everyone" } }] } }]);
    expect(done).toHaveBeenCalledOnce();
  });

  it("Rough cut only: no B-roll and no steps; with none installed, Full edit has one way to the plug-ins", async () => {
    await open({ styles: [], last: null }, async () => {});
    expect(document.querySelector('a[href="/community/tool/editor"]')).not.toBeNull();
    await press("Rough cut only");
    expect(document.querySelector('a[href="/community/tool/editor"]')).toBeNull();
    await press("Continue");
    expect(calls.at(-1)!.body).toEqual({ name: "My way", first: true, versions: 2, size: { w: 1080, h: 1920 }, brollCollectionId: null, steps: [] });
  });

  it("Edit in passes: what Full edit saves, with passes on", async () => {
    installed = { folders: [{ id: "col_1", name: "B-roll", parentId: null, kind: "manual", createdBy: "me" }], steps: [blur] };
    await open({ styles: [], last: null }, async () => {});
    await press("Edit in passes");
    await press("Continue");
    expect(calls.at(-1)!.body).toEqual({ name: "My way", first: true, versions: 2, size: { w: 1080, h: 1920 }, passes: true, brollCollectionId: "col_1", steps: [{ id: "blur", values: { who: "everyone" } }] });
  });

  it("Not now answers it without a style", async () => {
    const done = vi.fn(async () => {});
    await open({ styles: [], last: null }, done);
    await press("Not now");
    expect(calls).toEqual([{ url: "/api/editor/styles/asked", body: {} }]);
    expect(done).toHaveBeenCalledOnce();
  });
});

describe("New edit: a script, nothing filmed", () => {
  const button = (text: string) => [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === text)!;
  async function scriptMode() {
    await open(null);
    act(() => button("A script, nothing filmed").click());
    await flush();
    await flush();
  }
  async function type(id: string, value: string) {
    const el = field<HTMLTextAreaElement>(id)!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flush();
  }
  const submit = async () => {
    act(() => void field<HTMLInputElement>("edit-name")!.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    await flush();
    await flush();
  };

  it("checks a long script, lets the person listen to part one and reuses it when starting the edit", async () => {
    await scriptMode();
    const a = "Roll the mat out. ".repeat(9).trim();
    const b = "Then take a step. ".repeat(275).trim();
    const script = a + "\n\n" + b;
    await type("edit-spoken", script);
    await choose("voice-stability", "0.7");
    act(() => document.querySelector<HTMLInputElement>('fieldset input[type="checkbox"]')!.click());
    expect(document.body.textContent).toContain("2 parts");
    const reads = () => calls.filter(c => c.url === "/api/editor/voice");
    expect(button(`Record opening · ${a.length.toLocaleString()} characters`).disabled).toBe(true);
    await submit();
    expect(reads()).toHaveLength(0);
    act(() => field<HTMLInputElement>("script-reviewed")!.click());
    act(() => button(`Record opening · ${a.length.toLocaleString()} characters`).click());
    await flush();
    await flush();
    expect(document.querySelector('audio[aria-label="Listen to the first take"]')).toBeTruthy();
    expect(posted).toHaveLength(0);
    expect(reads()[0]?.body).toMatchObject({ text: a, next_text: b.slice(0, 300), stability: 0.7, timestamps: true, reuse: true });
    await submit();
    expect(reads()).toHaveLength(2);
    expect(reads()[1]?.body).toMatchObject({ text: b, previous_text: a.slice(-300) });
    expect(posted.at(-1)).toMatchObject({ script, sources: ["ver_voice", "ver_voice_2"], policy: { format: "documentary", silenceCut: { enabled: false } } });
  });

  it("keeps notes out on request and requires review of changed text before a pickup", async () => {
    await scriptMode();
    await type("edit-spoken", "Chapter 1: Arrival\n[hold]\nWatch the mat.");
    act(() => document.querySelector<HTMLInputElement>('fieldset input[type="checkbox"]')!.click());
    act(() => field<HTMLInputElement>("script-reviewed")!.click());
    act(() => button("Use spoken text only").click());
    expect(field<HTMLTextAreaElement>("edit-spoken")!.value).toBe("Watch the mat.");
    expect(field<HTMLInputElement>("script-reviewed")!.checked).toBe(false);
    act(() => field<HTMLInputElement>("script-reviewed")!.click());
    act(() => button("Record part 1").click());
    await flush();
    await flush();
    act(() => button("Record again · part 1 · uses credits").click());
    await flush();
    await flush();
    expect(calls.filter(c => c.url === "/api/editor/voice").at(-1)?.body).toMatchObject({ text: "Watch the mat.", retake: true });
    expect(posted).toHaveLength(0);
  });

  it("keeps the paid opening and its delivery after changing just the ending", async () => {
    await scriptMode();
    const script = "Ready?\n" + "Context words. ".repeat(250) + "\n" + "Other words. ".repeat(180);
    await type("edit-spoken", script);
    act(() => document.querySelector<HTMLInputElement>('fieldset input[type="checkbox"]')!.click());
    const preset = () => document.querySelector<HTMLSelectElement>('select[aria-label="Delivery for part 1"]')!;
    act(() => {
      preset().value = "measured";
      preset().dispatchEvent(new Event("change", { bubbles: true }));
      field<HTMLInputElement>("script-reviewed")!.click();
    });
    act(() => button("Record part 1").click());
    await flush();
    await flush();
    await type("edit-spoken", script + "New ending.");
    expect(field<HTMLInputElement>("script-reviewed")!.checked).toBe(false);
    expect(preset().value).toBe("measured");
    act(() => field<HTMLInputElement>("script-reviewed")!.click());
    await submit();
    const reads = calls.filter(c => c.url === "/api/editor/voice" && c.body.text === "Ready?");
    expect(reads).toHaveLength(1);
    expect(reads[0]?.body.stability).toBe(0.7);
    expect(posted.at(-1)?.sources).toEqual(["ver_voice", "ver_voice_2", "ver_voice_3"]);
  });

  it("only asks for the missing take after an interrupted read", async () => {
    await scriptMode();
    const a = "Roll the mat out. ".repeat(200).trim();
    const b = "Stand back. ".repeat(180).trim();
    await type("edit-spoken", a + "\n" + b);
    failRead = 2;
    await submit();
    expect(posted).toHaveLength(0);
    expect(document.body.textContent).toContain("Recording interrupted");
    await submit();
    expect(calls.filter(c => c.url === "/api/editor/voice").map(c => (c.body as { text: string }).text)).toEqual([a, b, b]);
    expect(posted.at(-1)).toMatchObject({ sources: ["ver_voice", "ver_voice_3"] });
  });

  it("preserves a personal label when updating a favorite from the provider list", async () => {
    voices!.favorites = [{ id: "v_stock", name: "Series narrator" }];
    await scriptMode();
    await choose("edit-voice", "v_stock");
    await choose("voice-stability", "0.35");
    act(() => button("Save notes and settings").click());
    await flush();
    expect(voices?.favorites).toEqual([expect.objectContaining({ name: "Series narrator", stability: 0.35 })]);
  });

  it("distinguishes trained professional clones from untrained, stock and unknown voices", async () => {
    voices!.voices.push(
      { id: "ready", name: "Ready", own: true, category: "professional", v4Training: "fine_tuned" },
      { id: "pending", name: "Pending", own: true, category: "professional", v4Training: "queued" },
      { id: "stock", name: "Stock", own: false, category: "premade" },
    );
    await scriptMode();
    const note = () => document.getElementById("clone-strength-note")?.textContent;
    await choose("edit-voice", "ready");
    expect(note()).toContain("supports clone strength");
    await choose("edit-voice", "pending");
    expect(note()).toContain("finish v4 training");
    await choose("edit-voice", "stock");
    expect(note()).toContain("doesn’t support clone strength");
    await choose("edit-voice", "v_mine");
    expect(note()).toContain("hasn’t confirmed");
  });

  it("keeps a personal voice with its delivery settings without ordering a recording", async () => {
    await scriptMode();
    await choose("edit-voice", "v_stock");
    await choose("voice-stability", "0.35");
    await choose("voice-clone-strength", "0.5");
    act(() => button("Add favorite").click());
    await flush();
    expect(field<HTMLSelectElement>("edit-voice")!.querySelector('optgroup[label="Favorites"] option')?.textContent).toBe("Sam");
    expect(voices?.favorites?.[0]).toMatchObject({ id: "v_stock", stability: 0.35, clone_strength: 0.5 });
    await choose("voice-clone-strength", "0");
    act(() => button("Use saved clone strength (0.5)").click());
    expect(field<HTMLSelectElement>("voice-clone-strength")!.value).toBe("0.5");
    await choose("voice-stability", "0.7");
    act(() => button("Use saved stability (0.35)").click());
    expect(field<HTMLSelectElement>("voice-stability")!.value).toBe("0.35");
    act(() => button("Remove favorite").click());
    await flush();
    expect(voices!.favorites).toEqual([]);
    expect(calls.some(c => c.url === "/api/editor/voice")).toBe(false);
  });

  it("opens on the voice used last; a voice with a sample can be listened to; a folder chosen is the edit's B-roll folder", async () => {
    voices = { ...voices!, last: "v_stock" };
    installed.folders = [{ id: "col_1", name: "Tumbling", kind: "manual" }];
    await scriptMode();
    expect(field<HTMLSelectElement>("edit-voice")!.value).toBe("v_stock");
    expect(document.querySelector("audio")!.getAttribute("src")).toBe("https://example.com/sam.mp3");
    await choose("edit-voice", "v_mine");
    expect(document.querySelector("audio")).toBeNull();
    await choose("edit-broll", "col_1");
    await type("edit-spoken", "Try it today.");
    await submit();
    expect(posted.at(-1)).toMatchObject({ sources: ["ver_voice"], brollCollectionId: "col_1" });
  });

  it("with a style: still one version of the voice's own length, and the style's B-roll folder unless another is chosen", async () => {
    installed.folders = [{ id: "col_1", name: "Tumbling", kind: "manual" }, { id: "col_2", name: "Outdoors", kind: "manual" }];
    await open({ styles: [style("st_1", "Fast and warm", { versions: 3, targetS: 30, brollCollectionId: "col_1" })], last: "st_1" });
    act(() => button("A script, nothing filmed").click());
    await flush();
    await flush();
    // the style's folder is what "nothing chosen" means, by its name, and it is not listed twice
    expect([...field<HTMLSelectElement>("edit-broll")!.options].map((o) => [o.value, o.textContent])).toEqual([["", "Tumbling"], ["col_2", "Outdoors"]]);
    await type("edit-spoken", "Roll the mat out.");
    await submit();
    expect(posted.at(-1)).toEqual({ sources: ["ver_voice"], brief: "", script: "Roll the mat out.", versions: 1, targetS: 0, style: "st_1" });
    await choose("edit-broll", "col_2");
    await submit();
    expect(posted.at(-1)).toMatchObject({ versions: 1, style: "st_1", brollCollectionId: "col_2" });
  });

  it("with no ElevenLabs key it says where to add one, and nothing can be made", async () => {
    voices = null;
    await scriptMode();
    expect(field("edit-voice")).toBeNull();
    const link = [...document.querySelectorAll("a")].find((a) => a.textContent === "Add key")!;
    expect(link.getAttribute("href")).toBe("/settings/keys#api-key-ELEVENLABS_API_KEY");
    expect(link.parentElement!.textContent).toContain("Add your ElevenLabs key in Settings → API keys");
    await type("edit-spoken", "Roll the mat out.");
    expect(button("Start").disabled).toBe(true);
  });
});

describe("New edit: short videos from a long recording", () => {
  const button = (text: string) => [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === text)!;

  it("picks the recording as any footage is picked, asks how many and about how long, and sends moments in place of versions", async () => {
    await open(null);
    act(() => button("Short videos from a long recording").click());
    await flush();
    // the clip picker stays; the script box and the versions go; how many opens on 10
    expect(document.querySelector('[aria-label="Footage"]')).not.toBeNull();
    expect(field("edit-script")).toBeNull();
    expect(field("edit-versions")).toBeNull();
    expect([...field<HTMLSelectElement>("edit-moments")!.options].map((o) => o.value)).toEqual(["3", "5", "10", "15", "20"]);
    expect(field<HTMLSelectElement>("edit-moments")!.value).toBe("10");
    expect(document.querySelector('label[for="edit-target"]')!.textContent).toBe("Length of each (seconds)");
    expect(document.querySelector('label[for="edit-brief"]')!.textContent).toBe("What the short videos should be");
    // a long recording can be sound only: the picker asks the library for videos and recordings there, videos alone elsewhere
    expect(listed.at(-1)).toContain("kind=video%2Caudio");
    expect(listed.find((u) => u.includes("kind="))).toMatch(/kind=video(&|$)/);
    // each is cut to a shape, the picture following who talks: 9:16 unless the person picks another, or as filmed
    expect([...field<HTMLSelectElement>("edit-shape")!.options].map((o) => o.value)).toEqual(["", "9:16", "4:5", "1:1"]);
    expect(field<HTMLSelectElement>("edit-shape")!.value).toBe("9:16");
    await choose("edit-moments", "5");
    expect(await create()).toEqual({ sources: ["ver_1"], brief: "", script: "", moments: 5, targetS: 0, shape: "9:16" });
    // back to Footage: versions again, and no moments sent
    act(() => button("Footage").click());
    await flush();
    expect(field("edit-moments")).toBeNull();
    expect(field("edit-shape")).toBeNull();
    act(() => void field<HTMLInputElement>("edit-name")!.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    await flush();
    await flush();
    expect(posted.at(-1)).toEqual({ sources: ["ver_1"], brief: "", script: "", versions: 1, targetS: 0 });
  });

  it("changes Empty timeline to Open on timeline when clips are picked and sends them to /api/editor/empty", async () => {
    await open(null);
    const emptyBtn = [...document.querySelectorAll("button")].find((b) => b.textContent === "Empty timeline")!;
    expect(emptyBtn).toBeTruthy();
    expect(emptyBtn.className).toContain("border");
    expect(emptyBtn.nextElementSibling?.textContent?.trim()).toBe("Start");
    const clip = [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("Take one"))!;
    act(() => clip.click());
    await flush();
    const btn = [...document.querySelectorAll("button")].find((b) => b.textContent === "Open on timeline")!;
    expect(btn).toBeTruthy();
    expect(btn.className).toContain("border");
    act(() => btn.click());
    await flush();
    await flush();
    expect(calls.find((c) => c.url === "/api/editor/empty")?.body).toEqual({ sources: ["ver_1"] });
  });
});

describe("the list: where an edit's card goes", () => {
  const edit = (more: Partial<EditSummary>): EditSummary => ({ id: "e1", name: "Tiny tumbles", createdBy: "maker", createdAt: 0, updatedAt: 0, sources: [], last: null, ...more });
  it("a timeline cut by hand opens as that timeline; an edit the AI made, or one with several versions, opens its page", () => {
    expect(openOf(edit({ handMade: true, versionCount: 1, newest: "v1" }))).toBe("/editor/e1/v1");
    expect(openOf(edit({ versionCount: 1, newest: "v1" }))).toBe("/editor/e1");
    expect(openOf(edit({ handMade: true, versionCount: 2, newest: "v2" }))).toBe("/editor/e1");
    expect(openOf(edit({}))).toBe("/editor/e1");
    // someone who only looks (a plain browser, Read access) gets the page with the video, never the timeline
    expect(openOf(edit({ handMade: true, versionCount: 1, newest: "v1" }), false)).toBe("/editor/e1");
  });
});
