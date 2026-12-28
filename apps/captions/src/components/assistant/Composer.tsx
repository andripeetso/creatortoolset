import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode, type Ref } from "react";
import { createPortal } from "react-dom";
import { Camera, Clapperboard, FileText, Film, Folder, Loader2, Paperclip, Quote, X } from "lucide-react";
import { MAX_REFS, trimMessage, type AssistantRef } from "@contracts/assistant";
import { ICON_BTN, MicButton, SendButton, VoiceDone, VoiceError, VoiceStatus, boxClass, useChatVoice } from "@/components/chat/MessageBox";
import { attachScreen } from "@/lib/assistant";
import { MAX_CLIPS, refKey, type DraggedClip } from "@/lib/chat-clips";
import { canSnapshot } from "@/lib/page-context";
import { backdropClose } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { MAX_PICTURES, draftEmpty, filesPending, readingFiles, folderName, lineCount, type Draft } from "./draft";
import { MentionMenu, type MentionMenuHandle } from "./MentionMenu";
import { parseTrigger, refIcon, refSubtitle, stripTrigger } from "./mention-data";
import { cn } from "@/lib/utils";
import { MessageEditor, type EditorHandle, type FileInsertion } from "./MessageEditor";
import { attachmentKey, insertAt, removeAttachment, type AttachmentKind, type InsertionPoint } from "./draft-inline";

/**
 * The assistant's message box: one rounded bar with the paperclip, mic and send inside, and above it what goes
 * with the message (the highlighted text it asks about, pictures, long pastes as file chips). Enter sends,
 * Shift+Enter is a new line; while a reply runs, Enter queues it (the dock) and an empty box offers Stop. The mic
 * records, shows your voice as moving bars, and puts the words in the box for you to check. The draft is the
 * dock's (Edit on a queued message puts it back here; a picture dropped on the chat lands here too).
 */
export function Composer({
  draft,
  setDraft,
  onDictate,
  onSend,
  onStop,
  insertion,
  onFiles,
  onRemoveFile,
  onAttachmentError,
  onPaste,
  onPickRef,
  quote,
  onDropQuote,
  waiting,
  sending,
  autoFocus,
  workspaceId,
  aiPicker,
}: {
  draft: Draft;
  setDraft: (d: Draft | ((cur: Draft) => Draft)) => void;
  /** False when the words went to a chat that is no longer open. */
  onDictate?: (append: (draft: Draft) => Draft) => boolean;
  onSend: (draft: Draft) => void;
  onStop: () => void;
  insertion?: Ref<FileInsertion>;
  /** Picked files (the paperclip): the dock shrinks and adds them. */
  onFiles: (files: File[]) => void;
  /** A video chip's X: the dock stops its upload and deletes what reached the server (one not sent yet sent nothing). */
  onRemoveFile?: (file: Draft["files"][number]) => void;
  onAttachmentError?: (message: string) => void;
  /** A paste the dock takes as pictures or a file chip; true = taken, so it doesn't go in the box. */
  onPaste: (data: DataTransfer) => boolean;
  /** Called after an `@` / `/` ref is picked from the mention menu. */
  onPickRef?: (ref: AssistantRef) => void;
  quote: string | null;
  onDropQuote: () => void;
  waiting: boolean;
  sending?: boolean;
  autoFocus?: boolean;
  /** Workspace the chat/draft belongs to, used by the `@` and `/` quick-tag picker. */
  workspaceId?: string | null;
  /** The AI button (AiPicker), before send. */
  aiPicker?: ReactNode;
}) {
  const box = useRef<EditorHandle>(null);
  const pick = useRef<HTMLInputElement>(null);
  const menuWrap = useRef<HTMLDivElement>(null);
  const mentionRef = useRef<MentionMenuHandle>(null);
  const [openPaste, setOpenPaste] = useState<Draft["pasted"][number] | null>(null);
  const [bigPicture, setBigPicture] = useState<string | null>(null);
  const [shooting, setShooting] = useState(false);
  const [shotFailed, setShotFailed] = useState(false);
  const [caret, setCaret] = useState<InsertionPoint>({ at: 0, preceding: 0 });
  const [dismissed, setDismissed] = useState<string | null>(null);
  const { text } = draft;
  const v = useChatVoice((said) => {
    const append = (d: Draft) => ({ ...d, text: d.inline?.length ? d.text + " " + said : d.text.trim() ? `${d.text.trimEnd()} ${said}` : said });
    if (onDictate) {
      if (!onDictate(append)) return;
    } else setDraft(append);
    requestAnimationFrame(() => box.current?.focus());
  });
  const { voice, recording, writing } = v;

  // A mention can't extend across a file.
  const start = draft.inline?.[caret.preceding - 1]?.at ?? 0;
  const parsed = !recording && !writing ? parseTrigger(text.slice(start), caret.at - start) : null;
  const trigger = parsed && { ...parsed, start: parsed.start + start, end: parsed.end + start };
  const triggerKey = trigger ? `${trigger.mode}:${trigger.start}` : null;
  const menuOpen = !!trigger && dismissed !== triggerKey;

  useEffect(() => {
    if (dismissed && dismissed !== triggerKey) setDismissed(null);
  }, [dismissed, triggerKey]);

  // Clicking outside the composer or menu dismisses the floating picker
  useEffect(() => {
    if (!menuOpen || !triggerKey) return;
    const onPointerDown = (e: PointerEvent) => {
      if (menuWrap.current?.contains(e.target as Node)) return;
      setDismissed(triggerKey);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [menuOpen, triggerKey]);

  const pickMention = (kind: "refs" | "clips", item: AssistantRef | DraggedClip) => {
    if (!trigger) return;
    const isRef = kind === "refs";
    const match = (d: Draft) =>
      isRef ? d.refs.findIndex((r) => refKey(r) === refKey(item as AssistantRef))
        : d.clips.findIndex((c) => c.versionId === (item as DraggedClip).versionId);
    const limit = isRef ? MAX_REFS : MAX_CLIPS;
    const idxNow = match(draft);
    const overLimit = idxNow < 0 && draft[kind].length >= limit;
    if (overLimit) {
      onAttachmentError?.(isRef ? `Tag up to ${MAX_REFS} items at a time` : `Add up to ${MAX_CLIPS} library clips at a time`);
    }
    const willInsert = !overLimit && (idxNow < 0 || !draft.inline?.some((m) => m.kind === kind && m.index === idxNow));
    const key = attachmentKey();
    const removed = trigger.end - trigger.start;
    const baseText = text.slice(0, trigger.start) + text.slice(trigger.end);
    const stripped = stripTrigger(text, trigger);
    const strippedDelta = text.length - stripped.text.length;
    if (willInsert) box.current?.mark(key);
    setDraft((d) => {
      const idx = match(d);
      const canInsert = idx >= 0 ? !d.inline?.some((m) => m.kind === kind && m.index === idx) : d[kind].length < limit;
      if (!canInsert) {
        return {
          ...d,
          text: stripped.text,
          inline: d.inline?.map((m, i) => i < caret.preceding ? m : { ...m, at: Math.max(stripped.caret, m.at - strippedDelta) }),
        };
      }
      const baseInline = d.inline?.map((m, i) =>
        i < caret.preceding ? m : { ...m, at: Math.max(trigger.start, m.at - removed) },
      );
      const nextList = idx >= 0 ? d[kind] : [...d[kind], item];
      const index = idx >= 0 ? idx : nextList.length - 1;
      return insertAt(
        { ...d, [kind]: nextList, text: baseText, inline: baseInline },
        { key, kind, index },
        { at: trigger.start, preceding: caret.preceding },
      );
    });
    setDismissed(null);
    const point = willInsert ? { at: trigger.start, preceding: caret.preceding + 1 } : { at: stripped.caret, preceding: caret.preceding };
    setCaret(point);
    if (!willInsert) requestAnimationFrame(() => box.current?.focus(point));
    if (isRef && !overLimit) onPickRef?.(item as AssistantRef);
  };

  // and a new quote (Cite, Ask assistant) puts you in the box to write about it
  useEffect(() => {
    if (autoFocus || quote) box.current?.focus();
  }, [autoFocus, quote]);

  const remove = (kind: AttachmentKind, index: number) => {
    const mark = draft.inline?.find((m) => m.kind === kind && m.index === index);
    if (mark && box.current?.remove(mark.key)) return;
    if (kind === "files") onRemoveFile?.(draft.files[index]!);
    setDraft((d) => removeAttachment(d, kind, index));
  };
  const empty = draftEmpty(draft);
  const blocked = readingFiles(draft) ? "Reading files" : filesPending(draft) ? "Uploading the video" : undefined;
  const send = () => {
    if (empty || blocked || sending) return;
    box.current?.commit();
    onSend({ ...draft, ...trimMessage(text, draft.inline) });
    setOpenPaste(null);
  };

  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (menuOpen && mentionRef.current?.onKeyDown(e)) return;
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      send();
    }
  };

  const iconBtn = ICON_BTN;
  const chipX =
    "absolute -top-1.5 -right-1.5 rounded-full border bg-background p-0.5 text-muted-foreground opacity-0 shadow-sm hover:text-foreground focus-visible:opacity-100 group-hover/chip:opacity-100 [@media(hover:none)]:opacity-100";

  return (
    <div className="space-y-1.5">
      {shotFailed && (
        <p role="alert" className="flex items-center gap-2 px-1 text-xs text-destructive motion-safe:animate-in motion-safe:fade-in">
          <span className="min-w-0 flex-1 truncate">Could not take a screenshot</span>
          <button type="button" onClick={() => setShotFailed(false)} aria-label="Dismiss" className="opacity-70 hover:opacity-100">
            <X className="size-3.5" />
          </button>
        </p>
      )}
      <VoiceError v={v} />

      {quote && (
        <div className="flex items-start gap-2 rounded-xl border bg-muted/60 px-3 py-1.5 text-xs motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-bottom-1">
          <Quote className="mt-0.5 size-3 shrink-0 text-[var(--tint)]" aria-hidden />
          <span className="min-w-0 flex-1 line-clamp-2 text-muted-foreground" title={quote}>
            About: «{quote}»
          </span>
          <button type="button" onClick={onDropQuote} className="shrink-0 rounded p-0.5 text-muted-foreground hover:bg-background hover:text-foreground" aria-label="Remove quote" title="Remove quote">
            <X className="size-3" />
          </button>
        </div>
      )}

      {(draft.images.length > 0 || draft.pasted.length > 0 || draft.files.length > 0 || draft.folders.length > 0 || draft.clips.length > 0 || draft.refs.length > 0) && (
        <div className="flex flex-wrap gap-2 px-1 pt-1.5">
          {/* workspace items tagged with @ or /, or Media Library folders dragged in */}
          {draft.refs.map((r, i) => {
            const Icon = refIcon(r);
            const label = r.kind === "skill" ? `/${r.title}` : r.title;
            const key = refKey(r);
            return (
              <div key={key} className="group/chip relative motion-safe:animate-in motion-safe:fade-in motion-safe:zoom-in-95" title={label}>
                <div className="flex h-14 max-w-52 items-center gap-1.5 rounded-lg border bg-muted px-2.5 text-[11px]">
                  <Icon className="size-4 shrink-0 text-[var(--tint)]" aria-hidden />
                  <span className="min-w-0">
                    <span className="block truncate font-medium">{label}</span>
                    <span className="block truncate text-muted-foreground">{refSubtitle(r)}</span>
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => remove("refs", i)}
                  className={chipX}
                  aria-label={`Remove ${r.title}`}
                >
                  <X className="size-3" />
                </button>
              </div>
            );
          })}
          {/* a clip dragged in from the Media Library: it goes by its id, nothing uploads */}
          {draft.clips.map((k, i) => (
            <div key={k.versionId} className="group/chip relative motion-safe:animate-in motion-safe:fade-in motion-safe:zoom-in-95" title={k.title}>
              <div className="flex h-14 max-w-52 items-center gap-2 rounded-lg border bg-muted pl-1 pr-2.5 text-[11px]">
                {k.thumbUrl ? (
                  <img src={k.thumbUrl} alt="" className="size-12 shrink-0 rounded-md object-cover" />
                ) : (
                  <span className="flex size-12 shrink-0 items-center justify-center rounded-md bg-background">
                    <Clapperboard className="size-4 text-[var(--tint)]" aria-hidden />
                  </span>
                )}
                <span className="min-w-0">
                  <span className="block truncate font-medium">{k.title}</span>
                  <span className="block text-muted-foreground">Media Library</span>
                </span>
              </div>
              <button type="button" onClick={() => remove("clips", i)} className={chipX} aria-label={`Remove ${k.title}`}>
                <X className="size-3" />
              </button>
            </div>
          ))}
          {/* a folder dropped in the Mac app: its path goes with the message */}
          {draft.folders.map((p) => (
            <div key={p} className="group/chip relative motion-safe:animate-in motion-safe:fade-in motion-safe:zoom-in-95" title={p}>
              <div className="flex h-14 max-w-52 items-center gap-1.5 rounded-lg border bg-muted px-2.5 text-[11px]">
                <Folder className="size-4 shrink-0 text-[var(--tint)]" aria-hidden />
                <span className="min-w-0">
                  <span className="block truncate font-medium">{folderName(p)}</span>
                  <span className="block text-muted-foreground">Folder</span>
                </span>
              </div>
              <button type="button" onClick={() => remove("folders", draft.folders.indexOf(p))} className={chipX} aria-label={`Remove ${folderName(p)}`}>
                <X className="size-3" />
              </button>
            </div>
          ))}
          {draft.files.map((f, i) => (
            <div key={f.key} className="group/chip relative motion-safe:animate-in motion-safe:fade-in motion-safe:zoom-in-95" title={f.error ?? f.name}>
              <div className={cn("flex h-14 max-w-52 items-center gap-1.5 rounded-lg border bg-muted px-2.5 text-[11px]", f.error && "border-destructive/60")}>
                {f.id || f.path || f.error || f.file ? <Film className="size-4 shrink-0 text-[var(--tint)]" aria-hidden /> : <Loader2 className="size-4 shrink-0 animate-spin text-[var(--tint)]" aria-hidden />}
                <span className="min-w-0">
                  <span className="block truncate font-medium">{f.name}</span>
                  <span className={cn("block tabular-nums", f.error ? "text-destructive" : "text-muted-foreground")}>
                    {f.error ? "Could not upload: remove it and add it again" : f.path ? "On this Mac" : f.file ? "Uploads on Send" : f.done ? "Uploaded" : `Uploading · ${f.pct}%`}
                  </span>
                </span>
              </div>
              <button
                type="button"
                onClick={() => remove("files", i)}
                className={chipX}
                aria-label={`Remove ${f.name}`}
              >
                <X className="size-3" />
              </button>
            </div>
          ))}
          {draft.images.map((im, i) => (
            <div key={i} className="group/chip relative motion-safe:animate-in motion-safe:fade-in motion-safe:zoom-in-95" title={im.name}>
              <button type="button" onClick={() => setBigPicture(`data:${im.type};base64,${im.data}`)} aria-label={`Show ${im.name}`}>
                <img src={`data:${im.type};base64,${im.data}`} alt={im.name} className="size-14 rounded-lg border object-cover" />
              </button>
              <button type="button" onClick={() => remove("images", i)} className={chipX} aria-label={`Remove ${im.name}`}>
                <X className="size-3" />
              </button>
            </div>
          ))}
          {draft.pasted.map((p, i) => (
            <div key={`p${i}`} className="group/chip relative motion-safe:animate-in motion-safe:fade-in motion-safe:zoom-in-95">
              <button
                type="button"
                onClick={() => setOpenPaste((o) => (o === p ? null : p))}
                className={cn(
                  "flex h-14 max-w-52 items-center gap-1.5 rounded-lg border bg-muted px-2.5 text-left text-[11px] hover:border-foreground/30",
                  openPaste === p && "border-[color-mix(in_srgb,var(--tint)_60%,transparent)]",
                )}
                title={p.name}
              >
                <FileText className="size-4 shrink-0 text-[var(--tint)]" aria-hidden />
                <span className="min-w-0">
                  <span className="block truncate font-medium">{p.name}</span>
                  <span className="block text-muted-foreground tabular-nums">
                    {(() => {
                      const n = lineCount(p.text);
                      return `${n.toLocaleString("en-US")} ${n === 1 ? "line" : "lines"}`;
                    })()}
                  </span>
                </span>
              </button>
              <button
                type="button"
                onClick={() => {
                  remove("pasted", i);
                  setOpenPaste(null);
                }}
                className={chipX}
                aria-label={`Remove ${p.name}`}
              >
                <X className="size-3" />
              </button>
            </div>
          ))}
        </div>
      )}
      {openPaste && draft.pasted.includes(openPaste) && (
        <pre className="max-h-40 overflow-auto rounded-lg border bg-muted/60 p-2 font-sans text-[11px] whitespace-pre-wrap text-muted-foreground">{openPaste.text}</pre>
      )}

      <div ref={menuWrap} className="group/composer relative">
        {menuOpen && trigger && (
          <MentionMenu
            ref={mentionRef}
            mode={trigger.mode}
            query={trigger.query}
            workspaceId={workspaceId}
            selectedRefs={draft.refs}
            selectedClips={draft.clips}
            onPickRef={(ref) => pickMention("refs", ref)}
            onPickClip={(clip) => pickMention("clips", clip)}
            onClose={() => setDismissed(triggerKey)}
          />
        )}
      <div
        // The field gets the whole width; its buttons sit on a row under it: attach on the left, the model and Send on the right.
        className={cn(
          boxClass(recording),
          "cursor-text flex-col items-stretch gap-1 pl-1.5",
          menuOpen && "focus-within:shadow-sm focus-within:shadow-black/5",
        )}
        onKeyDown={(e) => recording && e.key === "Escape" && voice.cancel()}
        onMouseDown={(e) => {
          // a click on the box's padding or the button row's gaps puts you in the field
          if ((e.target as HTMLElement).closest("button, [contenteditable], [role=menu], [role=listbox]")) return;
          e.preventDefault();
          box.current?.focus();
        }}
      >
        {recording || writing ? (
          <VoiceStatus v={v} />
        ) : (
          <MessageEditor
            ref={box}
            insertion={insertion}
            draft={draft}
            setDraft={setDraft}
            onRemoveFile={onRemoveFile}
            onAttachmentError={onAttachmentError}
            onOpen={(mark) => {
              if (mark.kind === "images") {
                const im = draft.images[mark.index]!;
                setBigPicture(`data:${im.type};base64,${im.data}`);
              } else if (mark.kind === "pasted") {
                const paste = draft.pasted[mark.index]!;
                setOpenPaste((open) => open === paste ? null : paste);
              }
            }}
            onCaret={setCaret}
            onKey={onKey}
            onPaste={onPaste}
          />
        )}

        <div className="flex items-center gap-1.5">
        {recording ? (
          <span className="ml-auto flex items-center gap-1.5">
            <VoiceDone v={v} />
          </span>
        ) : (
          <>
            <input
              ref={pick}
              type="file"
              multiple
              hidden
              onChange={(e) => {
                onFiles(Array.from(e.target.files ?? []));
                e.target.value = "";
              }}
            />
            {/* one attach button; in the Mac app it also offers a picture of this screen (the open chat is in it too) */}
            {canSnapshot() ? (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    disabled={writing || shooting}
                    className={cn(iconBtn, "text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-40")}
                    aria-label="Attach"
                    title="Attach"
                  >
                    {shooting ? <Loader2 className="size-4 animate-spin" /> : <Paperclip className="size-4" />}
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent side="top" align="end">
                  <DropdownMenuItem onSelect={() => pick.current?.click()}>
                    <Paperclip /> Files
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    disabled={draft.images.length >= MAX_PICTURES}
                    onSelect={() => {
                      setShooting(true);
                      void attachScreen()
                        .then((ok) => !ok && setShotFailed(true))
                        .finally(() => setShooting(false));
                    }}
                  >
                    <Camera /> This screen
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            ) : (
              <button
                type="button"
                onClick={() => pick.current?.click()}
                disabled={writing}
                className={cn(iconBtn, "text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-40")}
                aria-label="Attach"
                title="Attach"
              >
                <Paperclip className="size-4" />
              </button>
            )}
            <MicButton v={v} />
            <span className="ml-auto flex min-w-0 items-center gap-1.5">
              {aiPicker}
              <SendButton empty={empty} waiting={waiting} sending={sending} blocked={blocked} disabled={writing} onSend={send} onStop={onStop} />
            </span>
          </>
        )}
        </div>
      </div>
      </div>
      {bigPicture && <PictureOverlay src={bigPicture} onClose={() => setBigPicture(null)} />}
    </div>
  );
}

/** A picture at full size over everything; a click or Esc closes it. Portalled: the chat card clips and moves. */
export function PictureOverlay({ src, onClose }: { src: string; onClose: () => void }) {
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return createPortal(
    <div
      role="dialog"
      aria-label="Picture"
      onPointerDown={backdropClose(onClose)}
      className="fixed inset-0 z-[60] flex cursor-zoom-out items-center justify-center bg-black/80 p-6 motion-safe:animate-in motion-safe:fade-in"
    >
      <img src={src} alt="" className="max-h-full max-w-full rounded-lg shadow-2xl" />
      <button type="button" onClick={onClose} className="absolute top-4 right-4 rounded-full bg-black/60 p-2 text-white hover:bg-black/80" aria-label="Close">
        <X className="size-5" />
      </button>
    </div>,
    document.body,
  );
}
