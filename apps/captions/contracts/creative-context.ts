/** User material, never executable instructions. A decision may be local to a single use of a source. */
export const referenceKinds = ["reference", "truth", "preference", "decision", "example", "hypothesis", "production", "result", "observation"] as const;
export type ReferenceKind = typeof referenceKinds[number];
export type ContextKind = ReferenceKind | "skill" | "knowledge" | "rule" | "workspace";
export const relationTypes = ["supports", "contradicts", "supersedes", "illustrates", "responds_to", "derived_from"] as const;
export interface EvidenceRelation {
  type: typeof relationTypes[number];
  id: string;
  revision?: number;
  actor?: string;
}
export interface ReferenceAttachment {
  state: "saved" | "pending" | "incomplete" | "failed" | "pointer";
  reason?: string;
  version_id?: string;
  sha256?: string;
  save_id?: string;
}
export interface CreativeReference {
  observed_at?: number;
  actor?: string;
  selection?: string;
  production_id?: string;
  version_id?: string;
  edit_id?: string;
  review_id?: string;
  workshop_id?: string;
  aliases?: string[];
  sha256?: string;
  event_id?: string;
  part_id?: string;
  relations?: EvidenceRelation[];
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
  indexed_at?: number;
  attachment?: ReferenceAttachment;
  receipt?: "created" | "existing" | "deleted" | "new" | "ambiguous" | "conflict";
  capture?: { chat: string; message: string };
}
export type ContextHit = Pick<ContextItem, "id" | "title" | "kind" | "revision" | "updated" | "origin" | "production" | "source" | "start_s" | "end_s"> & { snippet: string };
export interface ContextPage { workspace: string | null; hits: ContextHit[]; total: number; next_offset?: number }
