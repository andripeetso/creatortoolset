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

export const CAROUSEL_SECTIONS = `In ct-designer, give every carousel version its own named Section, including the first or only version. Lay its slide frames out left to right in one row and wrap them together once. For example, use {"command":"object.wrapInSection","params":{"ids":[2,3],"name":"Version 1"}} with that row's actual frame IDs and a descriptive name. Put alternatives in separate rows. Use the Section's name and colour for organization. Avoid loose backdrop rectangles and label layers. On revisions, reuse the existing Section and keep the user's artwork intact. To append a slide, read the Section and last frame with node.get. Grow the Section width by the new slide width plus the gap with node.set, leaving its position and height unchanged. Create the new frame with that Section as parent, at the previous frame's local y and its right edge plus the gap. Preserve all four margins. A tight resize would erase the padding.`;

export const NATIVE_VIEWING = `${CAROUSEL_SECTIONS} Batch the slide exports in one ct-designer run script.json --in <file>. Use one step per frame, for example {"command":"file.export","params":{"ids":[2],"format":"png","path":"/work/slide-01.png"}}. Use actual frame IDs and separate absolute paths. Load custom fonts in this same script. Keep Sections out of the PNG and MP4 lists. For design_file, keep each Section together, top to bottom then left to right, with slides left to right within each Section. Keep PNGs and videos in the same order. ${DESIGN_VIEWING} For drafts, set "scale":0.33333333 in file.export params to preview 1080 pixels at 360. With custom fonts, resize a copy of the PNG exported with the fonts loaded. Deliver full-size exports. ${DESIGN_SOURCES} Prefix image layer names with [Generated], [AI-edited] or [Source] followed by a known credit to keep that history in the file.`;
