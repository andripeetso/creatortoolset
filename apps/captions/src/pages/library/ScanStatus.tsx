import { useState } from "react";
import { requestFolderScan } from "@/lib/library";
import { thisMacDevice } from "@/lib/providers";
import type { LibraryScan, ScanCounts, WatchStatus } from "@contracts/library";
import type { StorageFolder } from "@contracts/storage";
import { Button } from "@/components/ui/button";

export function scanSummary(found: number, counts: ScanCounts, failed = 0) {
  return [
    found.toLocaleString() + " found",
    counts.known && counts.known.toLocaleString() + " already known",
    counts.indexed && counts.indexed.toLocaleString() + " indexed",
    counts.excluded && counts.excluded.toLocaleString() + " excluded",
    counts.settling && counts.settling.toLocaleString() + " waiting for files to finish copying",
    failed && failed.toLocaleString() + (failed === 1 ? " problem" : " problems"),
  ].filter(Boolean).join(" · ");
}

export function readerLine(s: LibraryScan): string {
  if (s.access === "needs_ok") return `Allow ${s.computer} to read ${s.name}`;
  if (s.access === "disk_away") return `Connect the drive with ${s.name} to ${s.computer}`;
  if (s.access === "not_found") return `${s.name} is missing on ${s.computer}`;
  if (s.counts && s.found) {
    const action = !s.finished ? `Reading ${s.name} on ${s.computer}` : s.failed ? `Check ${s.name} on ${s.computer}` : `${s.name} on ${s.computer}`;
    return action + " · " + scanSummary(s.found, s.counts, s.failed);
  }
  if (s.failed) return `${s.computer} couldn’t finish reading ${s.name} · ${s.failed} ${s.failed === 1 ? "problem" : "problems"}`;
  if (s.requested && !s.started) return `Scan requested · Waiting for ${s.computer} to read ${s.name}`;
  if (!s.updated) return `Waiting for ${s.computer} to read ${s.name}`;
  if (!s.finished) return `Reading ${s.name} on ${s.computer}${s.found ? " · " + s.found.toLocaleString() + " files found" : ""}`;
  return s.found ? `${s.name} · ${s.found.toLocaleString()} files checked on ${s.computer}` : `No supported files found in ${s.name}`;
}

export function RequestScan({ id, reader, refresh }: { id: string; reader: LibraryScan; refresh?: () => void }) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const request = async () => {
    setBusy(true);
    setFailed(false);
    try {
      await requestFolderScan(id, reader.folder);
      refresh?.();
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex items-center gap-2">
      {failed && <span role="alert">Could not request a scan</span>}
      <Button size="sm" variant="outline" disabled={busy} onClick={() => void request()}>
        {reader.requested && !reader.started ? "Request again" : "Request scan"}
      </Button>
    </div>
  );
}

export function ScanStatus({
  id,
  watch,
  sources,
  refreshFailed,
  retry,
  folders,
  scan,
  empty,
}: {
  id: string;
  watch?: WatchStatus | null;
  sources: StorageFolder[];
  refreshFailed: boolean;
  retry: () => void;
  folders: () => void;
  scan?: () => void;
  empty: boolean;
}) {
  const readers = watch?.scans ?? [];
  const issue = readers.find((s) => s.failed || (s.access && s.access !== "ok"));
  const active = issue ?? readers.find((s) => !s.finished || s.counts?.settling);
  const local = watch?.folders ?? [];
  const missing = local.find((f) => !f.found || f.failed);
  const fallback = sources[0];
  const reader = active ?? (empty ? readers[0] : undefined);
  const remote = reader?.host && reader.host !== thisMacDevice() && !missing;
  const line = refreshFailed
    ? "Could not check Source media folders"
    : missing
      ? missing.found && missing.failed
        ? `${missing.failed} ${missing.failed === 1 ? "file" : "files"} couldn’t be read`
        : `Check the drive with ${missing.path.split("/").pop()}`
      : active
        ? readerLine(active)
        : !empty
          ? null
          : local.some((f) => f.scanned === false)
            ? "Waiting for this computer to check your folders"
            : local.some((f) => f.adding)
              ? null
              : readers.length
                ? readerLine(readers.find((s) => s.found) ?? readers[0]!)
                : local.some((f) => f.scanned)
                  ? local.some((f) => f.files)
                    ? "Files found · Check Library status"
                    : "No supported files found in your folders"
                  : !local.length && fallback
                    ? readerLine({
                        name: fallback.origin.path.split("/").pop() || fallback.name,
                        folder: fallback.id,
                        computer: "your computer",
                        access: fallback.folderState,
                      })
                    : null;
  if (!line) return null;
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-md bg-muted px-3 py-2 text-sm">
      <span role="status" className="min-w-0 flex-1 break-words">
        {line}
      </span>
      {refreshFailed ? (
        <Button size="sm" variant="outline" onClick={retry}>
          Retry
        </Button>
      ) : (
        <>
          <Button size="sm" variant="ghost" onClick={folders}>
            Check folders
          </Button>
          {remote ? (
            <RequestScan key={reader.folder} id={id} reader={reader} refresh={retry} />
          ) : (
            scan && (
              <Button size="sm" variant="outline" onClick={scan}>
                {issue || missing ? "Retry" : "Look for new files"}
              </Button>
            )
          )}
        </>
      )}
    </div>
  );
}
