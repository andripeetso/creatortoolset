/** Shared by workspace context, Skills over MCP and the two downloadable packages. */
export const creatorWorkflows = [
  {
    name: "fix-review-notes", title: "Fix Review Notes", area: "editor",
    description: "Reconcile timecoded feedback across video versions and verify revisions in each deliverable.",
    body: `Start with the requested action. If the creator is still watching, wait. For an audit, report findings without changing the cut or its comments. For pasted notes, group them by scene, identify conflicts and give an actionable revision list.

With Creator Toolset, locate the exact asset and version in list_reviews and get_review. Separate approval of a sample, an opening and a full film. Read the requested version, replies, drawings and references. Continue frame_offset while there is another page. Read history separately. Trace open older notes to the same moment in today's cut with feedback_trace or compare the scenes. Mark each as applicable, already addressed, superseded or uncertain. Never apply an old timecode to a new cut blindly.

For revisions, preserve the accepted baseline. A changed claim may require script, performance, graphic and caption changes together. For repeated glitches inspect other occurrences. Make a new version using the available editor or original production files. Keep a working record of source note, scene, change and evidence per output.

Reopen the delivered version. Inspect motion and audio around each fix in every affected copy. Use get_review with the source version and checks per output to find missed notes. Coverage only counts reported IDs. It cannot prove the result. Re-read for late notes. Only reply or resolve within the requested scope after verification. Return version links, what changed and outstanding items with reasons. Never infer approval.`,
  },
  {
    name: "video-quality-check", title: "Video Quality Check", area: "editor",
    description: "Inspect an existing video for broken speech, sound, visual continuity, captions and delivery errors.",
    body: `Identify the exact export, intended audience, aspect ratio and requested versions. For a script or stills alone give a targeted test plan and say what requires playback. With Creator Toolset, use editor_get or get_review to identify the file and scene_inspect or available playback tools to inspect it. Separate observed defects from creative preferences.

Listen through joins at normal speed. Check clipped consonants, doubled syllables, breath edits, pronunciation and whether emphasis changes the meaning. Compare source handles around suspect cuts. Listen for repeated music cues, masking, effects arriving early and abrupt changes of room tone. Check the ending through silence.

Watch across transitions. Look for single-frame flashes, resets, overlapping animation exits, unreadable labels, awkward crops and shots contradicting the narration. Check captions against the actual words, pauses, shot changes and safe area. When a fault recurs, test the common edit rule across the film.

Return time range, symptom, evidence, impact and smallest repair for each finding. Distinguish full playback from sampling. Recheck corrected ranges in every delivered aspect ratio and caption variant. Never claim an unheard mix or unseen export passed.`,
  },
  {
    name: "find-my-footage", title: "Find My Footage", area: "editor",
    description: "Turn a script into a shot list or locate matching moments in a connected media library.",
    body: `Break the script into visible actions and changes of idea. For each beat specify what the viewer should see, why, and whether staying on the speaker is stronger. Without a library give search phrases, coverage gaps and a pickup list.

With Creator Toolset use media_search for the action, setting, participants and synonyms. Check adjacent takes. Compare media_inspect and media_look against the requested action, framing, timing, sound and available handles. A matching transcript alone does not prove a visible action. Preserve continuity and flag reused shots.

Return a ranked selection with source name, usable in and out, matching line, evidence and one fallback where useful. Label missing coverage honestly. Keep selection separate from starting an edit.`,
  },
  {
    name: "create-a-video", title: "Create a Video", area: "editor",
    description: "Plan or produce a video from a brief, script, source clips and accepted style references.",
    body: `Identify the viewer, promise, evidence and delivery formats from the brief. Inspect supplied material first. Without the files return a beat sheet with actual lines, coverage and missing assets.

Use editor_guide and context_search for relevant preferences and earlier decisions. Check editor_list for work to resume. Compare actual takes before choosing the strongest delivery. Preserve natural speech and use cutaways where they clarify a point. Match references by intent, timing and information density. Let the creator's latest direction override defaults.

Choose the available production method that fits the edit. Use editor_create for a new project or resume the existing source. Keep custom animation or audio work editable. If a sample was requested, deliver that scope. If the creator already requested the batch, carry accepted choices across it while tailoring each opening and ending.

Verify the rendered picture and sound, follow work through completion where possible, and return a link for each requested version in Review. Distinguish a queued render from a playable cut. Do not publish unless requested.`,
  },
  {
    name: "write-like-me", title: "Write Like Me", area: "workshop",
    description: "Draft or revise creator scripts using the creator’s examples, audience and saved voice preferences.",
    body: `Read the creator's draft and a few representative examples. With Creator Toolset, use context_search and context_get for the correct workspace, then workshop_session for the source piece. Distinguish the creator's words from assistant drafts. Identify sentence length, spoken rhythm, recurring points of view and language they avoid. Without examples draft from the brief and state any voice assumption.

Open on a specific observation or tension. Build each beat from a claim, concrete evidence and a reason to continue. Read aloud for repeated setups, hard-to-say joins and an ending that overexplains. Preserve facts and uncertainty. Never invent first-person experiences or silently change an approved line.

Return a usable draft in the requested format. If asked to save it, update the intended Workshop piece or create the requested variant and return its location. Keep project-specific corrections out of global preferences.`,
  },
  {
    name: "repurpose-content", title: "Repurpose Content", area: "workshop",
    description: "Adapt an existing video or article into standalone shorts, posts or carousel scripts.",
    body: `Read the source and requested destinations. Use workshop_session, get_review or the supplied transcript to locate actual passages. Choose distinct ideas that stand on their own. Retain qualifying context and credit. Without connected media supply scripts and source references, leaving unknown timecodes blank.

For each short, identify the first complete thought, supporting moment and final payoff. Provide source ranges and framing notes. For a carousel assign one visible claim and supporting example per slide. For a post write an opening and a concrete takeaway that suit its audience. Avoid repeating the same hook across the set.

If production was requested, reuse the approved style and inspect each crop, caption, first word and ending separately. Organize outputs under the intended project. Return a checklist with a link or remaining dependency for every requested item. Distribution and scheduling require an explicit request.`,
  },
] as const;
