import { useEffect, useRef, useState } from "react";
import { Keyboard } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { STT_MODELS } from "@contracts/voice";
import { cn } from "@/lib/utils";
import { useVoice } from "@/lib/voice";
import { SpokenLanguages } from "./VoiceSection";
import { Card, InUse, ListRow, LoadingRow, markSave, Row, RowMenu, Section, SettingsSelect, Status } from "./ui";
import { hasThisMac, tell, useThisMac, type DictationAction, type ThisMacState } from "./ThisMacSection";

/** Settings → Dictation (Mac app only): this Mac's dictation, and what the server's engine still needs for it. */
export function DictationSection() {
  const mac = useThisMac(hasThisMac());
  const { data } = useVoice();
  const mic = data?.resolved.find((r) => r.use === "mic");
  // a picked key's service needs that key; with none picked, whatever the server's engine for the mic needs
  const service = SERVICES.find((m) => mac?.dictation?.service === `${m.engine}/${m.id}`);
  const needs = service ? (data && !data.available.includes(service.engine) ? `Needs ${service.engine === "openai" ? "an" : "a"} ${service.by} key` : undefined) : mic && "needs" in mic ? mic.needs : undefined;
  if (!mac?.dictation)
    return (
      <Card>
        {mac ? <Row title="Dictation" status={<Status tone="attention">Needs a newer Mac app</Status>} /> : <LoadingRow />}
      </Card>
    );
  return (
    <div className="space-y-8">
      <Dictation mac={mac} serverNeeds={needs} />
    </div>
  );
}

/** The key services the server's engine can write dictation with, each its own choice of Engine. */
const SERVICES = STT_MODELS.filter((m) => m.engine !== "local");
const KEEP = [5, 10, 25, 50, 100];
const METER_SEGMENTS = Array.from({ length: 16 }, (_, i) => i);
/** Each key's row: its title, and what the key does in one sentence. */
const KEYS: Record<DictationAction, { title: string; does?: string }> = {
  talk: { title: "Talk", does: "Starts dictation on a tap, or while it is held." },
  cancel: { title: "Cancel", does: "Stops dictation without typing the words." },
  history: { title: "History", does: "Opens the recent recordings." },
  file: { title: "File transcription" },
};
/** What each of the Mac's models is good at, in a few words; a model this page doesn't know shows its size alone. */
const GOOD_AT: Record<string, string> = {
  "whisper-large-v3-turbo": "Most accurate · every language",
  "parakeet-tdt-0.6b-v3": "Fastest · 25 European languages",
  "parakeet-tdt-0.6b-v2": "Fastest · English",
  "whisper-small": "Quicker, less accurate · every language",
  "whisper-small.en": "Quicker, less accurate · English",
  "whisper-base.en": "Smallest, least accurate · English",
};

/** The speech server's address, saved on Enter or when the field loses focus; empty for none. */
function ServerField({ value, save }: { value: string; save: (v: string) => void }) {
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  const done = () => text.trim() !== value && save(text.trim());
  return (
    <Input
      aria-label="Speech server"
      placeholder="https://…/api/transcribe"
      className="sm:w-64"
      value={text}
      onChange={(e) => setText(e.target.value)}
      onBlur={done}
      onKeyDown={(e) => e.key === "Enter" && done()}
    />
  );
}

const BLUR_STOP_MS = 30_000;

/**
 * Always-live input level meter (ThisMacBridge.swift MicTest). Isolates 20 fps level updates from the microphone
 * selector, restarts when `watch` changes, pauses on hide or after a short grace period when unfocused, and resumes on
 * focus or show.
 */
function InputLevelMeter({
  watch,
  onMeta,
}: {
  watch: string;
  onMeta: (meta: { name: string | null; problem: string | null }) => void;
}) {
  const [level, setLevel] = useState(0);
  const [paused, setPaused] = useState(false);
  const [hasProblem, setHasProblem] = useState(false);
  const active = useRef(false);
  const prevWatch = useRef(watch);
  const blurTimer = useRef<number | null>(null);
  const lastMeta = useRef<{ name: string | null; problem: string | null }>({ name: null, problem: null });
  const onMetaRef = useRef(onMeta);
  onMetaRef.current = onMeta;

  const report = (name: string | null, problem: string | null) => {
    if (lastMeta.current.name === name && lastMeta.current.problem === problem) return;
    lastMeta.current = { name, problem };
    onMetaRef.current({ name, problem });
  };

  const clearBlurTimer = () => {
    if (blurTimer.current !== null) {
      window.clearTimeout(blurTimer.current);
      blurTimer.current = null;
    }
  };

  const start = () => {
    if (document.visibilityState === "hidden") return;
    active.current = true;
    setHasProblem(false);
    setPaused(false);
    setLevel(0);
    report(null, null);
    tell("dictation:test:1");
  };

  useEffect(() => {
    const stop = (markPaused: boolean) => {
      clearBlurTimer();
      if (!active.current) return;
      active.current = false;
      tell("dictation:test:0");
      setLevel(0);
      if (markPaused) setPaused(true);
    };
    const onLevel = (e: Event) => {
      const { level: next, name, error } = (e as CustomEvent<{ level: number | null; name: string | null; error?: string | null }>).detail ?? {};
      if (next == null) {
        clearBlurTimer();
        active.current = false;
        setLevel(0);
        if (error) {
          setHasProblem(true);
          setPaused(false);
          report(null, error);
        } else {
          setHasProblem(false);
          setPaused(true);
          report(null, null);
        }
      } else {
        setHasProblem(false);
        setPaused(false);
        setLevel(next);
        report(name ?? "", null);
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") stop(false);
      else {
        clearBlurTimer();
        start();
      }
    };
    const onBlur = () => {
      if (!active.current || blurTimer.current !== null) return;
      blurTimer.current = window.setTimeout(() => stop(true), BLUR_STOP_MS);
    };
    const onFocus = () => {
      clearBlurTimer();
      if (!active.current) start();
    };
    window.addEventListener("mac-mic-level", onLevel);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", onFocus);
    start();
    return () => {
      window.removeEventListener("mac-mic-level", onLevel);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onFocus);
      stop(false);
      report(null, null);
    };
  }, []);

  // a new choice of microphone (or plugging/unplugging it) restarts the meter on it without a redundant stop first
  useEffect(() => {
    if (prevWatch.current === watch) return;
    prevWatch.current = watch;
    start();
  }, [watch]);

  const lit = Math.round(Math.min(1, Math.max(0, level)) * METER_SEGMENTS.length);
  return (
    <div className="flex items-center gap-3">
      <span className="shrink-0 text-xs text-muted-foreground">Input level</span>
      <div
        role="meter"
        aria-label="Input level"
        aria-valuemin={0}
        aria-valuemax={1}
        aria-valuenow={level}
        className="flex flex-1 items-center gap-1.5"
      >
        {METER_SEGMENTS.map((i) => (
          <span
            key={i}
            aria-hidden
            className={cn(
              "h-2 flex-1 rounded-full transition-colors duration-75",
              i < lit ? "bg-primary" : "bg-foreground/10",
            )}
          />
        ))}
      </div>
      {(hasProblem || paused) && (
        <Button size="xs" variant="ghost" onClick={() => { clearBlurTimer(); start(); }}>
          {hasProblem ? "Retry" : "Resume"}
        </Button>
      )}
    </div>
  );
}

/** Microphone selector paired with the live input level meter when the Mac app supports it. */
function MicrophoneRow({
  mic,
  defaultMic,
  mics,
  canMeter,
  onSelect,
}: {
  mic: string;
  defaultMic?: string;
  mics: Array<{ id: string; name: string }>;
  canMeter: boolean;
  onSelect: (next: string) => void;
}) {
  const connected = !mic || mics.some((m) => m.id === mic);
  const watch =
    mic && connected
      ? `c:${mic}`
      : defaultMic !== undefined
        ? `d:${defaultMic}`
        : `d:${mics.map((m) => m.id).sort().join("\0")}`;

  const [meta, setMeta] = useState<{ name: string | null; problem: string | null }>({ name: null, problem: null });
  const defaultName = defaultMic ? mics.find((m) => m.id === defaultMic)?.name : undefined;

  return (
    <Row
      id="dictation-mic"
      title="Microphone"
      status={
        meta.problem ? (
          <Status tone="attention">{meta.problem}</Status>
        ) : !connected && meta.name ? (
          `Using ${meta.name}`
        ) : undefined
      }
      control={
        <SettingsSelect
          label="Microphone"
          value={mic || "default"}
          onValueChange={(v) => onSelect(v === "default" ? "" : v)}
          options={[
            { value: "default", label: defaultName ? `System default (${defaultName})` : "System default" },
            ...mics.map((m) => ({ value: m.id, label: m.name })),
            // a chosen microphone that is unplugged stays chosen; dictation uses the default meanwhile
            ...(!connected ? [{ value: mic, label: "Not connected" }] : []),
          ]}
        />
      }
    >
      {canMeter && <InputLevelMeter watch={watch} onMeta={setMeta} />}
    </Row>
  );
}

/**
 * Dictation on this Mac (apps/mac Dictation.swift): shown only where the app reports it. The app keeps every value; each
 * change goes to it as `dictation:<what>:<value>` and comes back in its next answer. Every row does one thing: a key's
 * button changes that key, Open opens that window, and the Mac's models are a list of their own under the settings.
 */
export function Dictation({ mac, serverNeeds }: { mac: ThisMacState | null; serverNeeds?: string }) {
  const d = mac?.dictation;
  if (!d) return null;
  const set = (what: string, value = "") => tell(`dictation:${what}:${value}`);
  // a setting the Mac app keeps (told, not answered), marked in the header like every other change
  const pref = (what: string, value: string) => void markSave(set(what, value));
  // the button shows the key and changes it
  const key = (action: DictationAction, id?: "dictation-key-talk" | "dictation-key-cancel") => (
    <Row
      id={id}
      title={KEYS[action].title}
      description={KEYS[action].does}
      control={
        <Button size="sm" variant="outline" className="min-w-24" aria-label={`${KEYS[action].title} key`} title="Change key" onClick={() => set("pick", action)}>
          <Keyboard className="text-muted-foreground" aria-hidden />
          {d.picking === action ? "Press a key…" : d.keys[action] || "Not set"}
        </Button>
      }
    />
  );
  const open = (what: string, label: string) => <Button size="sm" variant="outline" aria-label={label} onClick={() => set(what)}>Open</Button>;
  // the app downloads one model at a time
  const downloading = d.models.some((m) => m.progress !== null);
  const serverModel = d.models.find((m) => m.id === d.serverModel)?.name ?? d.serverModel;
  const backup = d.models.find((m) => m.id === d.model && m.here);
  const keep = KEEP.includes(d.keep) ? KEEP : [...KEEP, d.keep].sort((a, b) => a - b);
  return (
    <>
      <Section title="Dictation">
        <Card>
          <Row
            id="dictation"
            title="Dictation"
            description="Types what is said at the cursor."
            status={!d.on ? undefined : d.paused ? d.paused : d.needs ? <Status tone="attention">Needs {d.needs}</Status> : undefined}
            control={<Switch checked={d.on} aria-label="Dictation" onCheckedChange={(on) => pref("on", on ? "1" : "0")} />}
          />
          {d.on && (
            <>
              <Row title="Setup" control={open("guide", "Open setup")} />
              {d.mics && (
                <MicrophoneRow
                  mic={d.mic ?? ""}
                  defaultMic={d.defaultMic}
                  mics={d.mics}
                  canMeter={!!d.test}
                  onSelect={(v) => pref("mic", v)}
                />
              )}
              <Row id="dictation-file" title="File transcription" description="Transcribes an audio or video file on this Mac." control={open("file", "Open file transcription")} />
              <Row
                id="dictation-sounds"
                title="Sound cues"
                control={<Switch checked={d.sounds} aria-label="Sound cues" onCheckedChange={(on) => pref("sounds", on ? "1" : "0")} />}
              />
            </>
          )}
        </Card>
      </Section>
      {d.on && (
        <>
          <Section title="Keys">
            <Card>
              {key("talk", "dictation-key-talk")}
              {key("cancel", "dictation-key-cancel")}
              {key("history")}
              {key("file")}
            </Card>
          </Section>
          <Section title="History">
            <Card>
              <Row id="dictation-history" title="Recent recordings" description="Copy or redo a recent dictation." control={open("history", "Open history")} />
              <Row
                title="Recordings kept"
                control={
                  <SettingsSelect
                    label="Recordings kept"
                    value={String(d.keep)}
                    onValueChange={(v) => pref("keep", v)}
                    options={keep.map((n) => ({ value: String(n), label: String(n) }))}
                    className="sm:min-w-28"
                  />
                }
              />
            </Card>
          </Section>
          {d.languages && <SpokenLanguages id="dictation-languages" description="What dictation listens for." languages={d.languages} set={(codes) => pref("languages", codes.join(","))} />}
          {(d.engine || d.server !== undefined) && (
            <Section title="Transcription">
              <Card>
                {d.engine && (
                  <Row
                    id="dictation-engine"
                    title="Engine"
                    status={d.engine === "server" && serverNeeds ? <Status tone="attention">{serverNeeds}</Status> : undefined}
                    control={
                      <SettingsSelect
                        label="Dictation engine"
                        value={d.engine === "server" && d.service ? `server:${d.service}` : d.engine}
                        onValueChange={(v) => {
                          const [engine, picked = ""] = v.split(":");
                          if (d.service !== undefined) set("service", picked);
                          pref("engine", engine);
                        }}
                        options={[
                          { value: "mac", label: d.server ? "Your server, then this Mac" : "This Mac" },
                          // an older Mac app, or no service picked yet: the one the server's Voice settings give talking to the assistant
                          ...(d.service === undefined || (d.engine === "server" && !d.service) ? [{ value: "server", label: "Deepgram or OpenAI (your key)" }] : []),
                          ...(d.service !== undefined ? SERVICES.map((m) => ({ value: `server:${m.engine}/${m.id}`, label: `${m.by} (your key)` })) : []),
                        ]}
                      />
                    }
                  />
                )}
                {d.engine !== "server" && d.server !== undefined && (
                  <Row
                    id="dictation-server"
                    title="Speech server"
                    description={d.server
                      ? "Dictation goes to this server first. Clear the address to use this Mac alone."
                      : "The address of a speech server of your own, tried before this Mac."}
                    status={d.server && d.serverPaused
                      ? <Status tone="attention">Temporarily paused · {backup ? `using ${backup.name} on this Mac` : "recordings kept in History"}</Status>
                      : d.server && d.serverAnswers === false
                      ? <Status tone="attention">{backup ? "Offline · transcribed on this Mac" : "Offline · recordings kept in History"}</Status>
                      : d.server && d.serverAnswers && serverModel ? <Status tone="ok">{serverModel}</Status>
                      : undefined}
                    control={<ServerField value={d.server} save={(v) => set("server", v)} />}
                  />
                )}
                {d.lastDictation && <Row title="Last dictation" status={d.lastDictation} />}
              </Card>
            </Section>
          )}
        </>
      )}
      {d.on && d.engine !== "server" && (
        <Section id="dictation-model" title={d.server ? "Backup model on this Mac" : "Model"}>
          <Card>
            {d.models.map((m) => {
              const chosen = m.id === d.model;
              return (
                <ListRow
                  key={m.id}
                  title={m.name}
                  subtitle={[GOOD_AT[m.id], m.size].filter(Boolean).join(" · ")}
                  status={
                    m.progress !== null ? `Downloading · ${Math.round(m.progress * 100)}% of ${m.size}`
                    : chosen && !m.here ? <Status tone="attention">Needs download</Status>
                    : undefined
                  }
                  actions={
                    <>
                      {m.progress !== null && d.cancel && (
                        <Button size="sm" variant="ghost" aria-label={`Cancel the download of ${m.name}`} onClick={() => set("cancel", m.id)}>Cancel</Button>
                      )}
                      {chosen && m.here && (d.server ? <Status>Backup</Status> : <InUse>In use</InUse>)}
                      {!chosen && m.here && (
                        <Button size="sm" variant="outline" aria-label={d.server ? `Use ${m.name} as backup` : `Use ${m.name}`} onClick={() => set("model", m.id)}>
                          {d.server ? "Set as backup" : "Use"}
                        </Button>
                      )}
                      {!m.here && m.progress === null && (
                        <Button size="sm" variant="outline" aria-label={`Download ${m.name}`} disabled={downloading} onClick={() => set("download", m.id)}>Download</Button>
                      )}
                      {/* the menu's room is kept on every row, so the buttons line up */}
                      {!m.removable && <span className="size-7 shrink-0" aria-hidden />}
                      {m.removable && (
                        <RowMenu
                          label={`${m.name}: more`}
                          items={[{
                            label: "Remove",
                            destructive: true,
                            confirm: { title: `Remove ${m.name}?`, body: `Downloading it again is ${m.size}.`, ok: "Remove" },
                            onSelect: () => set("remove", m.id),
                          }]}
                        />
                      )}
                    </>
                  }
                />
              );
            })}
          </Card>
        </Section>
      )}
    </>
  );
}
