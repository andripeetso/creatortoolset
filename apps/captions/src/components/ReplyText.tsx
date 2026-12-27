import { isValidElement, memo, useRef, type ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import { useInRouterContext, useNavigate } from "react-router";
import remarkGfm from "remark-gfm";
import { CopyButton } from "@/components/workshop/CopyButton";
import { styleLink } from "@/lib/design/focus";
import { cn } from "@/lib/utils";

/** A path of this app ("/review/…"), not another site's address. */
const inApp = (href?: string) => !!href && /^\/(?!\/)/.test(href);

function inAppPath(href?: string): string | null {
  if (!href) return null;
  if (inApp(href)) return href;
  if (typeof window === "undefined") return null;
  try {
    const url = new URL(href);
    return url.origin !== "null" && url.origin === window.location.origin && inApp(url.pathname) ? url.pathname + url.search + url.hash : null;
  } catch {
    return null;
  }
}

function plainText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(plainText).join("");
  return isValidElement<{ children?: ReactNode }>(node) ? plainText(node.props.children) : "";
}

/** A file this server hands out ("/api/exports/…/file"): it is saved, not a page to move to. */
const isFile = (href?: string) => !!href && href.startsWith("/api/");

/** A link in a reply: a page of this app opens here, with the chat still there; a file of this server downloads; anything else opens in a new tab. */
function ReplyLink({ href, children }: { href?: string; children?: ReactNode }) {
  const look = "select-text text-violet-300 underline decoration-violet-500/40 underline-offset-2 hover:text-violet-200";
  const routed = useInRouterContext();
  const path = inAppPath(href);
  if (isFile(path ?? undefined)) {
    return (
      <a href={path!} download className={look}>
        {children}
      </a>
    );
  }
  return path && routed ? (
    <AppLink href={styleLink(path, plainText(children))} className={look}>
      {children}
    </AppLink>
  ) : (
    <a href={href} target="_blank" rel="noreferrer" className={look}>
      {children}
    </a>
  );
}

function AppLink({ href, className, children }: { href: string; className: string; children?: ReactNode }) {
  const navigate = useNavigate();
  return (
    <a
      href={href}
      className={className}
      onClick={(e) => {
        // a modified click still opens a tab, as any link does
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
        e.preventDefault();
        // a link to another chat (/?chat=<id>) opens that chat and leaves the page where it is
        navigate(/^\/\?chat=[^&#]+$/.test(href) ? { search: href.slice(1) } : href);
      }}
    >
      {children}
    </a>
  );
}

/** A block of text to paste somewhere (a prompt, code): its long lines wrap, and Copy takes it word for word. */
function CodeBlock({ children }: { children?: ReactNode }) {
  const ref = useRef<HTMLPreElement>(null);
  return (
    <div className="relative my-2">
      <pre ref={ref} className="rounded-md bg-muted p-2 pr-9 text-xs whitespace-pre-wrap [overflow-wrap:anywhere] [&_code]:font-mono">
        {children}
      </pre>
      <CopyButton
        text={() => ref.current?.textContent?.replace(/\n$/, "") ?? ""}
        title="Copy"
        className="absolute top-1.5 right-1.5 flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-background hover:text-foreground"
      />
    </div>
  );
}

/** The AI's reply as formatted text, not markdown source; a single line break stays a break. */
const REPLY: Components = {
  p: ({ children }) => <p className="my-2 whitespace-pre-line first:mt-0 last:mb-0">{children}</p>,
  ul: ({ children }) => <ul className="my-2 list-disc space-y-1 pl-5 first:mt-0 last:mb-0">{children}</ul>,
  ol: ({ children }) => <ol className="my-2 list-decimal space-y-1 pl-5 first:mt-0 last:mb-0">{children}</ol>,
  li: ({ children }) => <li className="pl-0.5 [&>p]:my-0">{children}</li>,
  h1: ({ children }) => <p className="mb-1 mt-3 font-semibold first:mt-0">{children}</p>,
  h2: ({ children }) => <p className="mb-1 mt-3 font-semibold first:mt-0">{children}</p>,
  h3: ({ children }) => <p className="mb-1 mt-3 font-semibold first:mt-0">{children}</p>,
  strong: ({ children }) => <strong className="font-semibold">{children}</strong>,
  a: ({ href, children }) => <ReplyLink href={href}>{children}</ReplyLink>,
  // A picture from another site is never loaded: the request itself would hand that site whatever the address
  // carries, and an AI can be talked into writing one (a pasted source, a page it read). It shows as a link.
  img: ({ src, alt }) => (inApp(src) ? <img src={src} alt={alt ?? ""} className="my-2 max-w-full rounded-md" /> : <ReplyLink href={src}>{alt || src}</ReplyLink>),
  pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
  // Inline backticks in chat replies are usually stray model formatting, not code: render as normal prose; fenced blocks stay monospace in CodeBlock.
  code: ({ children }) => <code className="font-sans">{children}</code>,
  blockquote: ({ children }) => <blockquote className="my-2 border-l-2 border-border pl-3 text-muted-foreground">{children}</blockquote>,
  table: ({ children }) => (
    <div className="my-2 overflow-x-auto">
      <table className="w-full border-collapse text-xs">{children}</table>
    </div>
  ),
  th: ({ children }) => <th className="border border-border px-2 py-1 text-left font-semibold">{children}</th>,
  td: ({ children }) => <td className="border border-border px-2 py-1 align-top">{children}</td>,
  hr: () => <hr className="my-3 border-border" />,
};

/** An address in plain text, without the full stop or bracket that ends the sentence around it. */
const URL_IN_TEXT = /https?:\/\/[^\s<>"']*[^\s<>"'.,;:!?)\]]/g;

/** The parts of plain text: words, and addresses to show as links. */
export function linkParts(text: string): Array<{ text: string; href?: string }> {
  const out: Array<{ text: string; href?: string }> = [];
  let at = 0;
  for (const m of text.matchAll(URL_IN_TEXT)) {
    if (m.index! > at) out.push({ text: text.slice(at, m.index) });
    out.push({ text: m[0], href: m[0] });
    at = m.index! + m[0].length;
  }
  if (at < text.length) out.push({ text: text.slice(at) });
  return out;
}

/** Plain text (a person's own message, an error) with its addresses as links that open in a new tab. */
export function LinkedText({
  text,
  linkClass = "underline underline-offset-2",
  bare = false,
}: {
  text: string;
  linkClass?: string;
  /** Show links without their https:// so a short address stays on the line. */
  bare?: boolean;
}) {
  return (
    <>
      {linkParts(text).map((p, i) =>
        p.href ? (
          <a key={i} href={p.href} target="_blank" rel="noreferrer" className={cn("select-text [overflow-wrap:anywhere]", linkClass)}>
            {bare ? p.text.replace(/^https?:\/\/(?:www\.)?/i, "") : p.text}
          </a>
        ) : (
          p.text
        ),
      )}
    </>
  );
}

// Typing in the composer shouldn't reparse Markdown for every previous reply.
export const ReplyText = memo(function ReplyText({ text }: { text: string }) {
  return (
    <ReactMarkdown remarkPlugins={[remarkGfm]} components={REPLY}>
      {text}
    </ReactMarkdown>
  );
});
