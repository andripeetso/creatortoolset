import type { LibraryEstimate, LibrarySettings, WatchModel } from "./library";
import type { FolderPlan } from "./storage";

/** Reuse the operation id only for an exact retry, including the revision the person reviewed. */
export interface LibrarySetupRequest {
  operationId: string;
  workspace: string | null;
  expectedSettings: LibrarySettings;
  folders?: FolderPlan;
  settings: Partial<LibrarySettings>;
}

export interface SetupEstimate extends LibraryEstimate {
  proposal?: {
    hourUsd?: number;
    needs: string[];
    watchModel?: WatchModel;
    existingSeconds?: number;
  };
}
