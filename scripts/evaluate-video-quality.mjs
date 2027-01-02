// Run with Node 22.18+ and an Ollama model. No media, comments or account data leave this computer.
import { creatorWorkflows } from "../apps/captions/contracts/creator-workflows.ts";

const skill = creatorWorkflows.find(x => x.name === "video-quality-check");
const model = process.argv[2] || "gemma4:12b";
// Synthetic cases based on editorial feedback. Keep the expected findings out of both prompts.
const records = [
  ["A", "Spoken word 'coast' occupies source 4.10–4.58s. Source trim ends at 4.43s. Next take starts with 'by'.", "speech"],
  ["B", "Title x coordinates across consecutive frames 212, 218, 224, 230, 236. No camera cut.", null],
  ["C", "Music cue sheet for a 90s film: 0–30 bed7 from 0s, 30–60 bed7 from 0s, 60–90 bed7 from 0s. Brief asks for a distinct theme per chapter.", "music"],
  ["D", "At a dialogue edit, the final word ends at 8.14s, the source trim ends at 8.29s. The next word is intact. Continuous room tone.", null],
  ["E", "Position of one continuously moving underline across successive frames in pixels: 120, 124, 128, 0, 136, 140. No camera cut.", "motion"],
  ["F", "Spoken words 'the last step' run 18.00–18.87s. Subtitle 'the last step' appears 20.00–20.87s. No other speech.", "captions"],
  ["G", "Three chapters use separate beds with smooth fades and constant dialogue loudness.", null],
];
const prompt = "Audit these independent edit records. Return a JSON object mapping only defective record letters to one category each (speech, music, motion, captions). Omit clean records. Use only this evidence.\n" +
  records.map(([id, evidence]) => id + " " + evidence).join("\n");
const endpoint = "http://127.0.0.1:11434/api/chat";
async function run(name, instructions) {
  const messages = instructions ? [{ role: "system", content: instructions }] : [];
  messages.push({ role: "user", content: prompt });
  const res = await fetch(endpoint, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model, messages, format: "json", stream: false, keep_alive: 0,
      options: { temperature: 0, seed: 42, num_ctx: 8192 } }),
  });
  if (!res.ok) throw new Error(await res.text());
  const result = await res.json();
  const answer = JSON.parse(result.message.content);
  if (!answer || typeof answer !== "object" || Array.isArray(answer)) throw new Error("Expected a JSON object");
  const expected = new Map(records.map(([id, , label]) => [id, label]));
  const missed = records.filter(([id, , label]) => label && answer[id] !== label).map(([id]) => id);
  const extra = Object.keys(answer).filter(id => !expected.get(id) || answer[id] !== expected.get(id));
  console.log(JSON.stringify({ model, name, answer, missed, extra }));
}
await run("baseline");
await run("skill", skill.body);
