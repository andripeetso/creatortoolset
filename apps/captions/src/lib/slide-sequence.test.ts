import { expect, it } from "vitest";
import { importTimeline } from "@contracts/timeline-import";
import { slideSequence } from "./slide-sequence";

it("imports a mixed slide sequence as editable clips with sound at the corresponding cut", () => {
  const edit = slideSequence("d", "Slides", "v1", [
    { name: "Title", id: 11, w: 1080, h: 1350, file: "Title.png", holdMs: 1500 },
    { name: "Reveal", id: 9, w: 1080, h: 1350, file: "Reveal.mp4", ms: 2400, video: true },
  ]);
  const timeline = importTimeline("Slides.otio", edit);
  expect(timeline.fps).toBe(30);
  expect(timeline.tracks.find((t) => t.id === "V1")?.items.map((i) => [i.rec, i.len])).toEqual([[0, 45], [45, 72]]);
  expect(timeline.tracks.find((t) => t.id === "A1")?.items[0]).toMatchObject({ rec: 45, len: 72 });
  expect(JSON.parse(edit).tracks.children[0].children[1].metadata.designer).toMatchObject({ revision: "v1", frame: 9 });
});
