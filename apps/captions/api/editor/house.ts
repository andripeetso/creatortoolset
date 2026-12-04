/**
 * The house defaults for a cut, as the chat's tools and the director's pass both state them. Its own module so the chat
 * (chat.ts, which the assistant imports) and the editor tools (mcp-tools/editor-agent.ts) share one text without a cycle.
 */
export const HOUSE_RULES =
  "House defaults, for the cut when the brief and the person's notes say nothing else: the face on camera in the first 1.5 s (the hook); the call to action on camera; cutaways 1.2 to 2.4 s; a sound effect about every 2 s, at -12 dB, on the cuts. The person's notes override these, and these never block a note.";
