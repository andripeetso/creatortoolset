// The look the app's timelines share (the editor's, components/nle/NleTracks.tsx, and Review's,
// components/EditTimeline.tsx). The editor stands inside a `dark` element and is dark in both themes; Review's wears
// the page's theme: light beds and name cells there, under the same clips (their colours carry white words and
// waveforms, so they stay as they are).

/** The bed the lanes lie on: the scroller's own colour. */
export const TL_BED = "bg-[#e6e6ea] dark:bg-[#151517]";
/** The ruler's band. */
export const TL_RULER = "bg-[#f4f4f6] border-b border-black/15 dark:bg-[#1d1d20] dark:border-black/60";
/**
 * The column of lane names, kept in place while the lanes scroll under it. Its shadow reaches 2 px past the scroller's
 * left edge: a scroller that starts at a fraction of a pixel leaves a sliver there, and the clips showed through it.
 * A shadow, because a name cell clips whatever is inside it.
 */
export const TL_HEAD = "sticky left-0 z-20 shrink-0 border-r border-black/15 bg-[#f4f4f6] shadow-[-2px_0_0_#f4f4f6] dark:border-black/60 dark:bg-[#1f1f23] dark:shadow-[-2px_0_0_#1f1f23]";
/** The line under each lane. */
export const TL_LANE = "border-b border-black/10 dark:border-black/50";
/** The stripe along a lane's name, by what the lane carries. */
export const TL_STRIPE = { video: "bg-[#3d6e9c]", sound: "bg-[#2f8a5e]" };
/** A track's badge (V1, A2). */
export const TL_BADGE = "shrink-0 rounded-[3px] border border-[#b04848] bg-[#7a2c2c] px-1 font-mono text-[10px] leading-[14px] font-semibold text-white";
/** A clip's box and its name bar, by what it is. */
export const TL_CLIP = {
  video: { box: "border-[#5d7d9c] bg-[#2b4157]", bar: "bg-[#41607f] text-white" },
  sound: { box: "border-[#3a9a6e] bg-[#1d6b47]", bar: "bg-[#25805a] text-white" },
  offline: { box: "border-[#a32424] bg-[#4a0909]", bar: "bg-[#7d1111] text-red-50" },
};
