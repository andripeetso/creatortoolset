import { useEffect, useState } from "react";
import { Switch } from "@/components/ui/switch";
import { listLibraries } from "@/lib/library";
import { useProviders } from "@/lib/providers";
import type { LibrarySummary } from "@contracts/library";
import type { Balance } from "@contracts/providers";
import { call } from "./StorageRows";
import { Card, ErrorRow, LoadingRow, markSave, Row, Status } from "./ui";

export function LibraryWork({ device }: { device: string }) {
  const { data: view } = useProviders();
  const d = view?.devices.find((x) => x.id === device);
  return d?.work?.library ? <LibraryChoices key={device} device={device} os={d.report?.machine?.os} /> : null;
}

function LibraryChoices({ device, os }: { device: string; os?: string }) {
  const [balance, setBalance] = useState<Balance | null>(null);
  const [libraries, setLibraries] = useState<LibrarySummary[]>([]);
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let active = true;
    void Promise.all([call<Balance>("/api/devices/balance"), listLibraries()]).then(
      ([b, list]) => {
        if (!active) return;
        setLibraries(list.filter((x) => !x.readOnly));
        setBalance(b);
      },
      (error: Error) => { if (active) setProblem(error.message); },
    );
    return () => { active = false; };
  }, [attempt]);
  if (!balance) return (
    <Card>
      {problem ? <ErrorRow title="Could not load libraries" detail={problem} retry={() => { setProblem(null); retry(attempt + 1); }} />
        : <LoadingRow title="Loading libraries…" />}
    </Card>
  );
  const only = balance.libraries?.[device];
  const originals = balance.originals?.[device] ?? !["linux", "windows"].includes(os ?? "");
  const save = async (body: Partial<Record<"libraries" | "originals", unknown>>) => {
    if (saving) return;
    setSaving(true);
    setProblem(null);
    try {
      setBalance(await markSave(call<Balance>("/api/devices/balance", "PUT", body)));
    } catch (error) {
      setProblem((error as Error).message);
    } finally {
      setSaving(false);
    }
  };
  const pick = (id: string, on: boolean) => {
    const next = new Set(only ?? libraries.map((l) => l.id));
    if (on) next.add(id);
    else next.delete(id);
    void save({ libraries: { [device]: [...next] } });
  };
  return (
    <Card>
      <Row
        title="All libraries"
        description="Media Library work: proxies, waveforms, frame strips, fingerprints and transcripts"
        status={problem ? <Status tone="broken">{problem}</Status> : undefined}
        control={<Switch disabled={saving} checked={!only} aria-label="Media Library work for all libraries" onCheckedChange={(v) => void save({ libraries: { [device]: v ? null : libraries.map((l) => l.id) } })} />}
      />
      {only &&
        libraries.map((l) => (
          <Row key={l.id} title={l.name} control={<Switch disabled={saving} checked={only.includes(l.id)} aria-label={`Media Library work for ${l.name}`} onCheckedChange={(v) => pick(l.id, v)} />} />
        ))}
      <Row
        title="Download originals"
        description="Makes the proxy of a phone or browser upload from its original"
        control={<Switch disabled={saving} checked={originals} aria-label="Download originals" onCheckedChange={(v) => void save({ originals: { [device]: v } })} />}
      />
    </Card>
  );
}
