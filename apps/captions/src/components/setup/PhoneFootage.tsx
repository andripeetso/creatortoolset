import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import type { AssetCard } from "@contracts/library";
import { firstDestination } from "@contracts/first-task";
import { currentProject, useWorkspace } from "@/lib/workspace";
import { listAssets, listLibraries, useLibraryChanges } from "@/lib/library";
import { createEmpty } from "@/lib/editor";
import { useFirstCreation } from "@/lib/first-task";
import { canChange, useMe } from "@/lib/auth";
import { Button } from "@/components/ui/button";

/** Keep the QR in ConnectStep. Show the actual version in the selected workspace when an upload arrives. */
export function PhoneFootage() {
  const workspace = useWorkspace(currentProject);
  const me = useMe();
  const navigate = useNavigate();
  const [clips, setClips] = useState<AssetCard[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const request = useRef(0);
  const baseline = useRef<Set<string> | null>(null);
  const begin = useFirstCreation();
  const read = useCallback(async () => {
    const ticket = ++request.current;
    try {
      const libraries = await listLibraries(workspace?.id);
      if (ticket !== request.current) return;
      const pages = await Promise.all(libraries.map((l) =>
        listAssets(l.id, { phone: "mine", kind: ["video"], sort: "new" })));
      if (ticket !== request.current) return;
      const videos = pages.flatMap((p) => p.items).sort((a, b) => (b.addedAt ?? 0) - (a.addedAt ?? 0));
      baseline.current ??= new Set(videos.map((v) => v.versionId));
      setClips(videos);
      setError("");
    } catch {
      if (ticket === request.current) setError("Check your connection, then refresh the list.");
    }
  }, [workspace?.id, me?.username]);
  useEffect(() => {
    baseline.current = null;
    setClips([]);
    void read();
    return () => { request.current++; };
  }, [read]);
  useLibraryChanges(() => void read());
  const open = async (clip: AssetCard) => {
    setBusy(true);
    setError("");
    try {
      const { attempt, current, write } = await begin(clip.versionId);
      if (!current()) return;
      const made = await createEmpty({ sources: [clip.versionId], sourceNames: [clip.title], complete: true, firstAttempt: attempt });
      const task = { kind: "edit" as const, id: made.id, draft: made.draft };
      if (current() && await write(task) && current()) navigate(firstDestination(task), { replace: true });
    } catch (e) { setError(e instanceof Error ? e.message : "The clip isn’t ready. Check the upload on your phone."); }
    finally { setBusy(false); }
  };
  return <section className="mb-4 grid gap-2 rounded-lg border p-4 text-sm">
    <p>After connecting, open {workspace?.name ?? "this workspace"} on your iPhone and upload a video to the Media Library.</p>
    {!clips.length && <p className="text-xs text-muted-foreground">No iPhone app? AirDrop the video to your Mac, then choose another source to open the file.</p>}
    {!!clips.length && <h3 className="font-medium">Your iPhone videos</h3>}
    {clips.map((clip) => <div className="flex items-center gap-2" key={clip.versionId}>
      {clip.thumbUrl && <img src={clip.thumbUrl} className="size-10 rounded object-cover" alt="" />}
      {!baseline.current?.has(clip.versionId) && <span className="font-medium text-emerald-500">Just uploaded</span>}
      <span className="min-w-0 flex-1 truncate">{clip.title}</span>
      {clip.state === "processing" && !clip.width ? "Reading…" : canChange(me, "editor") &&
        <Button size="sm" disabled={busy} onClick={() => void open(clip)}>Edit video</Button>}
    </div>)}
    {error && <p role="alert">{error}</p>}
    <div className="flex gap-2">
      <Button variant="outline" size="sm" onClick={() => { setError(""); void read(); }}>Refresh</Button>
      <Button variant="ghost" size="sm" onClick={() => navigate("/?setup=start", { replace: true })}>Choose another source</Button>
    </div>
  </section>;
}
