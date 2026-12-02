// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fileLooks, ImportChoices, importOptions, type ImportAsk } from "./ImportChoices";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
afterEach(() => {
  if (root) act(() => root!.unmount());
  document.body.innerHTML = "";
  root = undefined;
});
const mount = (ask: ImportAsk) => {
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() =>
    root!.render(
      <MemoryRouter>
        <ImportChoices ask={ask} />
      </MemoryRouter>,
    ),
  );
};
const option = (name: string) => {
  const label = [...document.querySelectorAll("label")].find((l) => l.textContent === name);
  return label ? document.getElementById(label.htmlFor) ?? undefined : undefined;
};
const add = async () => {
  await act(async () => {
    [...document.querySelectorAll("button")].find((b) => b.textContent === "Add")!.click();
  });
};

const ticked = (name: string) => option(name)?.getAttribute("aria-checked");

describe("the sheet of one add", () => {
  it("processing is two ticks, each from the library's setting: a file can get both", async () => {
    const done = vi.fn();
    mount({ id: 1, count: 17, start: { blur: false, proxy: true }, blurOffered: true, proxyOffered: true, outside: 0, done });
    expect(document.body.textContent).toContain("Add 17 files");
    expect(option("Upload to server")).toBeUndefined(); // what is uploaded is never asked here
    expect([ticked("Blur faces"), ticked("Generate proxies")]).toEqual(["false", "true"]);
    act(() => option("Blur faces")!.click());
    expect([ticked("Blur faces"), ticked("Generate proxies")]).toEqual(["true", "true"]);
    expect(document.querySelector('a[href="/settings/blur-faces"]')).not.toBeNull();
    expect(option("Copy to Media Library")).toBeUndefined();
    await add();
    expect(done).toHaveBeenCalledWith({ blur: true, proxy: true, copy: true });
  });

  it("neither ticked is no processing; files from outside get Location in the same sheet", async () => {
    const done = vi.fn();
    mount({ id: 2, count: 24, start: { blur: false, proxy: true }, blurOffered: false, proxyOffered: true, outside: 3, done });
    expect(option("Blur faces")).toBeUndefined();
    expect(document.body.textContent).toContain("3 of 24 files are outside Folder access.");
    expect(option("Copy to Media Library")!.getAttribute("aria-checked")).toBe("true");
    act(() => option("Generate proxies")!.click());
    act(() => option("Use where they are")!.click());
    await add();
    expect(done).toHaveBeenCalledWith({ blur: false, proxy: false, copy: false });
  });

  it("where Blur faces is no choice (a member's file in a library that blurs), the files stay blurred and proxies are still asked", async () => {
    const done = vi.fn();
    mount({ id: 3, count: 2, start: { blur: true, proxy: false }, blurOffered: false, proxyOffered: true, outside: 0, done });
    expect(option("Blur faces")).toBeUndefined();
    expect(ticked("Generate proxies")).toBe("false");
    await add();
    expect(done).toHaveBeenCalledWith({ blur: true, proxy: false, copy: true });
  });

  it("unticking Blur faces where the library blurs adds without a second ask", async () => {
    const done = vi.fn();
    mount({ id: 4, count: 1, start: { blur: true, proxy: true }, blurOffered: true, proxyOffered: true, outside: 0, done });
    act(() => option("Blur faces")!.click());
    await add();
    expect(done).toHaveBeenCalledWith({ blur: false, proxy: true, copy: true });
  });

  it("photos show Blur faces without Generate proxies", async () => {
    const done = vi.fn();
    mount({ id: 5, count: 2, start: { blur: false, proxy: true }, blurOffered: true, proxyOffered: false, outside: 0, done });
    expect(ticked("Blur faces")).toBe("false");
    expect(option("Generate proxies")).toBeUndefined();
    await add();
    expect(done).toHaveBeenCalledWith({ blur: false, proxy: true, copy: true });
  });

  it("audio from outside Folder access hides Processing and asks only Location", async () => {
    const done = vi.fn();
    mount({ id: 6, count: 1, start: { blur: false, proxy: true }, blurOffered: false, proxyOffered: false, outside: 1, done });
    expect(document.querySelector('[role="group"][aria-label="Processing"]')).toBeNull();
    expect(option("Blur faces")).toBeUndefined();
    expect(option("Generate proxies")).toBeUndefined();
    expect(option("Copy to Media Library")!.getAttribute("aria-checked")).toBe("true");
    await add();
    expect(done).toHaveBeenCalledWith({ blur: false, proxy: true, copy: true });
  });

  it("shows the copy folder name when known and warns about camera cards under Use where they are", () => {
    const done = vi.fn();
    mount({
      id: 7,
      count: 2,
      start: { blur: false, proxy: true },
      blurOffered: false,
      proxyOffered: true,
      outside: 2,
      copyFolder: "/Volumes/SSD/Footage",
      cameraCard: true,
      done,
    });
    expect(document.body.textContent).toContain("Copied once into Footage/Imports.");
    expect(document.body.textContent).toContain("Files on a camera card go offline when the card is ejected.");
    expect([...document.querySelectorAll("button")].find((b) => b.textContent === "Choose folder")).toBeUndefined();
  });

  it("offers Choose folder inline when no Media folder is set, shows errors, passes picked folder, and releases on cancel", async () => {
    const done = vi.fn();
    const onReleaseCopyFolder = vi.fn();
    const onPickCopyFolder = vi
      .fn<() => Promise<{ path: string; existed: boolean } | { error: string } | null>>()
      .mockResolvedValueOnce({ error: "Choose a different folder: that folder holds the files being imported." })
      .mockResolvedValueOnce({ path: "/Volumes/SSD/Media", existed: false });
    mount({
      id: 8,
      count: 1,
      start: { blur: false, proxy: true },
      blurOffered: false,
      proxyOffered: true,
      outside: 1,
      onPickCopyFolder,
      onReleaseCopyFolder,
      done,
    });
    expect(document.body.textContent).toContain("Choose a Media folder to copy into.");
    await act(async () => [...document.querySelectorAll("button")].find((b) => b.textContent === "Choose folder")!.click());
    expect(document.body.textContent).toContain("Choose a different folder");
    await act(async () => [...document.querySelectorAll("button")].find((b) => b.textContent === "Choose folder")!.click());
    expect(document.body.textContent).toContain("Copied once into Media/Imports.");
    await add();
    expect(done).toHaveBeenCalledWith({ blur: false, proxy: true, copy: true, copyFolder: { path: "/Volumes/SSD/Media", existed: false } });
    expect(onReleaseCopyFolder).not.toHaveBeenCalled();
  });

  it("cancelling after picking a folder inline releases the temporary Mac read grant", async () => {
    const done = vi.fn();
    const onReleaseCopyFolder = vi.fn();
    const onPickCopyFolder = vi.fn(async () => ({ path: "/Volumes/SSD/Temp", existed: false }));
    mount({
      id: 9,
      count: 1,
      start: { blur: false, proxy: true },
      blurOffered: false,
      proxyOffered: true,
      outside: 1,
      onPickCopyFolder,
      onReleaseCopyFolder,
      done,
    });
    await act(async () => [...document.querySelectorAll("button")].find((b) => b.textContent === "Choose folder")!.click());
    await act(async () => [...document.querySelectorAll("button")].find((b) => b.textContent === "Cancel")!.click());
    expect(onReleaseCopyFolder).toHaveBeenCalledWith({ path: "/Volumes/SSD/Temp", existed: false });
    expect(done).toHaveBeenCalledWith(null);
  });

  it("unmounting before Add or Cancel releases an inline-picked folder and resolves done(null)", async () => {
    const done = vi.fn();
    const onReleaseCopyFolder = vi.fn();
    const onPickCopyFolder = vi.fn(async () => ({ path: "/Volumes/SSD/NavAway", existed: true }));
    mount({
      id: 10,
      count: 1,
      start: { blur: false, proxy: true },
      blurOffered: true,
      proxyOffered: true,
      outside: 1,
      onPickCopyFolder,
      onReleaseCopyFolder,
      done,
    });
    await act(async () => [...document.querySelectorAll("button")].find((b) => b.textContent === "Choose folder")!.click());
    act(() => root!.unmount());
    root = undefined;
    expect(onReleaseCopyFolder).toHaveBeenCalledWith({ path: "/Volumes/SSD/NavAway", existed: true });
    expect(done).toHaveBeenCalledWith(null);
  });
});

describe("what a file is", () => {
  it("an audio file is neither a video nor has faces; a photo has faces and no proxy", () => {
    expect(fileLooks({ name: "voice.wav" })).toEqual({ video: false, visual: false });
    expect(fileLooks({ name: "IMG_1.HEIC" })).toEqual({ video: false, visual: true });
    expect(fileLooks({ name: "shot.CR3" })).toEqual({ video: false, visual: true });
    expect(fileLooks({ name: "stream.mkv" })).toEqual({ video: true, visual: true });
  });
});

describe("the answer as an add's options", () => {
  const remote = { start: { blur: false, proxy: false }, libraryBlurs: false, macRemote: true, onMac: false, hostsOriginals: false };
  const fromProxies = { ...remote, start: { blur: false, proxy: true } };
  it("Generate proxies ticked asks for one; what is sent is the library's Upload, while photos stay on Mac when originals aren't hosted", () => {
    expect(importOptions({ blur: false, proxy: true }, remote)).toEqual({ mac: false, macImages: true, blur: false, asFilmed: false, askBlur: false, proxy: "yes" });
    expect(importOptions({ blur: false, proxy: true }, { ...remote, hostsOriginals: true })).toEqual({ mac: false, blur: false, asFilmed: false, askBlur: false, proxy: "yes" });
    expect(importOptions({ blur: false, proxy: true }, { ...remote, readOnly: true })).toEqual({ mac: false, blur: false, asFilmed: false, askBlur: false, proxy: "yes" });
  });
  it("Upload to server unticked: indexed where it is and kept on this computer, even where the library keeps originals", () => {
    expect(importOptions({ blur: false, proxy: true, upload: false }, { ...remote, hostsOriginals: true })).toMatchObject({ mac: true, upload: "no" });
    expect(importOptions({ blur: false, proxy: true, upload: true }, { ...remote, hostsOriginals: true })).not.toHaveProperty("upload");
  });
  it("Generate proxies unticked: no proxy, and nothing sent where the library keeps only proxies", () => {
    expect(importOptions({ blur: false, proxy: false }, fromProxies)).toMatchObject({ mac: true, macImages: true, proxy: "no" });
    // a library that keeps originals still gets the original
    expect(importOptions({ blur: false, proxy: false }, { ...fromProxies, hostsOriginals: true })).toMatchObject({ mac: false, proxy: "no" });
  });
  it("Add as the sheet opened keeps no proxy answer: the file follows the library, so proxies turned on later cover it", () => {
    expect(importOptions({ blur: false, proxy: false }, remote)).not.toHaveProperty("proxy");
    expect(importOptions({ blur: false, proxy: true }, fromProxies)).not.toHaveProperty("proxy");
    // Blur faces ticked changes nothing about the proxy answer
    expect(importOptions({ blur: true, proxy: true }, fromProxies)).not.toHaveProperty("proxy");
  });
  it("both ticked where the library does neither: blur asked for and a proxy too without forcing Mac-only indexing", () => {
    expect(importOptions({ blur: true, proxy: true }, remote)).toEqual({ mac: false, macImages: true, blur: true, asFilmed: false, askBlur: true, proxy: "yes" });
  });
  it("Blur faces unticked where the library blurs: kept as filmed", () => {
    expect(importOptions({ blur: false, proxy: true }, { ...fromProxies, libraryBlurs: true, onMac: true })).toMatchObject({ mac: true, asFilmed: true });
  });
});
