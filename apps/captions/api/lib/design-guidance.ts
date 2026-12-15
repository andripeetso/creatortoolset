import type { SessionUser } from "../users";
import { currentWorkspaceId, explicitWorkspaceId, workspaceScope } from "./workspace-scope";

export const LOOK_LISTED = 600;

/** A piece can be in another workspace than the one open now. A chat stays in its own workspace. */
export async function inDesignWorkspace<T>(user: SessionUser, project: string | undefined, read: () => Promise<T>) {
  const scope = workspaceScope.getStore();
  if (project && scope?.turn && scope.id !== project) return;
  const id = project ? await explicitWorkspaceId(user, project) : await currentWorkspaceId(user);
  if (project && !id) return;
  return id ? workspaceScope.run({ ...scope, id }, read) : read();
}

/** Shared by a new canvas, the page editor and the Mac Designer. */
export const DESIGN_VIEWING = `Judge the design at its viewing size, such as a phone feed for a carousel. Can people comfortably read the words, including labels? Does the space feel intentional, or has a box stretched around a few words? For a saved design, design_get with preview_width (for example 360) shows smaller copies. Full resolution helps with detail.`;

export const DESIGN_SOURCES = `Verify sources before describing a photo as documentary. Call generated reconstructions illustrations and identify them on the image when readers could mistake them for evidence.`;

export const NATIVE_VIEWING = `${DESIGN_VIEWING} To organize rows of alternatives on the canvas, use object.wrapInSection with the slide ids and a name. A section is only for organization. Export each slide inside it separately with ct-designer export <file> --node <frame id> --out <slide.png> in the listed frame order. A folder export can miss slides in sections. For drafts, ct-designer export <file> --scale 0.33333333 --out <preview-folder> turns 1080 pixels into 360. With custom fonts, resize a copy of the PNG exported with the fonts loaded. Deliver full-size exports. ${DESIGN_SOURCES} Prefix image layer names with [Generated], [AI-edited] or [Source] followed by a known credit to keep that history in the file.`;
