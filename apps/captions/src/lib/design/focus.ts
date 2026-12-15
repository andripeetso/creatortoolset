export type DesignFocus = { styles: number[]; slide?: number; frame?: number };

/** Older replies linked a named style (or several) to the whole design. */
export function styleLink(href: string, label: string): string {
  if (!/^\/design\/[\w-]+$/.test(href) || !/^styles?\s+\d+(?:\s*(?:,|&|and)\s*(?:style\s+)?\d+)*$/i.test(label.trim())) return href;
  return href + "?styles=" + label.match(/\d+/g)!.join(",");
}

export function designFocus(search: string): DesignFocus | undefined {
  const params = new URLSearchParams(search);
  const frame = params.get("frame");
  if (frame && /^\d+$/.test(frame) && Number.isSafeInteger(Number(frame))) return { styles: [], frame: Number(frame) };
  const styles = params.get("styles");
  const slide = params.get("slide");
  if (!styles || !/^\d+(,\d+)*$/.test(styles) || (slide !== null && !/^\d+$/.test(slide))) return;
  return { styles: styles.split(",").map(Number), slide: slide === null ? undefined : Number(slide) };
}

/** Frames on different rows can be interleaved in the saved document. */
export function matchesFocus(name: string | undefined, focus: DesignFocus, frame?: number): boolean {
  if (focus.frame !== undefined) return focus.frame === frame;
  const parts = name?.trim().match(/^style\s+(\d+)\b(?:\s*[-–—·:|]?\s*slide\s+(\d+)\b)?/i);
  return !!parts && focus.styles.includes(Number(parts[1])) && (focus.slide === undefined || focus.slide === Number(parts[2]));
}
