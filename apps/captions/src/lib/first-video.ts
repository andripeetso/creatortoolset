import { firstWriter } from "./first-task";
import { canChange, useAuth } from "./auth";
import { createEmpty, footageTarget } from "./editor";
import { changeFolderItems, getAsset, listLibraries, macIndexOnly, uploadFile } from "./library";
import { importPlace } from "@/pages/library/Import";
import { useWorkspace } from "./workspace";
import type { Word } from "./types";

export function sampleWords(): Word[] {
  const words: Word[] = [];
  for (const [start, line] of [[0.2, "Just before sunrise."], [3, "A breath of wind."], [6, "The world falls away."], [9, "And we float."]] as const) {
    const tokens = line.split(" ");
    const length = 2.6 / tokens.length;
    tokens.forEach((text, i) => words.push({ id: words.length, text, start: start + length * i, end: start + length * (i + 1) }));
  }
  return words;
}

export type Shape = "wide" | "tall" | "square";
export const shapeOf = (w: number, h: number): Shape => w > h ? "wide" : w === h ? "square" : "tall";

export async function assemble(files: File[], shape: Shape | undefined, show: (s: string) => void, live: () => boolean, firstAttempt?: string) {
  const workspace = useWorkspace.getState().currentProjectId;
  const user = useAuth.getState().me;
  if (!canChange(user, "media") || !canChange(user, "editor")) throw new Error("You need edit access to the Media Library and Editor.");
  const check = () => {
    if (!live() || useAuth.getState().me?.username !== user?.username || workspace !== useWorkspace.getState().currentProjectId)
      throw new Error("The workspace changed.");
  };
  const [target, libraries] = await Promise.all([footageTarget(), listLibraries()]);
  check();
  const { collectionId, libraryId } = target;
  const copy = !!libraries.find((l) => l.id === libraryId)?.settings.copyImports;
  const onMac = await macIndexOnly(libraryId);
  const versions = new Set<string>();
  for (const [i, file] of files.entries()) {
    check();
    const label = (i + 1) + " of " + files.length + " · " + file.name;
    show(label);
    const at = onMac ? await importPlace(libraryId, file, undefined, undefined, workspace ?? undefined, copy) : undefined;
    check();
    const added = await uploadFile(libraryId, file, (sent, here) => show(label + (here ? "" : " · " + Math.round(sent / file.size * 100) + "%")), collectionId, at, { onMac });
    check();
    const id = added.assetId ?? added.duplicateOf;
    if (!id) throw new Error("Could not add " + file.name + " to the Media Library.");
    await changeFolderItems(libraryId, collectionId, [id], true);
    check();
    let asset = await getAsset(libraryId, id);
    // A successful import precedes the library probe. Wait for dimensions, not for
    // proxies or transcription. Never retry the create request (it may have succeeded).
    if (!asset.width && asset.state === "processing") {
      show("Reading " + file.name + "…");
      const start = Date.now();
      while (!asset.width && asset.state === "processing") {
        await new Promise((resolve) => setTimeout(resolve, 500));
        check();
        asset = await getAsset(libraryId, id);
        if (Date.now() - start > 10_000) show("Waiting for " + file.name + ". Check Media Library work on your computer.");
      }
    }
    if (!asset.width) throw new Error("Check " + file.name + " in the Media Library. Its picture is unavailable.");
    if (versions.has(asset.versionId)) throw new Error(file.name + " is already in this cut. Remove the duplicate and try again.");
    versions.add(asset.versionId);
  }
  check();
  show("Putting the clips in order…");
  return createEmpty({ sources: [...versions], shape, complete: true, firstAttempt });
}

export async function rememberEdit(made: { id: string; draft: string }) {
  const write = await firstWriter();
  return write({ kind: "edit", id: made.id, draft: made.draft });
}
