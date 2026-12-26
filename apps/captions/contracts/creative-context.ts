/** User material, never executable instructions. A decision may be local to a single use of a source. */
export const referenceKinds = ["reference", "truth", "preference", "decision", "example", "hypothesis", "production", "result"] as const;
export type ReferenceKind = typeof referenceKinds[number];
export type ContextKind = ReferenceKind | "skill" | "knowledge" | "rule" | "workspace";
export interface CreativeReference {
  title: string;
  kind: ReferenceKind;
  source?: string;
  text?: string;
  quote?: string;
  reason?: string;
  production?: string;
  outcome?: string;
  tags?: string[];
  related?: string[];
  start_s?: number;
  end_s?: number;
}
export interface ContextItem extends Omit<CreativeReference, "kind"> {
  id: string;
  kind: ContextKind;
  revision: number;
  updated: number;
  origin: string;
  imageSource?: string;
  capture?: { chat: string; message: string };
}
export type ContextHit = Pick<ContextItem, "id" | "title" | "kind" | "revision" | "updated" | "origin" | "production" | "source" | "start_s" | "end_s"> & { snippet: string };
export interface ContextPage { workspace: string | null; hits: ContextHit[]; total: number; next_offset?: number }
