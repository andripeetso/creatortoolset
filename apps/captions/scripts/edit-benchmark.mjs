// Offline paired review. Keep the manifest, answer key and media out of source control.
import { execFileSync } from "node:child_process";
import { randomInt, randomUUID } from "node:crypto";
import { copyFileSync, constants, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const read = file => JSON.parse(readFileSync(file, "utf8"));
const escape = text => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const metrics = ["seconds", "cost", "corrections", "firstCutApproved", "unintendedChanges", "flags"];

export function prepare(manifest, folder) {
  const cases = read(manifest);
  if (!Array.isArray(cases) || !cases.length) throw Error("Expected a list of paired cases");
  const ids = new Set();
  const token = randomUUID();
  const key = [];
  const rows = [];
  for (const [index, item] of cases.entries()) {
    if (!item.brief?.trim() || !item.id || ids.has(item.id) || item.runs?.length !== 2 ||
        !item.runs.every(r => r.variant?.trim() && r.file && metrics.slice(0, -1).every(k =>
          r[k] == null || (k === "firstCutApproved" ? typeof r[k] === "boolean" : Number.isFinite(r[k]) && r[k] >= 0))) ||
        item.runs[0].variant === item.runs[1].variant) throw Error("Invalid pair at case " + (index + 1));
    ids.add(item.id);
    for (const run of item.runs) {
      const file = resolve(dirname(manifest), run.file);
      if (!statSync(file).isFile()) throw Error("Expected a video file at " + file);
    }
  }
  // Only remove a directory we created ourselves, including on a failed decode or copy.
  mkdirSync(folder);
  try {
    for (const [index, item] of cases.entries()) {
      const pair = randomInt(2) ? item.runs : [...item.runs].reverse();
      const reports = pair.map((run, side) => {
        const file = resolve(dirname(manifest), run.file);
        const out = join(folder, index + "-" + side + ".mp4");
        copyFileSync(file, out, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
        const qc = JSON.parse(execFileSync(process.execPath, [
          fileURLToPath(new URL("../public/helper/film-check.mjs", import.meta.url)), out,
        ], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }));
        return { ...run, flags: qc.issues.length, issues: qc.issues, duration: Number(qc.format.duration) };
      });
      key.push({ id: item.id, reports });
      rows.push(`<section><h2>Cut ${index + 1}</h2><p>${escape(item.brief)}</p><div>
        <video controls preload="metadata" src="${index}-0.mp4"></video>
        <video controls preload="metadata" src="${index}-1.mp4"></video></div>
        <label>Which cut serves the brief better? <select required><option value="">Choose</option>
        <option value="0">Left</option><option value="1">Right</option><option value="tie">Tie</option></select></label>
        <label>Notes <input></label></section>`);
    }
    writeFileSync(join(folder, "key.json"), JSON.stringify({ token, key }, null, 2), { mode: 0o600 });
    writeFileSync(join(folder, "review.html"), `<!doctype html><meta charset="utf-8"><title>Cut comparison</title>
    <style>body{margin:4vw auto;width:92%;max-width:1200px;font:16px system-ui;color:#efedeb;background:#171716}
    section{border-block-start:1px solid #454544;padding:1rem 0}div{display:flex;gap:2%}video{width:49%;max-height:60vh;background:black}
    label{display:inline-block;margin:1rem 1rem 1rem 0}select,button,input,textarea{padding:.6rem;border-radius:.5rem;font:inherit}textarea{width:95%}</style>
    <h1>Cut comparison</h1><form>${rows.join("")}<button>Show ballot</button></form><textarea hidden aria-label="Ballot"></textarea>
    <script>document.querySelector("form").onsubmit=e=>{
      e.preventDefault();
      const votes=Array.from(document.querySelectorAll("section"),s=>({pick:s.querySelector("select").value,note:s.querySelector("input").value}));
      const out=document.querySelector("textarea");out.hidden=false;out.value=JSON.stringify({token:"${token}",votes});out.select()
    }</script>`);
  } catch (error) {
    rmSync(folder, { recursive: true, force: true });
    throw error;
  }
}

export function score({ token, key }, ballot) {
  if (token !== ballot.token || ballot.votes.length !== key.length) throw Error("Ballot doesn't match this comparison");
  const groups = new Map();
  const cases = key.map(({ id, reports }, i) => {
    const { pick, note } = ballot.votes[i];
    if (!["0", "1", "tie"].includes(pick)) throw Error("Missing vote for " + id);
    reports.forEach((report, side) => {
      if (!groups.has(report.variant)) groups.set(report.variant, []);
      groups.get(report.variant).push({ ...report, win: pick === String(side), tie: pick === "tie" });
    });
    return { id, winner: reports[pick]?.variant ?? null, note, reports };
  });
  const totals = Array.from(groups, ([variant, runs]) => ({
    variant, runs: runs.length, wins: runs.filter(r => r.win).length, ties: runs.filter(r => r.tie).length,
    means: Object.fromEntries(metrics.map(m => {
      const values = runs.filter(r => r[m] != null).map(r => Number(r[m]));
      return [m, { observed: values.length, mean: values.length ? values.reduce((a, b) => a + b) / values.length : null }];
    })),
  }));
  return { totals, cases };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [mode, file, target] = process.argv.slice(2);
  if (mode === "prepare") prepare(resolve(file), resolve(target));
  else if (mode === "score") console.log(JSON.stringify(score(read(join(file, "key.json")), read(target)), null, 2));
  else throw Error("Use prepare MANIFEST NEW_FOLDER or score FOLDER BALLOT");
}
