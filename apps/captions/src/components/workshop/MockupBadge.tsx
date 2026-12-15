/** A preview label only. It never enters the slide copy or a Designer frame. */
export function MockupBadge() {
  return (
    <span className="pointer-events-none inline-flex shrink-0 select-none items-center rounded border border-[#e3ac39] bg-[#fff1c4] px-1.5 py-0.5 font-sans text-[9px] font-bold leading-tight tracking-[.08em] text-[#653700]">
      MOCKUP
    </span>
  );
}
