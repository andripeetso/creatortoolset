// The Mac app runs dist/install.js for installs and updates while its window shows another server.
// Use the same operations as Settings → Providers on This Mac and stream Antigravity download progress.
import { installCli, updateCli } from "./lib/local-ai";
import { canUpdateProgram } from "../contracts/local-ai";
import { agyProgress } from "./lib/antigravity";

const id = process.argv[2] ?? "";
const operation = process.argv[3] === "update"
  ? canUpdateProgram(id) && updateCli(id)
  : ["claude", "codex", "gemini", "antigravity"].includes(id) && installCli(id);
if (!operation) {
  console.log(JSON.stringify({ ok: false, message: "This Mac cannot install or update that program." }));
  process.exit(2);
}
const tick = setInterval(() => {
  const p = agyProgress();
  if (p) console.log(JSON.stringify(p));
}, 400);
const r = await operation.catch((e: unknown) => ({ ok: false, message: e instanceof Error ? e.message : String(e) }));
clearInterval(tick);
console.log(JSON.stringify({ ok: r.ok, message: r.message }));
process.exit(r.ok ? 0 : 1);
