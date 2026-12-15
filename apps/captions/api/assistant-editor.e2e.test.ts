import { existsSync } from "node:fs";
import { build } from "esbuild";
import { chromium, webkit } from "playwright-chromium";
import { expect, it } from "vitest";

// Real editing commands exercise the browser's undo stack, clipboard and range
// behaviour. The page and its app code are served entirely from memory.
const harness = `
import { createRoot } from "react-dom/client";
import { useRef, useState } from "react";
import { MessageEditor } from "./src/components/assistant/MessageEditor";
import { EMPTY_DRAFT } from "./src/components/assistant/draft";
import { insertAt, sentInline } from "./src/components/assistant/draft-inline";
import { finishAttachments } from "./src/components/assistant/read-attachments";
import { loadQueue, saveQueue } from "./src/components/assistant/assistant-queue";

const image = { name: "shot.png", type: "image/png", data: document.createElement("canvas").toDataURL().split(",")[1] };
window.roundTrip = async () => {
  const write = Storage.prototype.setItem;
  Storage.prototype.setItem = function (k,v) {
    if (v.includes(image.data)) throw Error("No room for pictures");
    write.call(this, k, v);
  };
  try {
    const queue = [{id:"q",chat:"c",text:"here",images:[image],inline:[{kind:"images",at:4,index:0}]}];
    if (!await saveQueue(queue)) return false;
    const restored = await loadQueue();
    await saveQueue([]);
    return restored[0].images?.[0].data === image.data && restored[0].inline[0].at === 4 && !(await loadQueue()).length;
  } finally { Storage.prototype.setItem = write; }
};
function Box() {
  const [d, set] = useState(EMPTY_DRAFT);
  const insertion = useRef(null);
  const editor = useRef(null);
  const begin = () => {
    const point = insertion.current("drop");
    set(cur => insertAt(cur, {key:"drop",kind:"pending",name:image.name}, point));
  };
  const finish = () => set(cur => finishAttachments(cur,"drop",{items:[{ image }],folders:[],problems:new Set()}));
  window.finishDrop = finish;
  return <>
    <MessageEditor ref={editor} insertion={insertion} draft={d} setDraft={set}
      onKey={()=>{}} onOpen={()=>{}} onCaret={()=>{}} onPaste={()=>false} />
    <button onClick={begin}>Drop</button>
    <button onClick={()=>editor.current.remove("drop")}>Remove</button>
    <output>{JSON.stringify([d.text, d.images.map(im=>im.name), sentInline(d)?.map(m=>m.at)])}</output>
  </>;
}
createRoot(document.getElementById("root")).render(<Box />);
`;

for (const engine of [webkit, chromium]) {
  it.skipIf(!existsSync(engine.executablePath()))(`${engine.name()} retains files across selection, clipboard, undo and storage overflow`, async () => {
    const js = await build({
      stdin: { contents: harness, loader: "tsx", resolveDir: process.cwd() },
      bundle: true, write: false, jsx: "automatic", tsconfig: "tsconfig.app.json",
      define: { "import.meta.env.DEV": "false" }, logLevel: "silent",
    });
    const browser = await engine.launch();
    try {
      const page = await browser.newPage();
      await page.route("http://localhost/**", (route) => route.fulfill({
        contentType: "text/html",
        body: '<style>[role=textbox]{min-height:30px;white-space:pre-wrap}[data-attachment]{display:inline-flex}img{width:16px}</style><div id="root"></div>',
      }));
      await page.goto("http://localhost/");
      await page.addScriptTag({ content: js.outputFiles[0]!.text });
      const key = (k: string) => page.keyboard.press(k);
      const check = async (text: string, offsets: number[]) => {
        await expect.poll(async () => JSON.parse((await page.locator("output").textContent())!))
          .toEqual([text, offsets.map(() => "shot.png"), offsets]);
      };
      await page.getByRole("textbox").click();
      await page.keyboard.type("Keep these words");
      await page.getByText("Drop", { exact: true }).click();
      await page.locator("[data-kind=pending]").waitFor();
      await key("Home");
      for (let i = 0; i < 4; i++) await key("Shift+ArrowRight");
      await page.evaluate("finishDrop()");
      await page.locator("[data-kind=images]").waitFor();
      expect(await page.evaluate(() => window.getSelection()?.toString())).toBe("Keep");
      await page.keyboard.type("Change");
      await check("Change these words", [18]);
      await page.getByText("Remove", { exact: true }).click();
      await check("Change these words", []);
      await key("ControlOrMeta+z");
      await check("Change these words", [18]);
      await key("ControlOrMeta+a");
      await key("ControlOrMeta+x");
      await check("", []);
      await key("ControlOrMeta+v");
      await check("Change these words", [18]);
      await key("ControlOrMeta+a");
      await page.keyboard.type("Replace");
      await check("Replace", []);
      await key("ControlOrMeta+z");
      await check("Change these words", [18]);
      await key("End");
      await key("Backspace");
      await check("Change these words", []);
      await key("ControlOrMeta+z");
      await check("Change these words", [18]);
      await key("ControlOrMeta+a");
      await key("ControlOrMeta+x");
      await check("", []);
      await page.keyboard.type("See  here");
      await key("Home");
      for (let i = 0; i < 4; i++) await key("ArrowRight");
      await key("ControlOrMeta+v");
      await check("See Change these words here", [22]);
      await key("ControlOrMeta+z");
      await check("See  here", []);
      await key("ControlOrMeta+Shift+z");
      await check("See Change these words here", [22]);
      await page.keyboard.type("!");
      await check("See Change these words! here", [22]);
      expect(await page.evaluate("roundTrip()")).toBe(true);
    } finally {
      await browser.close();
    }
  }, 30_000);
}
