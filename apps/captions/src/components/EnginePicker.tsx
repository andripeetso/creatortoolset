import { useEffect, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { useStudio } from "@/lib/store";
import { canUseCloud, useMe } from "@/lib/auth";
import {
  CLOUD_MODEL,
  CLOUD_MODEL_ID,
  MODELS,
  cloudLabel,
  cloudStatus,
  forgetCloudStatus,
  isCloud,
  type CloudStatus,
} from "@/lib/transcribe";

const MORE = "more";

/**
 * Transcription engine <select> bound to the store. Offers every engine that can write this account's captions: the
 * one Settings → AI → Voice gives them, each other key and each speech model on the person's computers, then the
 * small models this page runs itself. The server's are greyed out for accounts that may not use them. Shared by the
 * player CTA, project setup and settings.
 */
export function EnginePicker({ className }: { className?: string }) {
  const model = useStudio((s) => s.model);
  const setModel = useStudio((s) => s.setModel);
  const me = useMe();
  const allowedByView = canUseCloud(me);
  const navigate = useNavigate();
  const inSettings = useLocation().pathname.startsWith("/settings");
  const [cloud, setCloud] = useState<CloudStatus>({ available: false, allowed: false, engines: [], languages: [] });

  useEffect(() => {
    // Settings opens over this page: a key or a speech model added there is offered once it closes
    if (inSettings) return forgetCloudStatus;
    cloudStatus().then((c) => {
      const visibleCloud = { ...c, allowed: c.allowed && allowedByView };
      setCloud(visibleCloud);
      // a restored cloud choice may no longer be usable (key removed, model
      // taken off the computers, account locked) — fall back so the picker
      // and the engine agree. Session-only on purpose: the stored preference
      // stays, so it comes back by itself once access returns.
      const now = useStudio.getState().model;
      const settings = visibleCloud.available && visibleCloud.allowed;
      const usable = now === CLOUD_MODEL_ID ? settings : visibleCloud.allowed && visibleCloud.engines.includes(now.slice("cloud/".length));
      if (isCloud(now) && !usable) useStudio.setState({ model: settings ? CLOUD_MODEL_ID : MODELS[0].id });
    });
  }, [allowedByView, inSettings]);

  const lockedNote = "locked for this account";
  const locked = !cloud.allowed || !cloud.available;

  return (
    <select
      value={model}
      onChange={(e) => (e.target.value === MORE ? navigate("/settings/voice") : setModel(e.target.value))}
      className={className}
    >
      {(cloud.available || cloud.why) && (
        <option value={CLOUD_MODEL_ID} disabled={locked}>
          {locked ? `🔒 ${CLOUD_MODEL.label} — ${cloud.allowed ? (cloud.why ?? lockedNote) : lockedNote}` : cloudLabel()}
        </option>
      )}
      {cloud.allowed && cloud.engines.map((e) => (
        <option key={e} value={`cloud/${e}`}>
          {cloudLabel(`cloud/${e}`)}
        </option>
      ))}
      {cloud.allowed && <option value={MORE}>More speech models…</option>}
      <optgroup label="Small models, less accurate">
        {MODELS.map((m) => (
          <option key={m.id} value={m.id}>
            {m.label}
          </option>
        ))}
      </optgroup>
    </select>
  );
}
