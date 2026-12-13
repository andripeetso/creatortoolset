import { useEffect, useMemo, useRef, useState } from "react";
import type { NewVoice } from "@contracts/editor";
import { MAX_SCRIPT_CHARS, voicePlan, type VoiceDirection } from "@contracts/voice-direction";
import { defaultPolicyFor } from "@contracts/editor-policy";
import { currentWorkspace } from "@/lib/current-workspace";
import { makeVoice, savedVoice, type VoiceReceipt } from "@/lib/editor";

export const delivery = {
  inherit: { label: "Use settings above", settings: {} },
  measured: { label: "Measured · 0.95×, steadier", settings: { speed: 0.95, stability: 0.7 } },
  lively: { label: "Lively · 1.05×, more expressive", settings: { speed: 1.05, stability: 0.35 } },
  intimate: { label: "Quiet emphasis · 0.95×, more expressive", settings: { speed: 0.95, stability: 0.35 } },
};

/** Keep the paid takes while the sheet is open. Documentary takes can also resume from library receipts. */
export function useNarration(open: boolean, script: string, voice: string, title: string) {
  const [documentary, setDocumentary] = useState(false);
  const [reviewed, setReviewed] = useState<string>();
  const [choices, setChoices] = useState<Record<string, keyof typeof delivery>>({});
  const [failed, setFailed] = useState<number>();
  const needsReview = documentary && reviewed !== script;
  useEffect(() => {
    setReviewed(undefined);
    if (!open) setChoices({});
    setFailed(undefined);
  }, [script, open]);
  const [audition, setAudition] = useState(false);
  const [direction, setDirection] = useState<VoiceDirection>({});
  const [saved, setSaved] = useState<Map<string, VoiceReceipt>>(new Map());
  const [queued, setQueued] = useState("");
  const [progress, setProgress] = useState("");
  const run = useRef(0);
  useEffect(() => {
    if (!open) {
      setAudition(false);
      setQueued("");
      setSaved(new Map());
      setProgress("");
    }
    return () => { run.current++; };
  }, [open]);

  const limit = script.trim().length > MAX_SCRIPT_CHARS;
  const sampleParts = useMemo(() => limit ? [] : voicePlan(script, true), [limit, script]);
  const parts = useMemo(() => audition || documentary || !sampleParts.length ? sampleParts : voicePlan(script),
    [script, sampleParts, audition, documentary]);
  // A spelling fix in a later chapter must not reset another take’s delivery. Refrains can have different readings.
  const passages = useMemo(() => {
    const seen = new Map<string, number>();
    return parts.map(({ text }) => {
      const occurrence = (seen.get(text) ?? 0) + 1;
      seen.set(text, occurrence);
      return JSON.stringify([text, occurrence]);
    });
  }, [parts]);
  const overrides = passages.map(key => choices[key] ?? "inherit");
  const setDelivery = (i: number, value: keyof typeof delivery) =>
    setChoices(previous => ({ ...previous, [passages[i]!]: value }));
  const project = currentWorkspace();
  const requestsFor = (plan: typeof parts) => plan.map((part, i) => {
    const settings = documentary ? delivery[overrides[i] ?? "inherit"].settings : {};
    const request = { ...part, voice, ...direction, ...settings, ...(documentary ? { reuse: true, timestamps: true } : {}) };
    return { request, key: JSON.stringify([project, i, request]) };
  });
  const requests = requestsFor(parts);
  const recorded = requests.map(({ key }) => saved.get(key));
  const ready = recorded.filter(r => r && "versionId" in r).length;

  async function record(edit?: NewVoice["edit"], index = 0, retake = false) {
    if (needsReview) return;
    if (!edit && !audition) {
      // Keep the same opening when the person starts the edit, so the sample is paid for once.
      setAudition(true);
    }
    const id = ++run.current;
    const workspace = currentWorkspace();
    const current = () => id === run.current && workspace === currentWorkspace();
    const sources: string[] = [];
    let i = edit ? 0 : index;
    let delayed = false;
    try {
      const batch = edit || documentary ? requests : requestsFor(sampleParts);
      for (; i < (edit ? batch.length : index + 1); i++) {
        const { request, key } = batch[i]!;
        if (!current()) return;
        setProgress(`Recording part ${i + 1} of ${requests.length}`);
        const old = retake ? undefined : saved.get(key);
        const receipt = old ? ("waiting" in old ? await savedVoice(old.save) : old) : await makeVoice({
          ...request,
          ...(retake ? { retake: true } : {}),
          name: parts.length > 1 ? `${(title.trim() || "Narration").slice(0, 85)} · ${String(i + 1).padStart(2, "0")}` : title.trim() || undefined,
          // Only a single take can start an edit by itself when the save eventually lands.
          ...(parts.length === 1 && edit && !documentary ? { edit } : {}),
        });
        if (!current()) return;
        setSaved(previous => new Map(previous).set(key, receipt));
        if ("waiting" in receipt) {
          delayed = true;
          if (!old && edit && parts.length === 1 && !documentary) setQueued(key);
          throw new Error(receipt.waiting);
        }
        if (failed === i) setFailed(undefined);
        sources.push(receipt.versionId);
      }
      return sources;
    } catch (error) {
      if (current()) setFailed(delayed ? undefined : i);
      throw error;
    } finally {
      if (id === run.current) setProgress("");
    }
  }

  return {
    queued: queued === requests[0]?.key, direction, setDirection, parts, sample: sampleParts[0], limit, progress, record, ready, first: recorded[0],
    recorded, failed, needsReview, setReviewed, overrides, setDelivery,
    documentary, setDocumentary, policy: documentary ? defaultPolicyFor("documentary") : undefined,
  };
}
