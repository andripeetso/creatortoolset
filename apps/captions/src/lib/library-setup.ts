import type { LibrarySetupRequest } from "@contracts/library-setup";
import type { LibrarySummary } from "@contracts/library";
import { call } from "@/components/settings/StorageRows";

export const saveSetup = (libraryId: string, request: LibrarySetupRequest) =>
  call<LibrarySummary>(`/api/library/${libraryId}/setup`, "POST", request, request.workspace);
