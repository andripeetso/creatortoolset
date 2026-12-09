// @vitest-environment happy-dom
import { act, useRef } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { TimelineFrame } from "./TimelineFrame";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Frame() {
  const scroller = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  return <TimelineFrame scroller={scroller} inner={inner} seconds={1000} pps={100} rulerHeight={20}><div /></TimelineFrame>;
}

it("draws the ruler's marks for where the view has scrolled to", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(<Frame />));
    const marks = () => [...host.querySelectorAll("span")].map((s) => s.textContent);
    // a thousand seconds at 100 px each: only the marks near what shows are drawn
    expect(marks()).toContain("0:05");
    expect(marks()).not.toContain("8:20");
    const scroller = host.firstElementChild as HTMLElement;
    await act(async () => {
      scroller.scrollLeft = 50_000;
      scroller.dispatchEvent(new Event("scroll"));
    });
    expect(marks()).toContain("8:20");
    expect(marks()).not.toContain("0:05");
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
