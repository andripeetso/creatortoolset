import { pick, str, ToolError, when, type Args, type ToolModule } from "./types";

const DEFAULT_TRANSCRIPT_PAGE = 12_000;
const MAX_TRANSCRIPT_PAGE = 100_000;

/** Video Notes for the assistant and external MCP clients: list notes and paginate full transcripts without truncation. */
export const notesTools: ToolModule = {
  defs: [
    {
      name: "notes_list",
      description: "The user's Video Notes, newest first: id, name, status (processing, ready, error), length (minutes:seconds), when it was recorded (UTC) and its link. limit = how many (default 30). notes_get reads summaries/blocks; notes_transcript reads paginated transcripts.",
      inputSchema: { type: "object", properties: { limit: { type: "integer" } } },
    },
    {
      name: "notes_transcript",
      description:
        "Read a Video Note's transcript with character pagination (offset, limit) so long recordings can be read in full without truncation. id = note id (from notes_list).",
      inputSchema: {
        type: "object",
        properties: {
          id: str,
          offset: { type: "integer", description: "0-based character offset (default 0)" },
          limit: { type: "integer", description: "characters to return (default 12000, max 100000)" },
        },
        required: ["id"],
      },
    },
  ],
  handlers: {
    notes_list: async (a, ctx) => {
      // the route lists the caller's own notes, newest first
      const all = await ctx.json<Args[]>("/api/clips");
      const limit = Math.max(1, Math.min(Number(a.limit) || 30, 100));
      return {
        notes: all.slice(0, limit).map((c) => {
          const s = Math.round(Number(c.duration) || 0);
          return { ...pick(c, ["id", "name", "status"]), ...(s ? { length: `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}` } : {}), when: when(c.createdAt), link: `${ctx.origin}/video-notes/${String(c.id)}` };
        }),
        ...(all.length > limit ? { more: all.length - limit } : {}),
      };
    },
    notes_transcript: async (a, ctx) => {
      const id = typeof a.id === "string" ? a.id.trim() : "";
      if (!id) throw new ToolError("Give the Video Note's id: notes_list lists them.");
      const base = `/api/clips/${encodeURIComponent(id)}`;
      const note = await ctx.json<Args>(base);
      if (note.owner !== ctx.user.username && ctx.user.role !== "admin") {
        throw new ToolError("Not found, or not this account's.");
      }
      if (note.status !== "ready" || !note.hasTranscript) {
        return {
          ...pick(note, ["id", "name", "status"]),
          transcript: "",
          total: 0,
          offset: 0,
          note: note.status === "processing" ? "Still processing: try again shortly." : "This note has no transcript.",
          link: `${ctx.origin}/video-notes/${String(note.id)}`,
        };
      }
      const { words = [] } = await ctx.json<{ words?: Array<{ text: string }> }>(`${base}/transcript`);
      const full = words.map((w) => w.text).join(" ").replace(/\s+/g, " ").trim();
      const offset = Math.max(0, Math.floor(Number(a.offset) || 0));
      const limit = Math.max(1, Math.min(MAX_TRANSCRIPT_PAGE, Math.floor(Number(a.limit) || DEFAULT_TRANSCRIPT_PAGE)));
      const slice = full.slice(offset, offset + limit);
      const next = offset + slice.length;
      return {
        ...pick(note, ["id", "name", "status"]),
        transcript: slice,
        offset,
        total: full.length,
        ...(next < full.length ? { next_offset: next } : {}),
        link: `${ctx.origin}/video-notes/${String(note.id)}`,
      };
    },
  },
  steps: {
    notes_list: "Looking through your Video Notes",
    notes_transcript: "Reading the Video Note transcript",
  },
};
