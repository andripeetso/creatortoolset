import { dropRange } from "@/lib/drop-range";
import { refKey } from "@/lib/chat-clips";
import { useImperativeHandle, useLayoutEffect, useRef, type ClipboardEvent, type KeyboardEvent, type Ref } from "react";
import { inlineParts } from "@contracts/assistant";
import { folderName, type Draft, type DraftAttachment } from "./draft";
import { FILE_CLIPBOARD, appendFile, clipboardText, fileOf, pasteFiles, type EditorFile, type FileSelection } from "./editor-files";
import { attachmentKey, attachmentLimit, removeAttachment, type InsertionPoint } from "./draft-inline";

export type FileInsertion = (key: string, drop?: { clientX: number; clientY: number }) => InsertionPoint | undefined;
export type EditorHandle = { focus: (point?: InsertionPoint) => void; mark: (key: string) => void; remove: (key: string) => boolean; commit: () => void };

/** Read the plain text and the file positions in one walk. Never count a chip's
 * label as typed words. A trailing br is the browser's empty line placeholder. */
function readBox(root: HTMLElement, range?: Range | null) {
  let text = "";
  const inline: { at: number; key: string; kind?: string; element: HTMLElement }[] = [];
  let point: InsertionPoint | undefined;
  function visit(node: Node) {
    const here = node === range?.startContainer;
    if (node.nodeType === Node.TEXT_NODE) {
      if (here) point = { at: text.length + range.startOffset, preceding: inline.length };
      text += node.textContent;
    } else if (node instanceof HTMLElement && node.dataset.attachment) {
      inline.push({ at: text.length, key: node.dataset.attachment, kind: node.dataset.kind, element: node });
    } else if (node.nodeName === "BR") {
      if (node.nextSibling) text += "\n";
    } else {
      if (node !== root && /^(DIV|P)$/.test(node.nodeName) && node.previousSibling) text += "\n";
      node.childNodes.forEach((child, i) => {
        if (here && i === range.startOffset) point = { at: text.length, preceding: inline.length };
        visit(child);
      });
      if (here && range.startOffset === node.childNodes.length) point = { at: text.length, preceding: inline.length };
    }
  }
  visit(root);
  return { text, inline, point };
}

function selectionRange() {
  const selection = window.getSelection();
  return selection?.rangeCount ? selection.getRangeAt(0) : null;
}

/** The painted box consists of text nodes and atomic file spans. */
function placeCaret(root: HTMLElement, point: InsertionPoint) {
  const selection = window.getSelection();
  let left = point.at + point.preceding;
  for (const [i, child] of root.childNodes.entries()) {
    if (child.nodeType === Node.TEXT_NODE) {
      const size = child.textContent!.length;
      if (left <= size) return selection?.collapse(child, left);
      left -= size;
    } else {
      if (!left) return selection?.collapse(root, i);
      left--;
    }
  }
  selection?.collapse(root, root.childNodes.length);
}

export function shortName(name: string) {
  return name.length > 34 ? `${name.slice(0, 17)}…${name.slice(-15)}` : name;
}

function chip(d: Draft, m: DraftAttachment, el = document.createElement("span")) {
  el.replaceChildren();
  el.contentEditable = "false";
  el.dataset.attachment = m.key;
  el.dataset.kind = m.kind;
  const image = m.kind === "images" ? d.images[m.index] : undefined;
  const ref = m.kind === "refs" ? d.refs[m.index] : undefined;
  const clip = m.kind === "clips" ? d.clips[m.index] : undefined;
  const name = m.kind === "pending" ? m.name
    : m.kind === "folders" ? folderName(d.folders[m.index]!)
    : m.kind === "refs" ? (ref!.kind === "skill" ? `/${ref!.title}` : `@${ref!.title}`)
    : m.kind === "clips" ? clip!.title
    : d[m.kind][m.index]!.name;
  el.className = ref || clip
    ? "mx-0.5 inline-flex max-w-[95%] items-center gap-1 rounded bg-sky-500/10 px-1 align-[-3px] leading-4 text-sky-700 dark:text-sky-400"
    : "mx-0.5 inline-flex max-w-[95%] items-center gap-1 align-[-3px] leading-4 text-sky-700 dark:text-sky-400";
  el.title = ref?.detail ? `${name} · ${ref.detail}` : name;
  if (image || clip?.thumbUrl) {
    const img = document.createElement("img");
    img.src = image ? `data:${image.type};base64,${image.data}` : clip!.thumbUrl!;
    img.alt = "";
    img.draggable = false;
    img.className = "size-4 shrink-0 rounded-sm object-cover";
    el.append(img);
  } else if (!ref) {
    const icon = document.createElement("span");
    icon.className = m.kind === "pending" ? "size-3 animate-spin rounded-full border border-r-transparent" : "h-3.5 w-3 shrink-0 rounded-sm border border-current bg-sky-500/10";
    el.append(icon);
  }
  if (image || m.kind === "pasted") el.classList.add("cursor-pointer", "hover:underline");
  const label = document.createElement("span");
  label.textContent = shortName(name);
  label.className = "truncate";
  el.append(label);
  const size = image ? Math.floor(image.data.length * 0.75) : m.kind === "files" ? d.files[m.index]?.size : 0;
  if (size) {
    const bytes = document.createElement("small");
    bytes.textContent = size < 1048576 ? `${Math.ceil(size / 1024)} KB` : `${(size / 1048576).toFixed(1)} MB`;
    bytes.className = "shrink-0 text-[10px] tabular-nums";
    el.append(bytes);
  }
  return el;
}

function duplicateError(d: Draft, item: EditorFile): string | undefined {
  if (item.kind === "files" && item.value.id && d.files.some((f) => f.id === item.value.id)) return "That video is already attached";
  if (item.kind === "refs" && d.refs.some((r) => refKey(r) === refKey(item.value))) return "That item is already tagged";
  if (item.kind === "clips" && d.clips.some((c) => c.versionId === item.value.versionId)) return "That clip is already attached";
  if (item.kind === "folders" && d.folders.includes(item.value)) return "That folder is already attached";
}

/** Let the browser own typing, selection, dictation and undo. Only paint on
 * external changes (a drop, a removed thumbnail, a restored draft, Send). */
export function MessageEditor({ ref, insertion, draft, setDraft, onRemoveFile, onAttachmentError, onOpen, onKey, onCaret, onPaste }: {
  ref: Ref<EditorHandle>;
  insertion?: Ref<FileInsertion>;
  draft: Draft;
  setDraft: (d: Draft) => void;
  onRemoveFile?: (f: Draft["files"][number]) => void;
  onAttachmentError?: (message: string) => void;
  onOpen: (m: DraftAttachment) => void;
  onKey: (e: KeyboardEvent<HTMLDivElement>) => void;
  onCaret: (point: InsertionPoint) => void;
  onPaste: (data: DataTransfer) => boolean;
}) {
  const box = useRef<HTMLDivElement>(null);
  const last = useRef<InsertionPoint | undefined>(undefined);
  const inserting = useRef<string | null>(null);
  // Undo can recreate a chip as a different DOM node. Its key stays intact.
  const removedFiles = useRef(new Map<string, EditorFile>());
  // An uploaded file may move via cut/paste under a different chip key.
  const discarded = useRef(new Map<string, Draft["files"][number]>());
  const copied = useRef<FileSelection | null>(null);
  const pasting = useRef(new Map<string, EditorFile>());
  const { text, inline = [] } = draft;
  const commit = () => {
    for (const file of discarded.current.values()) onRemoveFile?.(file);
    discarded.current.clear();
    removedFiles.current.clear();
    copied.current = null;
  };
  useLayoutEffect(() => () => commit(), []);
  const focus = (point?: InsertionPoint) => {
    const root = box.current!;
    root.focus();
    if (point) placeCaret(root, point);
  };
  useImperativeHandle(ref, () => ({
    focus, commit,
    mark: (key) => { inserting.current = key; },
    remove: (key) => {
      const root = box.current!;
      const el = [...root.querySelectorAll<HTMLElement>("[data-attachment]")].find((e) => e.dataset.attachment === key);
      if (!el || !document.execCommand) return false;
      root.focus();
      const range = document.createRange();
      range.selectNode(el);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      return document.execCommand("delete");
    },
  }));
  useImperativeHandle(insertion, () => (key, drop) => {
    const root = box.current!;
    const range = drop && dropRange(drop.clientX, drop.clientY);
    const point = range && root.contains(range.startContainer) ? readBox(root, range).point : undefined;
    inserting.current = key;
    return point ?? readBox(root, selectionRange()).point ?? last.current;
  });

  const remember = (point?: InsertionPoint) => {
    if (!point) return;
    last.current = point;
    onCaret(point);
  };
  useLayoutEffect(() => {
    const root = box.current!;
    const current = readBox(root, selectionRange());
    const added = inline.findIndex((m) => m.key === inserting.current);
    inserting.current = null;
    if (current.text === text && current.inline.length === inline.length &&
        inline.every((m, i) => m.key === current.inline[i]?.key && m.at === current.inline[i]?.at && m.kind === current.inline[i]?.kind)) return;
    // Keep both selection endpoints and the undo history in surrounding text.
    // A batch reuses the placeholder key for its last file.
    if (added < 0 && current.text === text && current.inline.some((m) => m.kind === "pending")) {
      const existing = new Set(current.inline.map((m) => m.key));
      for (const old of current.inline) {
        if (old.kind !== "pending") continue;
        const end = inline.findIndex((m) => m.key === old.key);
        if (end < 0) old.element.remove();
        else if (inline[end]!.kind !== "pending") {
          let start = end;
          while (start > 0 && !existing.has(inline[start - 1]!.key)) start--;
          old.element.before(...inline.slice(start, end).map((m) => chip(draft, m)));
          chip(draft, inline[end]!, old.element);
        }
      }
      const updated = readBox(root, selectionRange());
      if (updated.inline.length === inline.length && updated.inline.every((m, i) => m.key === inline[i]?.key && m.at === inline[i]?.at)) {
        remember(updated.point);
        return;
      }
    }
    const nodes = inlineParts(text, inline).map((part) => typeof part === "string" ? part : chip(draft, part));
    root.replaceChildren(...nodes);
    if (text.endsWith("\n") && inline.at(-1)?.at !== text.length) root.append(document.createElement("br"));
    const previous = current.point;
    const before = previous && current.inline.slice(0, previous.preceding).reverse().find((m) => inline.some((item) => item.key === m.key));
    const preceding = before ? inline.findIndex((m) => m.key === before.key) + 1 : 0;
    const point = added >= 0 ? { at: inline[added]!.at, preceding: added + 1 }
      : previous && previous.at <= text.length && current.text === text ? { at: previous.at, preceding }
      : { at: text.length, preceding: inline.length };
    last.current = point;
    if (added >= 0 || document.activeElement === root) {
      focus(point);
      remember(point);
      if (added >= 0) root.querySelectorAll<HTMLElement>("[data-attachment]")[added]?.scrollIntoView?.({ block: "nearest" });
    }
  }, [draft]);

  const syncCaret = () => remember(readBox(box.current!, selectionRange()).point);
  const edit = () => {
    const next = readBox(box.current!, selectionRange());
    // Removal shifts later indices. The order in the sentence can differ from upload order.
    const removed = inline.filter((m) => m.kind !== "pending").filter((m) => !next.inline.some((item) => item.key === m.key));
    let d = draft;
    for (const m of removed.sort((a, b) => b.index - a.index)) {
      const file = fileOf(d, m)!;
      if (file.kind === "files") {
        if (file.value.id) discarded.current.set(file.value.id, file.value);
        else onRemoveFile?.(file.value);
      }
      removedFiles.current.set(m.key, file);
      d = removeAttachment(d, m.kind, m.index);
    }
    d = { ...d };
    const marks: DraftAttachment[] = [];
    for (const { key, at, element } of next.inline) {
      const m = d.inline?.find((item) => item.key === key);
      if (m) {
        marks.push({ ...m, at });
        continue;
      }
      const file = pasting.current.get(key) ?? removedFiles.current.get(key);
      if (!file) continue;
      const fromPaste = pasting.current.has(key);
      if (!fromPaste) {
        const dup = duplicateError(d, file);
        const trial = { ...d };
        const problem = dup ?? (appendFile(trial, file, key, at), attachmentLimit(trial));
        if (problem) {
          removedFiles.current.delete(key);
          element.remove();
          onAttachmentError?.(problem);
          continue;
        }
      }
      const restored = appendFile(d, file, key, at);
      removedFiles.current.delete(key);
      if (file.kind === "files" && file.value.id) discarded.current.delete(file.value.id);
      if (fromPaste) {
        const selection = window.getSelection();
        const atEnd = selection?.focusNode && element.contains(selection.focusNode);
        chip(d, restored, element);
        if (atEnd) {
          const after = document.createRange();
          after.setStartAfter(element);
          selection.collapse(after.startContainer, after.startOffset);
        }
      }
      element.contentEditable = "false";
      marks.push(restored);
    }
    setDraft({ ...d, text: next.text, inline: marks });
    remember(next.point ? { ...next.point, preceding: Math.min(next.point.preceding, marks.length) } : { at: next.text.length, preceding: marks.length });
  };

  const selected = () => {
    const range = selectionRange();
    if (!range || range.collapsed || !box.current?.contains(range.commonAncestorContainer)) return;
    const holder = document.createElement("div");
    holder.append(range.cloneContents());
    return readBox(holder);
  };
  const copy = (e: ClipboardEvent<HTMLDivElement>, cut: boolean) => {
    copied.current = null;
    const part = selected();
    if (!part?.inline.length) return;
    e.preventDefault();
    const files: FileSelection["files"] = [];
    for (const { at, key } of part.inline) {
      const mark = inline.find((m) => m.key === key);
      const item = mark && fileOf(draft, mark);
      if (!item) return onAttachmentError?.("Wait for the files to finish loading");
      files.push({ at, item });
    }
    const clip = { token: attachmentKey(), text: part.text, files };
    copied.current = clip;
    e.clipboardData.setData(FILE_CLIPBOARD, clip.token);
    e.clipboardData.setData("text/plain", clipboardText(clip));
    if (cut) document.execCommand("delete");
  };
  const paste = (e: ClipboardEvent<HTMLDivElement>) => {
    const clip = copied.current;
    // Some WebKit ports expose only the plain text and no clipboard types.
    const data = e.clipboardData;
    if (!clip || !(data.getData(FILE_CLIPBOARD) === clip.token ||
        (!data.types.length && data.getData("text/plain") === clipboardText(clip)))) {
      if (onPaste(data)) e.preventDefault();
      return;
    }
    e.preventDefault();
    let trial = { ...draft };
    for (const { key } of selected()?.inline ?? []) {
      const mark = trial.inline?.find((m) => m.key === key);
      if (mark && mark.kind !== "pending") trial = removeAttachment(trial, mark.kind, mark.index);
    }
    for (const { item } of clip.files) {
      const dup = duplicateError(trial, item);
      if (dup) return onAttachmentError?.(dup);
      appendFile(trial, item, "", 0);
    }
    const problem = attachmentLimit(trial);
    if (problem) return onAttachmentError?.(problem);
    if (!pasteFiles(e.currentTarget, clip, pasting.current)) onAttachmentError?.("Could not paste the files");
  };

  return (
    <div
      ref={box}
      role="textbox"
      aria-label="Message the assistant"
      aria-multiline
      contentEditable="plaintext-only"
      onInput={edit}
      onClick={(e) => {
        const key = (e.target as HTMLElement).closest<HTMLElement>("[data-attachment]")?.dataset.attachment;
        const m = inline.find((item) => item.key === key);
        if (m) onOpen(m);
        else syncCaret();
      }}
      onKeyUp={syncCaret}
      onSelect={syncCaret}
      onKeyDown={onKey}
      onCopy={(e) => copy(e, false)}
      onCut={(e) => copy(e, true)}
      onPaste={paste}
      data-placeholder={text || inline.length ? undefined : "Message"}
      className="max-h-40 min-h-8 w-full overflow-y-auto bg-transparent px-2 py-1.5 text-sm leading-5 whitespace-pre-wrap [overflow-wrap:anywhere] outline-none before:pointer-events-none before:absolute before:text-muted-foreground/70 before:content-[attr(data-placeholder)]"
    />
  );
}
