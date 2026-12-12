import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { bytesLabel } from "@/components/settings/KeptRows";
import { call } from "@/components/settings/StorageRows";
import { canChange, useMe } from "@/lib/auth";
import { useWorkspace } from "@/lib/workspace";
import { useLiveStatus } from "../useLiveStatus";
import type { HostingInventory, HostingPreview, ObjectCheck, ObjectCount } from "@contracts/library-hosting";
import type { LibrarySummary } from "@contracts/library";
import { Switch } from "@/components/ui/switch";
import { Row } from "@/components/settings/ui";
import { HOSTED_DEFAULT, HOSTED_OFF, LIBRARY_WORDS, hostedOn, type HostedMix } from "@contracts/library";

type Part = { key: keyof HostedMix; label: string; tip: string };
const FINALS: Part = { key: "finals", label: LIBRARY_WORDS.finalExportsUpload.label, tip: LIBRARY_WORDS.finalExportsUpload.tip };
const PROXIES: Part = { key: "proxies", label: LIBRARY_WORDS.proxies, tip: LIBRARY_WORDS.proxiesUpload.tip };
const ORIGINALS: Part = { key: "originals", label: LIBRARY_WORDS.originals, tip: LIBRARY_WORDS.originalsUpload.tip };
// under Blur faces, in the order of the chain (Original → Blurred copy → Proxy): the Originals part is the Blurred row
const BLURRED: Part = { key: "originals", label: LIBRARY_WORDS.blurred, tip: LIBRARY_WORDS.blurredUpload.tip };

/**
 * Hosted media (setup step 5 and the owner page): the Upload to server master first, and while it is on, Final exports,
 * Proxies and Originals in any mix. The master off sends nothing up; on again it brings back the mix it had (in this
 * view), else Final exports only. All three off is the master off. Rendered inside a Card.
 * Proxies shows only while proxies are made (`proxies`: Generate proxies on), in every library; turning Generate proxies
 * off turns that part off where the switch is (LibrarySettings setProxy, Setup).
 */
export function HostedSwitches({ value, onChange, blurFaces, onBlurFaces, proxies = true }: { value: HostedMix; onChange: (m: HostedMix) => void; blurFaces?: boolean; onBlurFaces?: (on: boolean, m: HostedMix) => void; proxies?: boolean }) {
  const last = useRef<HostedMix | null>(hostedOn(value) ? value : null);
  const on = hostedOn(value);
  const master = (v: boolean) => {
    if (!v) last.current = value;
    // the mix brought back never turns on Proxies while its row is not shown
    const back = last.current && { ...last.current, proxies: proxies && last.current.proxies };
    onChange(v ? (back && hostedOn(back) ? back : HOSTED_DEFAULT) : HOSTED_OFF);
  };
  return (
    <>
      {onBlurFaces && (
        <Row
          title={LIBRARY_WORDS.blurFaces.label}
          tip={LIBRARY_WORDS.blurFaces.tip}
          control={<Switch aria-label={LIBRARY_WORDS.blurFaces.label} checked={!!blurFaces} onCheckedChange={(v) => onBlurFaces(v, value)} />}
        />
      )}
      <Row title={LIBRARY_WORDS.uploadToServer} control={<Switch aria-label={LIBRARY_WORDS.uploadToServer} checked={on} onCheckedChange={master} />} />
      {on &&
        (blurFaces ? [FINALS, BLURRED, PROXIES] : [FINALS, PROXIES, ORIGINALS])
          // a Proxies part stored on from before (Generate proxies off) stays in sight, so it can be turned off
          .filter((p) => proxies || value.proxies || p !== PROXIES)
          .map((p) => (
          <Row
            key={p.key}
            className="pl-8 sm:pl-10"
            title={p.label}
            tip={p.tip}
            control={<Switch aria-label={p.label} checked={value[p.key]} onCheckedChange={(v) => onChange({ ...value, [p.key]: v })} />}
          />
        ))}
    </>
  );
}

const size = (bytes: number) => bytes < 1000 ? `${bytes} B` : bytesLabel(bytes);
const files = (n: number) => `${n.toLocaleString()} ${n === 1 ? "file" : "files"}`;
const observed = (o: ObjectCount) => [
  o.files || !o.unknown ? `${files(o.files)} · ${size(o.bytes)}` : "",
  o.unknown ? `${o.unknown} unchecked` : "",
  o.missing ? `${o.missing} missing` : "",
].filter(Boolean).join(" · ");

type InventoryProps = { library: LibrarySummary; workspace?: string | null };

export function HostedInventory({ library, workspace }: InventoryProps) {
  const id = useWorkspace((s) => workspace === undefined ? s.currentProjectId : workspace);
  const { upload, finalsUpload, proxy, blurFaces } = library.settings;
  return <Inventory key={JSON.stringify([library.id, id, upload, finalsUpload, proxy, blurFaces])} library={library} workspace={id} />;
}

function Inventory({ library, workspace }: InventoryProps) {
  const base = `/api/library/${encodeURIComponent(library.id)}/hosting`;
  const { data, error, refresh } = useLiveStatus(library.id, () => call<HostingInventory>(`${base}/inventory`, "GET", undefined, workspace));
  const who = useWorkspace((s) => s.projects.find((p) => p.id === workspace)?.name) ?? library.name;
  const writable = canChange(useMe(), "media") && !!data?.owner && !library.readOnly;
  const [preview, setPreview] = useState<HostingPreview | null>(null);
  const [busy, setBusy] = useState("");
  const [notice, setNotice] = useState("");
  const current = useRef(0);
  useEffect(() => () => { current.current++; }, []);
  const run = async (action: "preview" | "check" | "start" | "stop") => {
    if (busy || !writable) return;
    const seq = ++current.current;
    setBusy(action);
    setNotice("");
    setPreview(null);
    try {
      if (action === "preview") {
        const next = await call<HostingPreview>(`${base}/preview`, "GET", undefined, workspace);
        if (current.current === seq) setPreview(next);
      } else if (action === "check") {
        let after: string | null = "";
        let checked = 0, errors = 0;
        do {
          const page: ObjectCheck = await call<ObjectCheck>(`${base}/check`, "POST", { after }, workspace);
          if (seq !== current.current) return;
          checked += page.checked;
          errors += page.errors;
          after = page.next;
          setNotice(`${checked - errors} checked${errors ? ` · Could not check ${errors}` : ""}`);
        } while (after);
      } else {
        const result = await call<{ queued?: number; stopped?: number }>(`${base}/${action}`, "POST", { token: preview?.token }, workspace);
        if (seq === current.current) setNotice(action === "start" ? `${files(result.queued ?? 0)} queued` : `${files(result.stopped ?? 0)} stopped`);
      }
      if (action !== "preview" && seq === current.current) await refresh();
    } catch (e) {
      if (seq === current.current) setNotice(e instanceof Error ? e.message : "Could not update hosted files");
    } finally {
      if (seq === current.current) setBusy("");
    }
  };
  if (!data) return <Row title={error ? "Could not load hosted files" : "Checking hosted files…"} control={error && <Button size="sm" variant="outline" onClick={() => void refresh()}>Retry</Button>} />;
  const { jobs } = data;
  return (
    <>
      <Row title="Stored originals" description={`${data.server} · ${data.originalsStore}`} control={observed(data.originals)} />
      <Row title="Stored proxies" description={data.proxiesStore} control={observed(data.proxies)} />
      {data.temporary.files > 0 && <Row title="From iPhone" description={data.temporary.verified === undefined ? "Temporary copies on the server" : [
        data.temporary.verified > 0 && `${files(data.temporary.verified)} verified on a computer · Temporary copies still on the server`,
        data.temporary.files > data.temporary.verified && `${files(data.temporary.files - data.temporary.verified)} waiting for verification`,
      ].filter(Boolean).join(" · ")} control={`${files(data.temporary.files)} · ${size(data.temporary.bytes)}`} />}
      {data.linked > 0 && <Row title="Read from folders" description="No extra storage used" control={files(data.linked)} />}
      {data.cached > 0 && <Row title="Proxies on computers" control={files(data.cached)} />}
      {error && <Row title="Showing the last check" control={<Button size="sm" variant="outline" onClick={() => void refresh()}>Retry</Button>} />}
      {writable && jobs && (
        <Row
          title="Existing files"
          description="Changing the switches applies to new files. Review older files before uploading."
          status={notice && <span role="status">{notice}</span>}
          control={
            <span className="flex flex-wrap gap-2">
              <Button variant="outline" size="sm" disabled={!!busy} onClick={() => void run("check")}>{busy === "check" ? "Checking…" : "Check storage"}</Button>
              {!preview && <Button variant="outline" size="sm" disabled={!!busy} onClick={() => void run("preview")}>
                {busy === "preview" ? "Checking…" : jobs.stopped ? "Resume uploads" : jobs.failed ? "Retry uploads" : "Upload missing files"}
              </Button>}
            </span>
          }
        >
          {jobs.queued + jobs.running + jobs.stopped + jobs.failed > 0 && (
            <div className="mt-2 flex flex-wrap items-center gap-2 text-sm">
              <span>{jobs.queued} queued · {jobs.running} uploading · {jobs.stopped} stopped · {jobs.failed} failed</span>
              {jobs.queued > 0 && <Button variant="outline" size="sm" disabled={!!busy} onClick={() => void run("stop")}>Stop queued uploads</Button>}
            </div>
          )}
          {preview && (
            <div className="mt-3 space-y-2 text-sm">
              <div className="font-medium">{who} · {data.server}</div>
              <p>{files(preview.files)} selected, including {preview.finals} final exports</p>
              <p>{preview.originals} originals · {size(preview.originalBytes)}<br />{preview.proxies} proxies · about {size(preview.proxyBytes)}</p>
              {preview.computers.map((computer, i) => <p key={i}>{computer.name} · {files(computer.files)}</p>)}
              <p className="text-muted-foreground">{preview.unavailable} without a reachable original · {preview.exceptions} with exceptions · {preview.active} already queued or uploading</p>
              <div className="flex flex-wrap gap-2">
                {preview.files > 0 && <Button size="sm" disabled={!!busy} onClick={() => void run("start")}>Upload {files(preview.files)}</Button>}
                <Button variant="outline" size="sm" onClick={() => setPreview(null)}>{preview.files ? "Cancel" : "Close"}</Button>
              </div>
            </div>
          )}
        </Row>
      )}
    </>
  );
}
