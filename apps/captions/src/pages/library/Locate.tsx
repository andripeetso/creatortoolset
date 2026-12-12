import { useEffect, useRef, useState } from "react";
import { FolderSearch } from "lucide-react";
import { Button } from "@/components/ui/button";
import { confirmDialog } from "@/lib/dialogs";
import { deviceHere } from "@/lib/onMac";
import { thisMacDevice } from "@/lib/providers";
import { chooseFolderOnMac, importLocate, macImports } from "@/lib/thisMac";

/**
 * Locate… on a clip whose original is gone from where the library has it (api/library/locate.ts): the person picks the
 * folder it is in now, their Mac fingerprints the files of the right sizes there, and every gone file found in it
 * reconnects at once (a teammate's clip: this computer's own way to it). Only in the Mac app: a browser cannot read a folder's paths. A clip on a Mac shows it once
 * that Mac says the file is not where the library has it; a clip missing from this server's disk shows it at once.
 */

type Locatable = { id: string; path: string; bytes: number };

async function locatable(libraryId: string, q: Record<string, string>): Promise<Locatable[]> {
  const r = await fetch(`/api/library/${libraryId}/locate?${new URLSearchParams(q)}`);
  if (!r.ok) throw new Error("Could not read missing files");
  return ((await r.json()) as { files: Locatable[] }).files;
}

export function Locate({ libraryId, versionId, missing, onMac }: { libraryId: string; versionId: string; missing: boolean; onMac: boolean }) {
  const [gone, setGone] = useState(missing);
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<string | null>(null);
  const here = macImports();
  const run = useRef(0);
  useEffect(() => {
    setBusy(false);
    return () => { run.current++; };
  }, [libraryId, versionId]);

  useEffect(() => {
    setGone(missing);
    setSaid(null);
    if (!here || missing || !onMac) return;
    let live = true;
    void locatable(libraryId, { versionId, only: "1", device: thisMacDevice() ?? "" })
      .then((files) => (files.length ? importLocate(files) : null))
      .then((r) => live && r && setGone(r.gone.includes(versionId)))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [here, libraryId, versionId, missing, onMac]);

  if (!here || !gone) return null;

  const locate = async () => {
    const current = ++run.current;
    setBusy(true);
    setSaid(null);
    try {
      const folder = await chooseFolderOnMac();
      if (!folder || run.current !== current) return;
      const device = (await deviceHere()) ?? "";
      const files = await locatable(libraryId, { versionId, device });
      if (run.current !== current) return;
      const found = await importLocate(files, folder);
      if (run.current !== current) return;
      const post = (action: "preview" | "apply", scan: typeof found, revision?: string) => fetch(`/api/library/${libraryId}/locate/${action}`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ versionId, device: device || undefined, gone: scan.gone, files: scan.files, revision }),
      });
      const preview = await post("preview", found);
      if (!preview.ok) throw new Error("Could not check these files. Check the server and retry.");
      const { matches, ambiguous, unmatched, revision } = await preview.json() as {
        matches: { from: string; to: string }[]; ambiguous: number; unmatched: number; revision: string;
      };
      if (run.current !== current) return;
      const counts = `${matches.length} matched · ${ambiguous} with multiple matches · ${unmatched} missing`;
      if (!matches.length) { setSaid(counts); return; }
      const asked = files.find(f => f.id === versionId)?.path;
      const example = matches.find(m => m.from === asked) ?? matches[0]!;
      if (!await confirmDialog({ title: "Reconnect matching files?", ok: "Reconnect",
        body: [counts, example.from, "→ " + example.to, "Only unique matches will change. The files stay where they are."].join("\n") })) return;
      if (run.current !== current) return;
      // Re-read the complete folder. A new second match also invalidates the preview.
      const checked = await importLocate(files, folder);
      if (run.current !== current) return;
      const r = await post("apply", checked, revision);
      const body = (await r.json().catch(() => ({}))) as { reconnected?: number; error?: string };
      if (run.current !== current) return;
      if (!r.ok) throw new Error(body.error ?? "Could not locate the file");
      const n = body.reconnected ?? 0;
      setSaid(n ? `${n} ${n === 1 ? "file" : "files"} found` : "No matching files in that folder");
    } catch (e) {
      if (run.current === current) setSaid(e instanceof Error ? e.message : String(e));
    } finally {
      if (run.current === current) setBusy(false);
    }
  };

  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button size="sm" variant="outline" disabled={busy} onClick={() => void locate()}>
        <FolderSearch className="h-4 w-4" />
        {busy ? "Checking files…" : "Find missing files"}
      </Button>
      {said && <span role="status" className="text-xs text-muted-foreground">{said}</span>}
    </div>
  );
}
