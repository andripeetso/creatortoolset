import { expect, it } from "vitest";
import { EMPTY_DRAFT, MAX_FOLDERS } from "./draft";
import { insertAt } from "./draft-inline";
import { finishAttachments, readAttachments } from "./read-attachments";

it("counts unique folders and reports those that cannot fit", async () => {
  const draft = insertAt(EMPTY_DRAFT, { key: "drop", kind: "pending", name: "Folders" });
  const paths = Array.from({ length: MAX_FOLDERS }, (_, i) => `/folder-${i}`);
  const batch = await readAttachments({ files: [], folders: [paths[0]!, ...paths, "/extra"] }, draft);
  const next = finishAttachments(draft, "drop", batch);
  expect(next.folders).toEqual(paths);
  expect(next.inline).toHaveLength(MAX_FOLDERS);
  expect([...batch.problems]).toEqual([`Send up to ${MAX_FOLDERS} folders at a time`]);
});
