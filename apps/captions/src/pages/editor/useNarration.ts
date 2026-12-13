import { useEffect, useMemo, useRef, useState } from "react";
import type { NewVoice } from "@contracts/editor";
import { MAX_SCRIPT_CHARS, voicePlan, type VoiceDirection } from "@contracts/voice-direction";
import { defaultPolicyFor } from "@contracts/editor-policy";
import { currentWorkspace } from "@/lib/current-workspace";
import { makeVoice, savedVoice, type VoiceReceipt } from "@/lib/editor";

/** Keep the paid takes while the sheet is open. Changing the B-roll or retrying a later part costs no second read. */
export function useNarration(open: boolean, script: string, voice: string, title: string) {
  const [documentary, setDocumentary] = useState(false);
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
  const parts = useMemo(() => limit ? [] : voicePlan(script, audition), [limit, script, audition]);
  const sampleParts = useMemo(() => limit ? [] : voicePlan(script, true), [limit, script]);
  const project = currentWorkspace();
  const requestsFor = (plan: typeof parts) => plan.map((part, i) => {
    const request = { ...part, voice, ...direction };
    return { request, key: JSON.stringify([project, i, request]) };
  });
  const requests = requestsFor(parts);
  const recorded = requests.map(({ key }) => saved.get(key));
  const ready = recorded.filter(r => r && "versionId" in r).length;

  async function record(edit?: NewVoice["edit"]) {
    if (!edit && !audition) {
      // Keep the same opening when the person starts the edit, so the sample is paid for once.
      setAudition(true);
    }
    const id = ++run.current;
    const workspace = currentWorkspace();
    const current = () => id === run.current && workspace === currentWorkspace();
    const sources: string[] = [];
    try {
      const batch = edit ? requests : requestsFor(sampleParts).slice(0, 1);
      for (const [i, { request, key }] of batch.entries()) {
        if (!current()) return;
        setProgress(`Recording part ${i + 1} of ${requests.length}`);
        const old = saved.get(key);
        const receipt = old ? ("waiting" in old ? await savedVoice(old.save) : old) : await makeVoice({
          ...request,
          name: parts.length > 1 ? `${(title.trim() || "Narration").slice(0, 85)} · ${String(i + 1).padStart(2, "0")}` : title.trim() || undefined,
          // Only a single take can start an edit by itself when the save eventually lands.
          ...(parts.length === 1 && edit && !documentary ? { edit } : {}),
        });
        if (!current()) return;
        setSaved(previous => new Map(previous).set(key, receipt));
        if ("waiting" in receipt) {
          if (!old && edit && parts.length === 1 && !documentary) setQueued(key);
          throw new Error(receipt.waiting);
        }
        sources.push(receipt.versionId);
      }
      return sources;
    } finally {
      if (id === run.current) setProgress("");
    }
  }

  return {
    queued: queued === requests[0]?.key, direction, setDirection, parts, sample: sampleParts[0], limit, progress, record, ready, first: recorded[0],
    documentary, setDocumentary, policy: documentary ? defaultPolicyFor("documentary") : undefined,
  };
}
