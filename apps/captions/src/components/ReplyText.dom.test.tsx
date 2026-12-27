// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import ReactMarkdown from "react-markdown";
import { expect, it, vi } from "vitest";
import { ReplyText } from "./ReplyText";

vi.mock("react-markdown", { spy: true });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("skips Markdown for unchanged replies and renders replacement text in the same turn", () => {
  const div = document.createElement("div");
  const root = createRoot(div);
  const render = (text: string) => act(() => root.render(<ReplyText text={text} />));
  try {
    render("**First**");
    expect(div.querySelector("strong")?.textContent).toBe("First");
    vi.mocked(ReactMarkdown).mockClear();
    render("**First**");
    expect(ReactMarkdown).not.toHaveBeenCalled();
    render("**Fresh**");
    expect(div.querySelector("strong")?.textContent).toBe("Fresh");
  } finally {
    act(() => root.unmount());
  }
});
