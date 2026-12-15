import { useImperativeHandle, useLayoutEffect, useRef, type KeyboardEvent, type Ref } from "react";
import { inlineParts } from "@contracts/assistant";
import { folderName, type Draft, type DraftAttachment } from "./draft";
import { removeAttachment, type InsertionPoint } from "./draft-inline";

export type FileInsertion = (key: string, drop?: { clientX: number; clientY: number }) => InsertionPoint | undefined;
export type EditorHandle = { focus: (point?: InsertionPoint) => void };

/** Read the plain text and the file positions in one walk. Never count a chip's
 * label as typed words. A trailing br is the browser's empty line placeholder. */
function readBox(root: HTMLElement, range?: Range | null) {
  let text = "";
  const inline: { at: number; key: string; kind?: string }[] = [];
  let point: InsertionPoint | undefined;
  function visit(node: Node) {
    const here = node === range?.startContainer;
    if (node.nodeType === Node.TEXT_NODE) {
      if (here) point = { at: text.length + range.startOffset, preceding: inline.length };
      text += node.textContent;
    } else if (node instanceof HTMLElement && node.dataset.attachment) {
      inline.push({ at: text.length, key: node.dataset.attachment, kind: node.dataset.kind });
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

function dropRange(x: number, y: number) {
  if (document.caretRangeFromPoint) return document.caretRangeFromPoint(x, y);
  const pos = document.caretPositionFromPoint?.(x, y);
  if (!pos) return null;
  const range = document.createRange();
  range.setStart(pos.offsetNode, pos.offset);
  return range;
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

function chip(d: Draft, m: DraftAttachment) {
  const el = document.createElement("span");
  el.contentEditable = "false";
  el.dataset.attachment = m.key;
  el.dataset.kind = m.kind;
  el.className = "mx-0.5 inline-flex max-w-[95%] items-center gap-1 align-[-3px] leading-4 text-sky-700 dark:text-sky-400";
  const image = m.kind === "images" ? d.images[m.index] : undefined;
  const name = m.kind === "pending" ? m.name : m.kind === "folders" ? folderName(d.folders[m.index]!) : d[m.kind][m.index]!.name;
  el.title = name;
  if (image) {
    const img = document.createElement("img");
    img.src = `data:${image.type};base64,${image.data}`;
    img.alt = "";
    img.draggable = false;
    img.className = "size-4 shrink-0 rounded-sm object-cover";
    el.append(img);
  } else {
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

/** Let the browser own typing, selection, dictation and undo. Only paint on
 * external changes (a drop, a removed thumbnail, a restored draft, Send). */
export function MessageEditor({ ref, insertion, draft, setDraft, onRemoveFile, onOpen, onKey, onCaret, onPaste }: {
  ref: Ref<EditorHandle>;
  insertion?: Ref<FileInsertion>;
  draft: Draft;
  setDraft: (d: Draft) => void;
  onRemoveFile?: (f: Draft["files"][number]) => void;
  onOpen: (m: DraftAttachment) => void;
  onKey: (e: KeyboardEvent<HTMLDivElement>) => void;
  onCaret: (point: InsertionPoint) => void;
  onPaste: (data: DataTransfer) => boolean;
}) {
  const box = useRef<HTMLDivElement>(null);
  const last = useRef<InsertionPoint | undefined>(undefined);
  const inserting = useRef<string | null>(null);
  const { text, inline = [] } = draft;
  const focus = (point?: InsertionPoint) => {
    const root = box.current!;
    root.focus();
    if (point) placeCaret(root, point);
  };
  useImperativeHandle(ref, () => ({ focus }));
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
      if (m.kind === "files") onRemoveFile?.(d.files[m.index]!);
      d = removeAttachment(d, m.kind, m.index);
    }
    const marks = next.inline.flatMap(({ key, at }) => {
      const m = d.inline?.find((item) => item.key === key);
      return m ? [{ ...m, at }] : [];
    });
    setDraft({ ...d, text: next.text, inline: marks });
    remember(next.point ?? { at: next.text.length, preceding: marks.length });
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
      onPaste={(e) => onPaste(e.clipboardData) && e.preventDefault()}
      data-placeholder={text || inline.length ? undefined : "Message"}
      className="max-h-40 min-h-8 w-full overflow-y-auto bg-transparent px-2 py-1.5 text-sm leading-5 whitespace-pre-wrap [overflow-wrap:anywhere] outline-none before:pointer-events-none before:absolute before:text-muted-foreground/70 before:content-[attr(data-placeholder)]"
    />
  );
}
