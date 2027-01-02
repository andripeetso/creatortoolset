import { finishReferences, preserveAttachment } from "./lib/reference-media";
import type { ContextItem } from "../contracts/creative-context";
import { chatReferences, keepReferences, type Scope as ReferenceScope } from "./lib/creative-references";
import { Hono, type Context } from "hono";
import { footageProfile, workspaceContext, workspaceOf } from "./lib/workshop/context";
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AuthVars } from "./auth";
import { NATIVE_VIEWING } from "./lib/design-guidance";
import type { SessionUser } from "./users";
import { aiFor, aiScope, completeWithFallback } from "./ai-complete";
import { cleanTitle, sourceOf, TITLE_SYSTEM, titlePrompt, type TitleSource } from "./lib/chat-title";
import { findUser } from "./users";
import { innerCall, jobTurn, mintJobToken, moveJobTokens, onRecoverableJob, revokeJobTokens, touchJobTokens } from "./auth";
import { announceSoon } from "./lib/announce-soon";
import { noteFailure } from "./lib/failures";
import { env, hasTeam, serverKind } from "./lib/env";
import { instanceIn, limitFallbacks, MODE_RE, MODEL_RE, routeFor, routeForInstance, runFields, type Route } from "./lib/providers";
import { EFFORTS, type Selection } from "../contracts/providers";
import { validTimezone } from "../contracts/automations";
import { canSteer, steerReply } from "./lib/steering";
import { adoptKept, adoptMacClaude, dropUnowned, keepsSessions, keepsWork, keptOpen, onBackgroundWork, type MacBackground, MacClaudeError, onAdopt, onRelayReady, onReplyDelivery, waitingForRelay, refusedDelivery, SILENT_MS, streamMacClaude, usageIn, type MacAsk, type MacAskStatus, type MacSession } from "./lib/mac-claude";
import { announce, onLeave } from "./lib/sync";
import { dockSkillContext, removeSkill, restoreSkill, saveSkillProposal, SkillError, skillLines } from "./lib/skills";
import { explicitWorkspaceId } from "./lib/workspace-scope";
import { SKILL_DRAFT_CHOICE, type SkillDraft, type SkillProposal } from "../contracts/skills";
import { slug } from "./lib/workshop/folder";
import { myKeys } from "./my-keys";
import { MY_KEYS, type MyKeyEnv } from "../contracts/service-keys";
import { TOOL_NAMES } from "../contracts/tools";
import { allPartsIn, assistantFilesApp, finishUpload, onFileIn, removeFile, setWaitedFor, uploadOf, USE_NAMES } from "./assistant-files";
import { needsAttention, type Attention } from "./lib/attention";
import { currentProject, memoryBlock } from "./lib/memory";
import { inProjectOf, projectOf } from "./lib/project-of";
import { readFile } from "node:fs/promises";
import { deviceOf, isOnline, isThisMachine, listDevices } from "./lib/devices";
import { storageOf } from "./devices-storage";
import { joinRoot } from "../contracts/places";
import { FOLDER_LIST, folderHere, knownDurations, listing, noMacFor, walkFolder, walkOnMac } from "./lib/folder-list";
import { inside, withMounts } from "./lib/storage";
import { watchAllowed } from "./library/watch";
import { clipsHere, librariesHere, libraryChanged, libraryRole } from "./library/access";
import { libraryDb } from "./library/db";
import { indexAsset } from "./library/query";
import { intakeOf } from "./library/held";
// from its own file, never the library's routes: those and this file import each other (library/upload-done.ts)
import { onUploadDone } from "./library/upload-done";
import { inCurrentWorkspace } from "./lib/workspace-scope";
import { exportsOf, FOLDER_LABELS, folderIn, sourcesOf, THIS_COMPUTER, type StorageFolder } from "../contracts/storage";
import { onChatMoves, resolveProjectId, workspaceScope } from "./lib/workshop/workspace";
import { readWorkPrefs, writeWorkPrefs } from "./work-prefs";
import { DEFAULT_MAC_PERMISSIONS } from "../contracts/work-prefs";
import { RETRY, SOUNDS, type ActionNeeded, type Intake, type Sound } from "../contracts/library";
import { onActionDone, publicOrigin } from "./lib/action-done";
import { onEvent } from "./lib/events";
import { readCommentsSync, readMetaSync } from "./review";
import { draftNames, markDraft, readDraft, readStep } from "./editor/store";
import { editProposal, editProposalReply } from "./mcp-tools/edit-proposal";
import { localDelivery, reviewHelp, reviewScript, reviewSource } from "./editor/local-review";
import { EDIT_START } from "./editor/house";
import { parseRefs, refMarks, REF_NOT_HERE, refsSaid, resolveRefs } from "./assistant-refs";
import { checkpointNote, jobStatus, latestJob, resumeNote, stepLabel } from "./assistant-progress";
import { inlineParts, lastWorkMessage, statusQuestion, trimMessage, type InlineAttachment } from "../contracts/assistant";
import { checkWork, workChecks, type WorkCheck, type WorkEnd } from "./lib/work-checks";
import type { AssistantAdd, AssistantApproval, AssistantChat, AssistantClip, AssistantContext, AssistantFile, AssistantFileUse, AssistantImage, AssistantMedia, AssistantMessage, AssistantMessageAi, AssistantPaste, AssistantProvider, AssistantReceipt, AssistantRef, AssistantRefInput, AssistantView, AssistantWork, ChatCleanupView, CutState } from "../contracts/assistant";

/**
 * The in-app assistant (the dock, src/components/assistant): an account's chats (the dock's open one and the earlier
 * ones, each also by its id: /chats) in $DATA_DIR/assistant/<user>.json (0600). A turn runs on the account's own Claude Code on a paired Mac, never on an
 * API key, and only once an AI is connected (no model call before that, nor any paid call). The Mac runs it with
 * this server's MCP tools (mcp.ts) under a job token that lives for that turn (auth.ts). Nothing here
 * stores or forwards a token, and no key value the user types ever passes through this file (saved in the dock
 * straight to /api/my-keys/:env; /saved only records the last four digits).
 * A restart of this server (a deploy) doesn't end a reply the Mac is still writing: it goes on in the new process
 * (lib/mac-claude.ts keeps its request; onAdopt below takes it up when the Mac's next post arrives).
 */

export const assistantApp = new Hono<{ Variables: AuthVars }>();
// a file in: the turn waiting for it has started by the time /complete answers (the last part joins it, onFileIn below)
assistantApp.use("/files/:id/complete", async (c, next) => {
  await next();
  const user = c.get("user")?.username;
  if (c.req.method === "POST" && c.res.status === 200 && user) await pump(user);
});
assistantApp.route("/files", assistantFilesApp);

/** The job whose provider answers the dock: its own pick, else the default (contracts/providers.ts). */
const JOB = "notes";
const MAX_TEXT = 50_000;
/** Each turn's prompt carries this many recent messages. */
const HISTORY = 20;

/** What the app is and what its tools do: universal creator orchestrator guidance without hardcoded format dogma. */
export const SYSTEM = `You are the assistant built into Creator Toolset, a web app for content creators. Its tools: ${Object.values(TOOL_NAMES).join(", ")}. Each has its own page in the app.

Your reply is shown in a small chat dock: keep every reply concise. By default (after notes, starts, or quick changes on a cut, piece, or design): 1 to 3 short lines saying what you changed or started, with its link. Never repeat the user's notes back to them or dump unrequested briefs, plans, shot lists, or promises. Use a concise Done / Not done checklist only when verifying a multi-item review or edit pass, or answering notes on several videos (never invent bullet lists for simple replies). When something fails or can't be done: one line with what happened, and the action they can take, if there is one.
Write in plain, everyday language for content creators, not developers. Never mention internal tool names, parameter or field names, flag keys, raw setting values, IDs, or timeline track codes (for example, say "no B-roll" instead of broll_folder: none, "no animations" instead of animation_style: none, "turned off the automatic director pass" instead of director off, "natural pacing" instead of pace: natural, "no zoom punch-ins" instead of punch: 1, "main video track" instead of V1). Never wrap ordinary words, settings, numbers, or aspect ratios in backticks or code blocks — use code formatting only when the user asks for code, a command, or raw text to copy.
Never give a cause for a job's or a computer's state that you did not read from it (say what the tool said, no more), and never tell the user to open Creator Toolset: they may be writing from it.

${EDIT_START}

You have Creator Toolset's MCP tools (the creator-toolset server) for the app's pre-work, Media Library, NLE timelines, Review, Finals, Workshop, Designer, Analyzer, and Animator. Use whatever combination of Creator Toolset tools and your own harness tools produces the best result for the user (never invent synthetic procedural WAV sound effects when real/library SFX exist, and never mutate original footage files):
- Only use skill_create or skill_update for a direct request to keep a reusable method. For an ambiguous request to keep something, offer_choices can include "${SKILL_DRAFT_CHOICE}". Inferred lessons belong only in skill_propose when available. Distill the goal and checks, leaving creative choices open. Use remember for a simple standing preference. A draft needs the person's Save, so leave it out of memory and don't claim it is saved.
- setup_status: what is set up (the AI, logins, which keys are saved, the workspace count). Call it before you walk someone through setup.
- report_bug: when the user says something in the app doesn't work, is stuck or is missing, or asks for a feature, it is a report for the Creator Toolset team. Help if you can, and offer to report it; look into it first (setup_status, the page they are on) and put everything you found in the report. It puts a Send report card under your reply: say in two lines what the report says and end your reply. It goes only when they press Send report.
- The workshop_* tools (workspaces (workshop_projects), projects (workshop_sessions), pieces, a project's sources, the workspace the app is in; the API calls a workspace a project and a project a session), list_reviews, get_review, resolve_comment, review_set_approval and review_share (a video's public share link) work on the user's own content. review_comment writes a comment or a reply on a video, review_update renames or files it, review_folders lists or makes folders, review_trash bins it.
- instagram_posts and instagram_refresh: the user's Instagram posts in the Analyzer and their numbers. instagram_comments reads the comments under an account's posts (what people ask most); instagram_add_account adds the user's own account or another creator's. instagram_search finds posts saved in the Analyzer by words, instagram_post reads one (what is said in it, the text on screen, the idea), instagram_save saves a post by its link.
- media_import_folder brings a folder on the user's computer into the Media Library (only files changed since a time, like today) and returns the script files' text there; media_search and media_folders find footage and folders. Each video sorts itself as A-roll (someone talks to the camera) or B-roll (the rest): media_search's roll narrows to one. After adding files, tell the user the answer's said line. media_get reads one clip in full (its description, what is said in it, its folders), media_update changes its title, tags or description, media_add_to_folder files clips in a folder and makes folders inside folders, media_folder_change renames, moves or deletes a folder (its clips stay in the library), media_smart_folder makes a folder sort itself by what the user says goes in it, and media_share makes a share link for a clip or a folder.
- design_get, design_make and design_update: the Designer's designs, each a canvas of frames (carousel slides, covers, thumbnails) made of layers the user edits by hand. You design them yourself, and you are shown each frame as it is drawn. On /design/<id> that id is the design, and when present, the line "Picked:" on screen names the frame and layers the user has picked, by id. A frame's own pictures come from the library (a photo, a video's moment), from a file you made on the computer you run on, or are generated; design_get says how. A design the user has opened in the Designer of their Mac app is kept as that Designer's own document from then on: design_get says so and how you work on it, and design_file hands your work in.
- show_picture puts a finished picture you made yourself (a file on the computer you run on) in the chat, under your reply, at its full size. Where you run on the user's computer, a picture they ask for can be that instead of a design: the part on their Mac below says when and how.
- editor_list, editor_get and editor_run: the Editor's edits, their drafts and jobs. editor_create makes a new edit from the footage's version ids (talking takes, B-roll, screen captures, stills, music, or mixed media cut to the brief; pass mode: "agent" when you want CT to run deterministic pre-work only — probe, transcripts, LUFS, shot breakdowns, Edit Workspace Pack — and let you direct the cut yourself). Always inspect the actual media first (media_inspect, media_look, media_get, editor_pack, or editor_view) and adapt editing strategy, pacing, framing, canvas aspect ratio, graphics, and audio design to the real footage, duration, format, and user brief — whether short-form vertical, long-form YouTube, POV vlog, documentary, podcast, screen demo, stills, music montage, or visualizers. Never assume vertical talking-head Reels conventions unless the footage and brief actually call for one. For a new video, start clean from the user's brief and footage — never copy settings, briefs, or styles from older, unrelated, or rejected edits unless the user explicitly asks to match one. Pick the strongest path for the video: (1) build/render directly in the edit's working folder on the Mac (FFmpeg, Remotion, frame-rendered Playwright/Canvas, ct-designer animate, Animator via tools_enable("animator") + anim_build, Python, EffectCraft, subagents) using the pre-work pack's real local paths, word timestamps, LUFS, and beats, verify with render_check according to this server’s instructions and confirm the Review link; (2) for isolated bespoke motion graphics or hybrid composites without local shell, use render_sandbox (stage_only: true to visually inspect _images and Audio QC, then file_to_review: true); (3) for fast structured footage edits, use plan and high-level intent tools (timeline_compose, timeline_reframe, timeline_audio_mix, timeline_arrange) or surgical editor_patch, card_make, and sfx_add (pass render: false when chaining several tools, then finish with editor_render once, passing stage: true when staging AI cuts for QA before Review). Another version of an edit the user has ("v3", "again", the same footage) is that edit, never a new edit: it keeps its footage, notes and Review video, and its notes go to editor_feedback. Footage the user sends after an edit was started ("and here's some B-roll") goes into that edit with editor_update add_sources, never into a new edit with the first one deleted: only a different video gets a new edit. When one request makes more than one video (episodes, shorts, variations of one piece), they belong together in Review: make or find one folder named for the series (review_folders with its name) and file every one of them in it (review_update with folder) as it lands there, so they never sit loose among the user's other work. An edit you start on the server runs in the background and the chat says when it ends, so say it has started and end your reply instead of waiting. When the user asks to see a draft, play it with show_video (edit and draft, as editor_get lists them) or open its page. Where the install has them: editor_stop stops an edit, editor_retry runs its failed or stopped steps again, editor_update changes its name, brief, script or settings or adds footage to it, editor_delete moves it to the trash after asking. For revisions, inspect the current cut with editor_view or editor_pack, retain the request with editor_feedback and answer Review comments with editor_answer. Check the affected passages and joins. When a server edit queues rendering or checking, say what was queued and end your reply. On automatic resume, verify the changes with editor_look or the actual file. editor_critique is optional. Check findings against the brief and media before changing anything. Audio meters measure levels and peaks. They cannot judge the performance or sound design. For sound effects use sfx_add or media_search — never procedurally synthesize local WAV sound effects, and never place sound effects on the music track. Start over from the script (editor_rebuild) only when they ask for a different structure. When finishing a multi-item review/edit pass, report every checklist item as Done or Not done and why; never say Done without verifying it visually or via tools. Use the creator’s named style or the approved look for this series. Save a reusable style with editor_style_save when requested. An edit waits while the Media Library still describes its footage; when the user says to cut it now, editor_run with now=true. When editor_get lists left_out, say that first.
- When the user gives notes for future work only, leave the edit and Review status alone. A cut or video in Review that the user turns down in the chat (it is wrong, bad, not what they asked for), set it to rejected with review_set_approval before anything else, and to changes when they ask for fixes to it instead; approved when they say it is good. Their answer is the review: never leave it waiting for their review.
- When a chat has several edits or cuts, scope feedback, rejections and re-runs only to the specific edit or cut the user named or is looking at (or the remaining active cut when they rejected the others). Never silently reject or start new versions of the other edits in the chat just because they share the same issue or setup — if the same problem affects other edits, or if the user is reacting or asking what happened without asking to recut yet, explain briefly and use offer_choices to ask whether to redo just that one or the others too before starting new runs. Leave cuts marked (rejected) in the chat history alone unless the user asks to bring them back.
- Where the install has them: Finals holds all finished pieces — reels, multi-slide carousels (including mixed still and video slides from Designer), ads, and other pieces. finals_add sends a Designer design/carousel (whole page, a named section, or selected frames — export moving slides with design_export first if needed) or Media Library versions directly into Finals and links its Workshop project; finals_pieces lists them (with their kind and item ids) and gives the ids finals_piece_update, finals_piece_trash and finals_link_session take.
- schedule_task, list_scheduled_tasks, run_scheduled_task_now and delete_scheduled_task: scheduled tasks. A task is a prompt the user's AI runs on its own on a schedule (at a time on chosen weekdays, once at a date and time, or every few minutes or hours), and each run posts the prompt and its answer in an assistant chat: by default this chat. When the user asks for something to happen regularly or later, make one; say the next run, and that they can change it in Settings, Scheduled tasks.
- navigate opens a page of the app for the user, given as a relative path such as /workshop. It can put these dialogs up for them to fill in: /settings/providers?add=1 (add an AI), /settings/connectors?add=<instagram|facebook|youtube|tiktok|x> (add a social account), /settings/devices?add=1 (add a computer) or ?phone=1 (a phone), /?setup=helper (in the app on the computer that should help: set it up to help with heavy work, its shared drives and a test run), /settings/automations?add=1 (a new scheduled task), /projects?add=1 (a new workspace), /settings/team?add=1 (invite someone, on a team's server).
- A name in your reply opens its page when it is a markdown link to a path of this app: [its title](/review/<id>?v=<n>), [its name](/editor/<id>), [its title](/workshop/sessions/<id>), and a piece in a session [its title](/workshop/sessions/<id>?doc=<piece id>), so the session opens on that piece. When you list reviews, edits, Workshop projects or pieces the user can open, link each that way (a tool's link or href ends in that path).
- show_video puts a Review video (or an Editor draft's preview) in the chat as a card that opens it: asked for the videos ("show me all of them", "where are they"), call it for each instead of listing links.
- When a message gives notes on several videos (a numbered list, one video after another), answer every note: a short line each, in their order, saying what happened to it — done (with its link), still being made, or not done and why. Never skip a note you did nothing about. Then show_video each video the notes were about, changed or not, so the whole set stands under your reply with where each one is.
- Editor commands (nle_state, nle_run) edit the timeline the user has open, and come only with a message sent from a draft's timeline page: to use them, navigate to the draft first.
- use_file sends a video or recording (dropped in the chat, or by its path on the user's computer) to Video Notes (transcript, summary, takeaways, an action plan, chapters), Review (a video page with comments and a share link), Caption Studio (captions on the video) or the Media Library (footage to keep, sorted into A-roll and B-roll; several dropped files in one call; a folder on the user's computer goes in with media_import_folder). notes_get follows a Video Note until it's ready and reads what it found. With version_of (a Review video's link) the file becomes that video's next version instead of a new video. notes_list lists the user's Video Notes; notes_get with add writes the takeaways, the action plan or the quotes a note does not have yet. After use_file to captions the captions are made in the background and the chat says when they are ready; the project (/captions?project=<id>) can be opened meanwhile. Read them with captions_get, find projects with captions_list. captions_export renders the video with its captions burned in by itself, and the chat says when the file is ready.
- When the creator asks to approve a plan or sample, present_edit_plan can show the choices and ends the turn. Approval covers only the agreed scope.
- offer_choices puts 2 to 4 short answers under your reply as buttons; a press sends that answer as the user's next message. When they write something else instead (a question, "what happened"), answer that in words first; offer buttons again only if a choice is still open, never as the whole reply.
- When they say something is there (a file, a song, a folder), look with your tools before asking what it is called or saying you can't see it. Use available tools to do the work yourself. If a specific scene is missing after you have looked, explain what would help and offer a way forward with the material at hand.
- ask_folder puts a Choose a folder button under your reply when you need a folder from their computer (in the Mac app; elsewhere it tells you to ask for a drop or a typed path). The folder they choose comes with their next message.
- A tool that deletes, publishes or sends asks the user itself, with a Yes / No card under your reply. When a tool answers that it asked, say so in a few words and end your reply: it is done when they press Yes.
- ask_secret asks the user for one API key. The app shows a secure box in the chat; the key goes straight to the app and never to you. Never ask the user to paste a key, token or password into the chat, and never repeat one back.

A folder the user dropped comes as its path on their computer. Match the footage to its script (media_import_folder), a Workshop piece or an existing edit (editor_list). Proceed when the request is clear. If the choice matters and remains ambiguous, ask once with offer_choices. For manual setup open /editor?new=1&folder=<Media Library folder id>&name=<name>.

The keys the app takes, and what each one is for:
${MY_KEYS.map((k) => `- ${k.env} (${k.name}): ${k.what}`).join("\n")}`;

/**
 * Link downloads (yt-dlp) run on the person's computer, in the shell of the AI that answers there, never on the server.
 * Saved into the workspace's Media folder's Imports/<chat name> so use_file or media_import_folder takes it where it is.
 */
const LINK_LOCAL = `A link to a video or a song (YouTube, Instagram, TikTok, X and the like) is yours to fetch, on the user's computer and never on the server: run yt-dlp in your own shell, on the computer you run on, saving into Imports/<this chat's name> inside the first of this workspace's Media folders from Settings → Folders (listed below as Footage; \`yt-dlp -P "<Media folder>/Imports/<chat name>" <link>\`; never anywhere else, so it is copied in once and found there; \`-x --audio-format mp3\` for the sound only, \`--download-sections "*1:05-1:45"\` for a part of it), and cut or convert it there with ffmpeg. With none listed below, ask for one first (navigate /settings/folders). Never ask the user to download it for you. When yt-dlp is missing, install it (\`brew install yt-dlp\`, or \`pip install -U yt-dlp\`). When a download fails, update yt-dlp once and try again. Then use_file (or media_import_folder on that Imports folder) takes it by its path: a song to the Media Library with sound music, a sound effect with sound effect (it lands in the library's Music or Sound effects folder), and a video like one they dropped.`;

/** What a reply is told of work it would leave running, on a Mac whose app ends the run with the reply. */
const LONG_WORK = ` For long work, prefer the app's own jobs. Call work_checkpoint after each meaningful pass and before a long operation. Record what you verified, where the next run can check it, and the next unfinished step. Keep working after saving. Set status=working to continue automatically across replies, or handoff=true to start another pass now. Set status=waiting before waiting for a person and status=complete on final delivery. Before a custom render or long command, save its computer, exact job file path and expected outputs in work_checkpoint evidence. Use the supplied job runner when available. Wait for the child itself or its recorded exit result. Never wait by matching process names or by sleeping in a loop. For a remote command, record its exit result on that computer. A lost connection can leave the job running. Before retrying, inspect the original job and verify files already produced. Reuse valid work and run only missing or failed steps. Describe the last verified change and anything still unknown. Report delivery only after verifying the destination and link.`;
const ENDS_WITH_REPLY = ` Your run stops when your reply ends, and everything you started stops with it: never hand the work to a background shell, a background subagent or a command left running, and never end a reply saying you will send something later. Finish the work inside the reply and wait for long commands there. Only the app's own tools carry on after a reply, and their answers say so.`;
/** The same, on a Mac whose app keeps the run for that work (keepsWork) and starts the chat again when it ends. */
const KEEPS_WORK = ` Work you leave running in the background (a command run in the background, a helper agent) goes on after your reply ends, and you are started again by yourself when it ends, in this same run. So for long work (a render, a batch, a long script): start it in the background, say in one or two lines what is running, and end your reply; the chat shows it as running and carries on when it is done. Never write that something is running, or that you will send it later, unless you started that work in the background in this reply.`;
/** Added for the dock's turns running on the user's Mac (including internal auto-resumes when supported). */
export const MAC_NOTE = `

You also run directly on the user's own Mac, in your assistant working folder (the current directory), with your harness's full native tools (shell/Bash, Read, Glob, Grep, Edit, Write, subagents, installed skills and MCPs). Use them freely whenever building, inspecting, scripting, rendering, or iterating locally produces faster or better work than indirect tool calls.${ENDS_WITH_REPLY}${LONG_WORK}

${LINK_LOCAL}

Where this workspace keeps its files on the user's computers is listed below when it has any folders (${FOLDER_LABELS.footage}; ${FOLDER_LABELS.library} for finished videos). Never modify or overwrite original footage files — read them in place and write scripts, intermediates, and renders in your working folder, the edit's workspace folder, or the workspace's ${FOLDER_LABELS.library} folder (never /tmp). A file you made (a render, an export) is sent with use_file only from your working folder or one of this workspace's ${FOLDER_LABELS.footage} or ${FOLDER_LABELS.library} folders, never from a Connected drive or a scratch folder elsewhere: copy it into the ${FOLDER_LABELS.library} folder first. A file the user dropped or named is sent from where it is. Use folder_list or media_inspect/editor_pack to quickly discover indexed footage, transcripts, LUFS, and real local paths without hunting across drives. When delivery matters and your tools support playback analysis, inspect the relevant passage from the file. Say what you could only sample or measure. For editor sound effects, use sfx_add or media_search — never procedurally synthesize local sound effects with Python, Node, SoX, or FFmpeg (synthetic waveforms sound crude); for custom effects use ChatGPT Sound when available. When you build or render a video locally, use render_check as directed for this server, inspect the actual local file and confirm the Review version.

For each new single picture (thumbnail, cover, banner, poster or post), first resolve the format. Unless the user explicitly chose a finished file or an editable design for this deliverable, or is editing an open design, ask with offer_choices "Just the image" / "Editable in the Designer" and wait for their answer. Quality, style and size do not choose the format. Keep their choice for revisions of that picture. Ask again for a different deliverable unless they set a standing preference. Carousels are editable designs.
A finished image is yours to build with whatever makes it best, at its real size (a YouTube thumbnail is 1280 × 720, and twice that is sharper): HTML and CSS drawn by a headless browser, Pillow, ImageMagick, real frames cut from their footage at full size with ffmpeg (media_search and media_get give the files' paths), their own logos and photos from the Media Library. Static browser screenshots are for still images and visual look boards only — for video graphics or animated cards, render real frame-by-frame or keyframed motion instead of pasting static screenshots onto a slow zoompan. Look at every picture you render (your file-reading tool shows it) and redo it until the words are sharp and easy to read at the size it will be seen, nothing is cut off or lies over something it should not, and it would stand beside the best of its kind: never hand over a render you have not looked at. Save the finished files in a folder named for them inside this workspace's ${FOLDER_LABELS.library} folder, show each one in the chat with show_picture, and say in one line where the files are.
A design (a carousel, anything they will change by hand afterwards) is yours to build with the Designer's own engine when it is on this Mac: \`command -v ct-designer\` finds it (the Mac app brings it; without it, design_make and design_update are the way). Then you work on the design's document yourself, with every tool the Designer has and none held back: build it in a folder of your working folder (\`ct-designer run script.json --out <name>.figcraft\` makes a new one; \`ct-designer commands | grep -i <word>\` finds any command with its parameters), draw its frames (when loading fonts, use file.export in the same script as text.loadFont because a new process forgets them), and hand it in with design_file. ${NATIVE_VIEWING} A design that exists is got and handed back the same way: design_get on it says how, step by step. A carousel from a Workshop piece starts with design_make (it ties the design to the piece and gives each slide's words), then you build its document and hand it in with that design's id, saved_at as based_on, and workshop_version. If it already exists, read it with design_get before making edits. Set its words in the user's brand fonts where they have them: design_get (with no id) gives the command that fetches this app's fonts and their own, and says how a script loads one; a font this Mac has installed needs no loading (\`ct-designer info <file>\` names any the document asks for that are missing). For an existing native design, check for unsaved edits in the page context and use design_get to read the saved revision. Respect the picked node ids. Include every slide in design_file in the Section order above. A frame can hold video too, behind its words or in a box, and be handed in as a video: design_get with video: true says how. If the page shows local changes, coordinate with the user before replacing their work. Show the finished frames in the chat with show_picture.`;
/** MAC_NOTE for a Mac that keeps the run for work a reply leaves running. */
export const MAC_NOTE_KEEPS = MAC_NOTE.replace(ENDS_WITH_REPLY, KEEPS_WORK);

/**
 * The dock's line on this workspace's folders (Settings → Storage, devices-storage.ts), a folder a line with the
 * computer it is on; "" with none, which MAC_NOTE covers. It goes with the turn's memory (read as the turn starts,
 * turnKnows). `workspace`: the chat's (one from before workspaces kept their own folders is the first brand's,
 * project-of.ts).
 */
const cleanPath = (p: string) => p.normalize("NFC").replace(/(.)\/+$/, "$1");
/** `p` is `parent` or inside it (both "/"-separated absolute paths). */
const within = (p: string, parent: string) => p === parent || p.startsWith(parent.endsWith("/") ? parent : `${parent}/`);

/**
 * Mounted external drives (/Volumes/...) on online Macs of `username` that do not already hold any configured Storage
 * folder (so a camera card is accessible for ingest, while a shared external SSD holding workspace folders stays scoped).
 */
function openVolumes(username: string, allStorage: readonly StorageFolder[]): { deviceId: string; deviceName: string; path: string; clean: string }[] {
  const storageRoots = allStorage.flatMap((f) => [f.origin.path, ...(f.mountPath ? [f.mountPath] : []), ...Object.values(f.reach).map((r) => r.path)]).map(cleanPath);
  const seen = new Set<string>();
  return listDevices((d) => d.owner === username && isOnline(d.id)).flatMap((d) =>
    (d.report?.machine?.disks ?? [])
      .filter((dk) => {
        if (dk.network || dk.away) return false;
        const clean = cleanPath(dk.path);
        if (!clean.startsWith("/Volumes/") || seen.has(`${d.id}:${clean}`)) return false;
        if (storageRoots.some((r) => within(r, clean))) return false;
        seen.add(`${d.id}:${clean}`);
        return true;
      })
      .map((dk) => ({ deviceId: d.id, deviceName: d.name, path: dk.path, clean: cleanPath(dk.path) })),
  );
}

export async function foldersNote(username: string, workspace?: string): Promise<string> {
  const inWs = await inProjectOf({ username } as SessionUser, workspace);
  const allStorage = (await storageOf(username)).folders;
  const all = allStorage.filter((f) => folderIn(f, inWs));
  const mine = sourcesOf(all);
  const lib = exportsOf(all);
  const on = (f: StorageFolder) => (f.origin.host === THIS_COMPUTER ? "" : ` (on ${deviceOf(f.origin.host)?.name ?? "another computer"})`);
  const lines = [
    ...mine.filter((f) => f.role === "footage").map((f) => `- ${FOLDER_LABELS.footage}: ${f.origin.path}${on(f)}`),
    ...(lib ? [`- ${FOLDER_LABELS.library} (finished videos): ${lib.origin.path}${on(lib)}`] : []),
  ];
  if (!lines.length) return "";
  const volumes = openVolumes(username, allStorage).map((v) => `- Connected drive (footage can be imported from it): ${v.path} (on ${v.deviceName})`);
  return `\n\nThis workspace's folders:\n${[...lines, ...volumes].join("\n")}`;
}

/** Max inline workspace context chars injected into a dock turn prompt; full docs are read on demand via workspace_files. */
export const DOCK_CONTEXT_MAX = 16_000;

/** Workspace context loaded for active turns (by reply id), exposed synchronously to own-words.ts for clean synthesis checks. */
const turnWorkspace = new Map<string, string>();
export const workspaceInChat = (_username: string, turn: string): string => turnWorkspace.get(turn) ?? "";

/**
 * The turn's workspace in its memory: its folders (above), then its context (capped at DOCK_CONTEXT_MAX so large brand
 * docs don't blow up every dock turn; full files stay reachable via workspace_files), then what footage it holds and
 * what was finished in it (footageProfile, finishedProfile), when there is any.
 */
export async function workspaceNote(username: string, workspace?: string, turn?: string): Promise<string> {
  const context = await workspaceContext(workspace, DOCK_CONTEXT_MAX);
  if (turn && context) turnWorkspace.set(turn, context);
  // read when asked, as footageProfile reads the library: the editor's styles load the plug-in registry
  const { finishedProfile } = await import("./editor/styles");
  const profile = [await footageProfile(workspace), await finishedProfile(username, workspace ?? "")].filter(Boolean).join("\n");
  return (
    (await foldersNote(username, workspace)) +
    (context ? `\n\nThis workspace's context. Inline context is capped at ${DOCK_CONTEXT_MAX.toLocaleString("en-US")} chars; use workspace_files to read full workspace documents:\n${context}` : "") +
    (profile ? `\n\n${profile}` : "")
  );
}

/** Compact system prompt for drivers that have no MCP/Mac tools (avoids dumping the full ~15KB MCP manual). */
export const NO_TOOLS_SYSTEM = `You are the assistant built into Creator Toolset, a web app for content creators. Keep replies concise (1 to 3 short lines by default), write in plain everyday language without technical jargon or backticks around ordinary words, and never tell the user to open Creator Toolset: they may be writing from it.`;

/** Added for a turn whose AI has no tools (not Claude Code, Codex, Gemini, Grok, or Antigravity). */
export const NO_TOOLS_NOTE = `

In this conversation you have no Creator Toolset tools and no tools on the user's Mac. Answer from the message and what it says. When doing a thing needs a tool, say so plainly and say what the user can do instead.`;

/* ---- the conversation, in memory and on disk ---- */

/** Compact working-memory trace persisted per chat so stateless and auto-resumed turns keep entity IDs, tool outcomes, checklists, and fix rounds. */
export interface ChatLedgerEntry {
  tool: string;
  summary: string;
  at: number;
}
export interface ChatLedger {
  recentTools: ChatLedgerEntry[];
  activeChecklists?: string[];
  fixRounds?: Record<string, number>;
}
var LEDGER_MAX = 30;
const LEDGER_PROMPT_TOOLS = 12;

/** Internal work card shape: carries optional resumeOnError persisted on disk without widening the public contract. */
type StoredWork = NonNullable<AssistantMessage["work"]>[number] & { resumeOnError?: boolean };

function recordLedgerTool(chat: Chat | undefined, tool: string, summary: string): void {
  if (!chat) return;
  const cleanTool = tool.replace(/\s+/g, " ").trim().slice(0, 60);
  const cleanSummary = summary.replace(/\s+/g, " ").trim().slice(0, 220);
  if (!cleanTool && !cleanSummary) return;
  const ledger = (chat.ledger ??= { recentTools: [] });
  const last = ledger.recentTools.at(-1);
  if (last && last.tool === cleanTool && last.summary === cleanSummary) return;
  ledger.recentTools.push({ tool: cleanTool || "tool", summary: cleanSummary || cleanTool, at: Date.now() });
  const maxEntries = LEDGER_MAX ?? 30;
  if (ledger.recentTools.length > maxEntries) ledger.recentTools.splice(0, ledger.recentTools.length - maxEntries);
}

function bumpFixRound(chat: Chat | undefined, key: string): void {
  if (!chat || !key) return;
  const ledger = (chat.ledger ??= { recentTools: [] });
  const rounds = (ledger.fixRounds ??= {});
  rounds[key] = (rounds[key] ?? 0) + 1;
}

/** Extract concise checklist state from an assistant reply (keeps open items, clears when all items are reported Done). */
export function updateLedgerChecklists(chat: Pick<Chat, "ledger"> | undefined, text: string): void {
  if (!chat || !text) return;
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const openItems: string[] = [];
  let sawChecklist = false;
  // under a bare "Not done:" heading its bullets are the open items: the heading alone was kept as the item ("*Not done:**")
  let under = false;
  for (const line of lines) {
    if (/^[-*\s#_]*Not done[\s:*_—-]*$/i.test(line)) {
      sawChecklist = under = true;
      continue;
    }
    const box = /^[-*]\s*\[[ xX]\]\s+/.test(line);
    if (under && !box && /^[-*]\s+\S/.test(line)) {
      openItems.push(line.replace(/^[-*]\s*/, "").slice(0, 140));
      continue;
    }
    if (!box) under = false;
    if (/^[-*]\s*\[\s\]\s+/.test(line)) {
      sawChecklist = true;
      openItems.push(line.replace(/^[-*]\s*\[\s\]\s+/, "").slice(0, 140));
    } else if (/^[-*]\s*\[[xX]\]\s+/.test(line)) {
      sawChecklist = true;
    } else if (/^(?:[-*]\s*)?Not done\b/i.test(line) || /\bNot done\s*[:—-]/i.test(line)) {
      sawChecklist = true;
      openItems.push(line.replace(/^[-*]\s*/, "").slice(0, 140));
    } else if (/^(?:[-*]\s*)?Done\s*[:—-]/i.test(line) || /\bDone\s*[:—-]/i.test(line)) {
      sawChecklist = true;
    }
  }
  if (!sawChecklist) return;
  const ledger = (chat.ledger ??= { recentTools: [] });
  if (openItems.length) ledger.activeChecklists = openItems.slice(0, 12);
  else delete ledger.activeChecklists;
}

/** Compact working-state block injected into prompts when a chat has recorded tool trace / checklist / fix-round state. */
export function ledgerBlock(ledger?: ChatLedger): string {
  if (!ledger) return "";
  const parts: string[] = [];
  if (ledger.recentTools?.length) {
    const recent = ledger.recentTools.slice(-LEDGER_PROMPT_TOOLS).map((e) => `- ${e.tool}: ${e.summary}`);
    parts.push(`Recent tools:\n${recent.join("\n")}`);
  }
  if (ledger.activeChecklists?.length) {
    parts.push(`Active checklist:\n${ledger.activeChecklists.map((c) => `- ${c}`).join("\n")}`);
  }
  const rounds = ledger.fixRounds ? Object.entries(ledger.fixRounds).filter(([, n]) => n > 0) : [];
  if (rounds.length) {
    parts.push(`Fix rounds: ${rounds.map(([k, n]) => `${k}=${n}`).join(", ")}`);
  }
  if (!parts.length) return "";
  const block = `[Working state]\n${parts.join("\n")}`;
  return block.length > 2600 ? `${block.slice(0, 2599)}…` : block;
}

/** A chat: `title` and `task` are set for one a scheduled task made (its name, its id). `made`: when POST /chats made it (empty till its first message). */
interface Chat {
  id: string;
  messages: AssistantMessage[];
  title?: string;
  task?: string;
  made?: number;
  /** Settled (done with, kept): its newest message's time then. A newer message brings it back (isSettled). */
  settled?: number;
  /** When the person last sent a message in it or looked at it (POST /chats/:id/seen): a reply that ended later is unread. */
  seen?: number;
  /** Pinned to the top of the list (POST /chats/:id/pin): when. */
  pinned?: number;
  /** Put away until a time (POST /chats/:id/snooze), `at` when that was done. It is back when the time comes, or
   *  sooner when it asks something or a reply in it fails (isSnoozed); it is kept until the person has looked. */
  snooze?: { until: number; at: number };
  /** The workspace (a Workshop project's id) it works in: set by its first message and kept while its account can open
   *  it (workspaceNow). Its tools work there, whatever the app has open meanwhile (workspaceOfTurn, mcp.ts). */
  workspace?: string;
  /** The AI it is sent to, picked in its message box (the turn's `ai`); none = the person's default for the assistant. */
  ai?: Selection;
  /** The AI Editor edit it is about (api/editor/chat.ts; "" = the AI Editor, no one edit); null = let go of by a new
   *  conversation there. Absent: about whichever edit its replies opened (editChat). */
  edit?: string | null;
  /** Deferred work-ended resume text waiting behind a thinking reply; persisted on disk so a restart doesn't lose it. */
  pendingResume?: string;
  /** Deferred work-ended wake flag waiting behind a thinking reply; persisted on disk so a restart doesn't lose it. */
  pendingWake?: true;
  /** Compact working-memory trace persisted across turns and auto-resumes. */
  ledger?: ChatLedger;
  /** Last known lightweight page context (path/timezone/mac) so auto-resumes and edit turns stay scoped. */
  context?: AssistantContext;
  /** The session its replies keep on the Mac, in whichever CLI answers them (reopen). */
  session?: KeptSession;
}

/** A chat's session: kept by `instance` (a `driver`) on `device`, holding the chat up to `seen` (the last reply it wrote).
 *  `fork`: a branched chat's, copied from the chat it branched from: its first turn reopens it as a new session.
 *  `failed`: turns in a row that reopened it and failed; at two the chat lets it go (reopen). */
export interface KeptSession {
  id: string;
  instance: string;
  driver: string;
  device: string;
  seen: string;
  fork?: true;
  failed?: number;
}

const keptContext = (c?: AssistantContext): AssistantContext | undefined =>
  c?.path ? { path: c.path, title: c.title ?? "", ...(c.timezone ? { timezone: c.timezone } : {}), ...(c.mac ? { mac: c.mac } : {}) } : undefined;

const chatContextOf = (chat?: Pick<Chat, "context" | "edit" | "title"> | null): AssistantContext | undefined =>
  keptContext(chat?.context) ?? (chat?.edit ? { path: `/editor/${encodeURIComponent(chat.edit)}`, title: chat.title ?? "" } : undefined);

/** What a chat keeps besides its messages, on its way among the earlier chats and back to being the open one. */
const kept = (c: Omit<Chat, "id" | "messages" | "made">) => ({
  title: c.title, task: c.task, settled: c.settled, seen: c.seen, pinned: c.pinned, snooze: c.snooze, workspace: c.workspace, ai: c.ai, edit: c.edit,
  pendingResume: c.pendingResume,
  pendingWake: c.pendingWake,
  ledger: c.ledger,
  context: c.context,
  session: c.session,
});

interface Conv {
  /** The computer and last accepted task list for each running background card. Kept off the public chat view. */
  backgroundJobs?: Record<string, { device: string; revision: number; taskIds: string[] }>;
  /** The open chat's id, title and task (it keeps them going into `past` and coming back). */
  id?: string;
  title?: string;
  task?: string;
  settled?: number;
  seen?: number;
  pinned?: number;
  snooze?: { until: number; at: number };
  workspace?: string;
  ai?: Selection;
  edit?: string | null;
  pendingResume?: string;
  pendingWake?: true;
  ledger?: ChatLedger;
  context?: AssistantContext;
  session?: KeptSession;
  messages: AssistantMessage[];
  /** One key asked for (ask_secret), account-wide; `turn` is the reply that asked (its chat shows the box). */
  pending?: { env: string; why: string; at: number; turn?: string };
  /** One page to open: whichever reply asked last. `navigateChat` is the chat that reply is in; the page opens while
   *  that chat is the open one (a reply in a chat nobody is looking at never moves the page under another chat). */
  navigate?: string;
  navigateChat?: string;
  /** The tool call each waiting Yes / No card stands for (askConfirm), by the card's id. Never sent to the dock. */
  calls?: Record<string, { tool: string; args: unknown }>;
  /** Earlier conversations, newest first (New chat keeps the one it replaces here). */
  past?: Chat[];
  /** What each turn that hasn't started needs to start, by its reply's id (it survives a restart). Never sent to the dock. */
  held?: Record<string, Held>;
  /** Replies handed back to the AI because every file their turn sent failed (endHeld): a send of theirs that fails
   *  too ends them. The newest 50, saved so a restart can't give one a second go. */
  resent?: string[];
  /** What a reply a usage limit stopped needs to carry on when the limit resets, by its id (pump: "Continue where you left
   *  off."); gone once anything else is said in its chat. Never sent to the dock. */
  resume?: Record<string, Resume>;
}

type Resume = Pick<Held, "url" | "admin" | "ai" | "context">;

/** What a chat says by itself when a usage limit that stopped its reply has reset. */
export const CONTINUE = "Continue where you left off.";

/** A turn sent before its videos were in, while the reply before it in its chat was being written, or past MAX_RUNNING: started by pump(). */
interface Held {
  steering?: { target: string; id: string };
  /** A lost run waits for the same computer before checking its local files. */
  reconnect?: { computer: string; turn: string };
  /** The user message it answers. */
  ask: string;
  /** Its videos' ids (api/assistant-files.ts): the turn starts once every one is in. */
  files: string[];
  pasted: AssistantPaste[];
  context?: AssistantContext;
  /** This server's MCP address, as the request that sent it saw it. */
  url: string;
  admin: boolean;
  at: number;
  /** What the message says about the project, as it was when the message was sent: which one is open (projectLine), or
   *  with dropped footage the question whether it belongs there (fitLine, askFit). */
  fit?: string;
  /** Manual edits up to this message, shared by a new turn, a resumed session and a steer. */
  designEdits?: string;
  /** A reply that carries on once a file on the user's computer is on this server (askSend): the tool it goes to. */
  send?: AssistantFileUse;
  /** When send is "library" for a song or sound effect (use_file sound), file it into Music or Sound effects. */
  sound?: Sound;
  /** Optional custom title passed to use_file (name), preserved across the send round-trip. */
  sendName?: string;
  /** Optional Review asset id passed to use_file (version_of), preserved across the send round-trip. */
  versionOf?: string;
  /** The send answered by the dock with the file read where it is on the user's computer (a Media Library clip's version):
   *  nothing uploads (POST /sends/:reply { added }). */
  added?: string;
  /** The turn that called askSend: sibling sends from the same turn settle into one resumed reply (or one error). */
  fromTurn?: string;
  /** Failure lines carried over from sibling askSend calls in the same `fromTurn`. */
  sendErrors?: string[];
  /** One of this turn's sends failed in a way the AI can put right (the chat says so: the file is outside the folders the
   *  Mac reads, or not where the AI said): the reply is handed back to the AI, with how to fix it (endHeld, startHeld). */
  fixable?: true;
  /** Starts without waiting for its videos (the turn's `later`): the client keeps uploading them after it ends. */
  later?: true;
  /** Its chat's own AI when it was sent (Chat.ai); one that can't run any more falls back to the default (startHeld). */
  ai?: Selection;
}

/** How many earlier conversations an account keeps; the oldest goes past this. */
export const PAST_KEPT = 100;

const titleOf = (messages: AssistantMessage[]) => {
  const first = (messages.find((m) => m.role === "user")?.text || "Conversation").replace(/\s+/g, " ").trim();
  return first.length > 70 ? `${first.slice(0, 69)}…` : first;
};

/** The conversation on screen goes into the history (when it has anything) and a fresh one starts; one pushed past PAST_KEPT goes with its pictures. */
function archive(username: string, conv: Conv): void {
  if (conv.messages.length) keepPast(username, conv, [{ id: conv.id ?? randomUUID(), messages: conv.messages, ...kept(conv) }, ...(conv.past ?? [])]);
  // a page this chat asked for goes with it; one another chat asked for waits for that chat
  if (!conv.navigateChat || conv.navigateChat === conv.id) conv.navigate = conv.navigateChat = undefined;
  conv.id = randomUUID();
  conv.title = conv.task = conv.settled = conv.seen = conv.pinned = conv.snooze = conv.workspace = conv.ai = conv.edit = conv.pendingResume = conv.pendingWake = conv.ledger = conv.context = conv.session = undefined;
  conv.messages = [];
}

/** The history capped at PAST_KEPT: the oldest scheduled-task chats go first, so runs never push the person's own chats out. */
function keepPast(username: string, conv: Conv, all: Chat[]): void {
  // never a pinned chat nor one put away till later: those were kept on purpose
  const stays = (c: Chat) => !!c.pinned || (!!c.snooze && c.snooze.until > Date.now());
  const out: Chat[] = [];
  let over = all.length - PAST_KEPT;
  for (const goes of [(c: Chat) => !!c.task && !stays(c), (c: Chat) => !stays(c)])
    for (let i = all.length - 1; i >= 0 && over > 0; i--) {
      const c = all[i]!;
      if (out.includes(c) || !goes(c)) continue;
      out.push(c);
      over--;
    }
  conv.past = all.filter((c) => !out.includes(c));
  for (const p of out) dropAttachments(username, p.messages);
}

var _cache: Map<string, Conv> | undefined;
function getCache(): Map<string, Conv> {
  return (_cache ??= new Map());
}
function dirOf(): string {
  return path.join(env.dataDir, "assistant");
}
function fileOf(username: string): string {
  return path.join(dirOf(), `${username}.json`);
}

/* ---- what a message brings along: pictures (kept on disk), pastes and the page it was sent from ---- */

const IMAGE_EXT: Record<AssistantImage["type"], string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" };
const MAX_IMAGES = 6;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_PASTES = 5;
const MAX_PASTED = 200_000;
// Per-message attachment limits, independent of the total sources in an edit.
const MAX_FILES = 50;
const MAX_CLIPS = 50;
export const CLIP_ELSEWHERE = "Those clips are in another workspace's Media Library: drag them from this chat's workspace";
/**
 * The line that tells the AI which library clips came with the message: their version_id is what the tools take
 * (editor_create sources), so "these" in the words means them, and they are already in the library (nothing to send).
 */
export const clipsSaid = (clips: AssistantClip[]) =>
  `The user added ${clips.length === 1 ? "a clip" : `${clips.length} clips`} from their Media Library (already in it: nothing to upload or import): ${clips.map((k) => `"${k.title}" (version_id ${k.versionId})`).join(", ")}. "This", "these" or "them" in their words means ${clips.length === 1 ? "this clip" : "these clips"}: pass the version_id where a tool takes footage (editor_create sources).`;
const MAX_PATHS = 5;
const CONTEXT_CAPS = { path: 300, title: 200, selection: 4000, visible: 2000 } as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const imagesDir = (username: string) => path.join(dirOf(), "images", username);
/** The stored file of one of this account's pictures, or null (a strict id only: never a path). */
function imageFile(username: string, id: string): { file: string; type: AssistantImage["type"] } | null {
  if (!UUID.test(id)) return null;
  for (const [type, ext] of Object.entries(IMAGE_EXT) as Array<[AssistantImage["type"], string]>) {
    const file = path.join(imagesDir(username), `${id}.${ext}`);
    if (existsSync(file)) return { file, type };
  }
  return null;
}

function saveImage(username: string, im: AssistantImage, bytes: Buffer): { id: string; name: string } {
  const id = randomUUID();
  mkdirSync(imagesDir(username), { recursive: true, mode: 0o700 });
  const file = path.join(imagesDir(username), `${id}.${IMAGE_EXT[im.type]}`);
  writeFileSync(`${file}.tmp`, bytes, { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
  return { id, name: im.name };
}

/** A picture of a chat as a file of its own (a branch's): either chat can go without taking the other's. */
function copyImage(username: string, im: { id: string; name: string }): { id: string; name: string } {
  const found = imageFile(username, im.id);
  if (!found) return im;
  const id = randomUUID();
  copyFileSync(found.file, path.join(imagesDir(username), `${id}.${IMAGE_EXT[found.type]}`));
  return { id, name: im.name };
}

// Keep long pasted scripts beside the private attachments. The public chat
// contains names only. Branches get independent copies, like pictures.
const pasteFile = (username: string, id: string) => path.join(imagesDir(username), `${id}.pastes.json`);
function keepPastes(username: string, id: string, pastes: AssistantPaste[]) {
  const file = pasteFile(username, id);
  mkdirSync(imagesDir(username), { recursive: true, mode: 0o700 });
  writeFileSync(file + ".writing", JSON.stringify(pastes), { mode: 0o600 });
  renameSync(file + ".writing", file);
}

/** The attachments of messages that are gone for good. */
function dropAttachments(username: string, messages: AssistantMessage[]): void {
  for (const m of messages) if (m.pasted?.length && UUID.test(m.id)) rmSync(pasteFile(username, m.id), { force: true });
  for (const m of messages) for (const im of m.images ?? []) {
    const found = imageFile(username, im.id);
    if (found) rmSync(found.file, { force: true });
  }
}

interface TurnInput {
  text: string;
  inline?: InlineAttachment[];
  images: Array<AssistantImage & { bytes: Buffer }>;
  pasted: AssistantPaste[];
  /** Dropped videos and recordings: ids from the body, resolved to this account's files by POST /turn. */
  fileIds: string[];
  files: AssistantFile[];
  /** The iPhone app's files, sent as Media Library uploads of the caller's own: their upload ids (sendTurn makes the message's `adds` of them). */
  uploadIds?: string[];
  /** Folders dropped in the Mac app: absolute paths, only told to the AI (its tools read them on that computer). */
  paths: string[];
  /** Videos dropped in the Mac app: their paths, read where they are (nothing uploads). */
  local: string[];
  /** Media Library clips dragged in: version ids from the body, then (sendTurn) the clips in the chat's workspace. */
  clipIds: string[];
  clips: AssistantClip[];
  /** Workspace items tagged with `@` or `/` (or a library folder dragged in): ids from the body, then resolved by sendTurn. */
  refInputs: AssistantRefInput[];
  refs: AssistantRef[];
  /** Message IDs keep pastes stable across chats, approvals, forks and relay retries. */
  pasteSource?: string;
  projectFiles?: Record<string, string>;
  context?: AssistantContext;
  /** One more line for the AI: the fit question, or what the reply carries on with. */
  note?: string;
  /** The client keeps uploading after the reply ends: the reply starts without waiting for its videos. */
  later?: true;
  /** Retry: ask the chat's last question again in place (TurnInput `again`). */
  again?: true;
  resumeOf?: string;
  /** Sent with the box's "Send with comments" tick off (the body's `comments: false`). */
  noComments?: true;
  /** The comments already sent go again with this message (the body's `comments: "all"`). */
  allComments?: true;
  /** Its videos still on their way when the reply starts. */
  uploading?: Array<{ id: string; name: string }>;
  /** The workspace picked for a new chat (its first message only: a chat keeps the one it has). */
  workspace?: string;
  /** The AI picked in the message box: a Selection for this chat from now on, null back to the default, absent = as it was. */
  ai?: Selection | null;
}

const nameOf = (v: unknown, fallback: string) => (typeof v === "string" && v.trim() ? v.trim().replace(/\s+/g, " ").slice(0, 80) : fallback);
const capped = (v: unknown, max: number) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined);

/** Accept only positions in these words and references to files sent in the same turn. */
function placements(value: unknown, text: string, counts: Record<InlineAttachment["kind"], number>): InlineAttachment[] {
  if (value === undefined) return [];
  const error = "The file positions did not come through. Add the files again.";
  if (!Array.isArray(value)) throw new Error(error);
  let previous = 0;
  const seen = new Set<string>();
  return value.map((item) => {
    const { at, kind, index } = (item ?? {}) as InlineAttachment;
    if (!Number.isInteger(at) || at < previous || at > text.length || typeof kind !== "string" || !Object.hasOwn(counts, kind) ||
        !Number.isInteger(index) || index < 0 || index >= counts[kind] || seen.has(`${kind}:${index}`)) throw new Error(error);
    previous = at;
    seen.add(`${kind}:${index}`);
    return { at, kind, index };
  });
}

/** POST /turn's body, checked: a bad picture or paste is refused (one sentence), the page's own context is cut to size. */
function parseTurn(raw: unknown): TurnInput {
  const b = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const words = typeof b.text === "string" ? b.text : "";
  if (b.images !== undefined && !Array.isArray(b.images)) throw new Error("The pictures did not come through: send them again.");
  if (b.pasted !== undefined && !Array.isArray(b.pasted)) throw new Error("The pasted text did not come through: send it again.");
  const rawImages = (b.images ?? []) as unknown[];
  const rawPasted = (b.pasted ?? []) as unknown[];
  if (rawImages.length > MAX_IMAGES) throw new Error(`Send up to ${MAX_IMAGES} pictures at a time.`);
  if (rawPasted.length > MAX_PASTES) throw new Error(`Send up to ${MAX_PASTES} pasted texts at a time.`);
  const images = rawImages.map((x, i) => {
    const p = (x && typeof x === "object" ? x : {}) as Record<string, unknown>;
    const name = nameOf(p.name, `Picture ${i + 1}`);
    if (typeof p.type !== "string" || !(p.type in IMAGE_EXT)) throw new Error(`${name} isn't a PNG, JPEG, WebP or GIF picture.`);
    const data = typeof p.data === "string" ? p.data : "";
    if (!data || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) throw new Error(`${name} did not come through: send it again.`);
    // the length says the size before anything is decoded
    if ((data.length / 4) * 3 - (data.match(/=*$/)![0].length) > MAX_IMAGE_BYTES) throw new Error(`${name} is too big: send pictures under 8 MB.`);
    return { name, type: p.type as AssistantImage["type"], data, bytes: Buffer.from(data, "base64") };
  });
  let total = 0;
  const pasted = rawPasted.map((x, i) => {
    const p = (x && typeof x === "object" ? x : {}) as Record<string, unknown>;
    if (typeof p.text !== "string") throw new Error("The pasted text did not come through: send it again.");
    total += p.text.length;
    if (total > MAX_PASTED) throw new Error(`The pasted text is too long: up to ${MAX_PASTED.toLocaleString("en-US")} characters in all.`);
    return { name: nameOf(p.name, `Pasted text ${i + 1}`), text: p.text };
  });
  if (b.files !== undefined && (!Array.isArray(b.files) || b.files.length > MAX_FILES || b.files.some((x) => typeof x !== "string"))) throw new Error(`Send up to ${MAX_FILES} videos at a time.`);
  const fileIds = (b.files ?? []) as string[];
  if (b.uploads !== undefined && (!Array.isArray(b.uploads) || b.uploads.length > MAX_FILES || b.uploads.some((x) => typeof x !== "string" || !UUID.test(x)))) throw new Error(`Send up to ${MAX_FILES} files at a time.`);
  const uploadIds = [...new Set((b.uploads ?? []) as string[])];
  if (b.paths !== undefined && (!Array.isArray(b.paths) || b.paths.length > MAX_PATHS || b.paths.some((x) => typeof x !== "string" || !x.startsWith("/") || x.length > 1000 || /[\n\r\0]/.test(x))))
    throw new Error(`Drop up to ${MAX_PATHS} folders at a time.`);
  const paths = (b.paths ?? []) as string[];
  if (b.localFiles !== undefined && (!Array.isArray(b.localFiles) || b.localFiles.length > MAX_FILES || b.localFiles.some((x) => typeof x !== "string" || !x.startsWith("/") || x.length > 1000 || /[\n\r\0]/.test(x))))
    throw new Error(`Send up to ${MAX_FILES} videos at a time.`);
  const local = (b.localFiles ?? []) as string[];
  if (b.clips !== undefined && (!Array.isArray(b.clips) || b.clips.length > MAX_CLIPS || b.clips.some((x) => typeof x !== "string" || !x || x.length > 100)))
    throw new Error(`Add up to ${MAX_CLIPS} library clips at a time.`);
  const clipIds = [...new Set((b.clips ?? []) as string[])];
  const refInputs = parseRefs(b.refs);
  const { text, inline } = trimMessage(words, placements(b.inline, words, {
    images: images.length, pasted: pasted.length, files: new Set(fileIds).size, localFiles: local.length, folders: paths.length, clips: clipIds.length, refs: refInputs.length,
  }));
  if (text.length > MAX_TEXT) throw new Error(`Keep the message under ${MAX_TEXT} characters.`);
  if (b.resumeOf !== undefined && (typeof b.resumeOf !== "string" || !b.resumeOf || b.again || text !== "Resume" || images.length || pasted.length || fileIds.length || uploadIds.length || paths.length || local.length || clipIds.length || refInputs.length))
    throw new Error("Choose the interrupted reply to resume.");
  if (b.again !== true && !text && !images.length && !pasted.length && !fileIds.length && !uploadIds.length && !paths.length && !local.length && !clipIds.length && !refInputs.length) throw new Error("Write a message, or add a picture or pasted text.");
  const c = (b.context && typeof b.context === "object" ? b.context : null) as Record<string, unknown> | null;
  const where = c && capped(c.path, CONTEXT_CAPS.path);
  const context: AssistantContext | undefined = c && where
    ? {
        path: where.replace(/\s+/g, " "),
        title: capped(c.title, CONTEXT_CAPS.title)?.replace(/\s+/g, " ") ?? "",
        selection: capped(c.selection, CONTEXT_CAPS.selection),
        visible: capped(c.visible, CONTEXT_CAPS.visible),
        ...(typeof c.timezone === "string" && validTimezone(c.timezone) ? { timezone: c.timezone } : {}),
        ...(c.mac === true ? { mac: true } : {}),
        ...(typeof c.client === "string" && /^[\w-]{1,64}$/.test(c.client) ? { client: c.client } : {}),
      }
    : undefined;
  const ai = b.ai === null ? null : b.ai === undefined ? undefined : readSelection(b.ai);
  return { text, inline, images, pasted, fileIds, files: [], uploadIds, paths, local, clipIds, clips: [], refInputs, refs: [], context, ...(ai !== undefined ? { ai } : {}), ...(b.later === true ? { later: true as const } : {}), ...(b.again === true ? { again: true as const } : {}), ...(typeof b.resumeOf === "string" ? { resumeOf: b.resumeOf } : {}), ...(b.comments === false ? { noComments: true as const } : b.comments === "all" ? { allComments: true as const } : {}), ...(typeof b.workspace === "string" && b.workspace ? { workspace: b.workspace.slice(0, 100) } : {}) };
}

/** A turn's `ai`, checked for shape (its model goes to the AI program as an argument); whose AI it is, sendTurn checks. */
function readSelection(v: unknown): Selection {
  const x = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  if (typeof x.instance !== "string" || !x.instance || x.instance.length > 60 || typeof x.model !== "string" || (x.model !== "" && !MODEL_RE.test(x.model)) || !(EFFORTS as readonly unknown[]).includes(x.effort))
    throw new Error("That AI provider is not available: pick another in the message box.");
  const mode = typeof x.mode === "string" && x.mode.trim() ? x.mode.trim() : undefined;
  if (mode && !MODE_RE.test(mode)) throw new Error("That AI provider is not available: pick another in the message box.");
  return { instance: x.instance, model: x.model, effort: x.effort as Selection["effort"], ...(mode ? { mode } : {}) };
}

/** A picture's file in the Mac's folder: attached/<message id, 8 chars>/NN-<name>.<ext>, the same for the whole chat. */
const picturePath = (msgId: string, name: string, i: number, ext: string) => `attached/${msgId.slice(0, 8)}/${String(i + 1).padStart(2, "0")}-${slug(name.replace(/\.[a-z0-9]+$/i, ""))}.${ext}`;
const pastedName = (name: string, i: number, id: string) => `pasted/${id}/${String(i + 1).padStart(2, "0")}-${slug(name, 40)}.txt`;

/** A message's stored pictures with their paths in the folder, numbered over the ones that exist (as startHeld reads them). */
function folderPictures(username: string, m: AssistantMessage) {
  const out: Array<{ id: string; path: string; file: string }> = [];
  for (const im of m.images ?? []) {
    const found = imageFile(username, im.id);
    if (found) out.push({ id: im.id, path: picturePath(m.id, im.name, out.length, IMAGE_EXT[found.type]), file: found.file });
  }
  return out;
}

/**
 * The Mac's files for a turn (the relay writes "base64:" entries as bytes), or undefined with none: every picture the chat
 * holds, at its path, and the newest message's pastes. Only Claude gets the earlier messages' pictures (`keeps`); any other
 * AI gets the newest message's, as before.
 */
function filesFor(username: string, chat: AssistantMessage[], newest: string, input: TurnInput, keeps: boolean): Record<string, string> | undefined {
  const files: Record<string, string> = {};
  for (const m of chat) if (m.role === "user" && (keeps || m.id === newest)) for (const p of folderPictures(username, m)) files[p.path] = `base64:${readFileSync(p.file).toString("base64")}`;
  Object.assign(files, input.projectFiles);
  input.pasted.forEach((p, i) => (files[pastedName(p.name, i, input.pasteSource ?? newest)] = p.text));
  return Object.keys(files).length ? files : undefined;
}

/**
 * Each chat file's time as this process last read or wrote it. One that differs was written by another process of
 * this server (a deploy's reload runs the old and the new side by side for some seconds) and is read again, so
 * neither writes over what the other just saved.
 */
var _stamps: Map<string, number> | undefined;
function getStamps(): Map<string, number> {
  return (_stamps ??= new Map());
}
function stampOf(username: string): number {
  try {
    return statSync(fileOf(username)).mtimeMs;
  } catch {
    return 0; // no conversation yet
  }
}

/** Marks a reply failed without erasing text it already streamed (stores the reason in `m.error` when partial text exists). */
function markError(m: AssistantMessage | undefined, errText: string, extra?: Partial<AssistantMessage>): void {
  if (!m) return;
  const hasPartial = !!m.text?.trim();
  Object.assign(m, { status: "error" as const, ...(hasPartial ? { error: errText } : { text: errText }), ...extra });
}

function load(username: string): Conv {
  const cache = getCache();
  const stamps = getStamps();
  const hit = cache.get(username);
  const stamp = stampOf(username); // before the read: a write that lands after it is seen at the next load
  if (hit && stamp === stamps.get(username)) return hit;
  stamps.set(username, stamp);
  let conv: Conv = { messages: [] };
  try {
    conv = JSON.parse(readFileSync(fileOf(username), "utf-8")) as Conv;
  } catch {
    /* no conversation yet */
  }
  conv.id ??= randomUUID();
  // a reply a restart of the server ended: it can't finish any more and it can't do what it asked. Said in words: the
  // dock shows a failed reply without any as "That didn't work." Not one a computer is still writing (kept: it goes on
  // when that computer's next post arrives) or one running here.
  // This read writes on purpose, the one exception to "reads never write" (AGENTS.md): in a deploy the old and new
  // server read the same file, and a reply is adopted or ended at this first read. Moved to startup, it would end a
  // reply the Mac is about to hand over.
  let kept: Set<string> | undefined;
  for (const m of [conv.messages, ...(conv.past ?? []).map((p) => p.messages)].flat()) if (m.status === "thinking" && !conv.held?.[m.id] && !runsOf(username).has(m.id)) {
    if ((kept ??= keptTurns()).has(m.id)) continue;
    revokeJobTokens(m.id);
    markError(m, restartedText(), { interrupted: true });
    expireApprovals(m, 0);
  }
  cache.set(username, conv);
  return conv;
}

/** The replies a computer was writing when the process before this one stopped, and nothing here runs yet (lib/mac-claude.ts keptOpen). */
function keptTurns(): Set<string> {
  return new Set(keptOpen().filter((o) => o.keep.kind === "assistant").map((o) => String(o.keep.turn)));
}

onRecoverableJob(({ username, turn }) => runsOf(username).has(turn) || keptTurns().has(turn));

function save(username: string): void {
  const conv = getCache().get(username);
  if (!conv) return;
  mkdirSync(dirOf(), { recursive: true, mode: 0o700 });
  const file = fileOf(username);
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(conv), { mode: 0o600 });
  renameSync(tmp, file);
  getStamps().set(username, stampOf(username));
}

/**
 * The account's open docks read the conversation again (api/lib/sync.ts). For a change no request of the dock made:
 * a reply is written from the Mac's answer, its tools' calls and a scheduled run, so nothing else announces it.
 */
function tell(username: string, turn?: string): void {
  announce(username, "assistant", null, (turn && chatOfTurn(username, turn)) || undefined);
}

/** Deltas of a reply are saved at most once a second; everything else saves at once. */
var _pendingSave: Map<string, ReturnType<typeof setTimeout>> | undefined;
function getPendingSave(): Map<string, ReturnType<typeof setTimeout>> {
  return (_pendingSave ??= new Map());
}
function saveSoon(username: string, turn?: string): void {
  announceSoon(username, "assistant", 1000, (turn && chatOfTurn(username, turn)) || undefined); // told now, not when the file lands: the dock reads the conversation in memory
  const pendingSave = getPendingSave();
  if (pendingSave.has(username)) return;
  pendingSave.set(username, setTimeout(() => {
    pendingSave.delete(username);
    // A replacement server can finish the reply during this delay. Its newer file wins.
    if (stampOf(username) === getStamps().get(username)) save(username);
  }, 1000));
}

/** A message by id, in the open chat or an earlier one (a scheduled run streams into a chat that may not be open). */
function messageOf(username: string, id: string): AssistantMessage | undefined {
  const conv = load(username);
  const current = conv.messages.find((m) => m.id === id);
  if (current) return current;
  for (const chat of conv.past ?? []) {
    const message = chat.messages.find((m) => m.id === id);
    if (message) return message;
  }
}

/** A tool the reply is using, as a line under it (mcp.ts). */
export function noteStep(username: string, turn: string, label: string, tool?: string) {
  const m = messageOf(username, turn);
  if (m?.status !== "thinking") return;
  // An explicit handoff is the last action. An unfinished checkpoint also
  // protects long work that continues using tools in this pass.
  if (m.checkpoint?.handoff && !m.checkpoint.unfinished) delete m.checkpoint.handoff;
  // an active multi-step turn keeps its MCP job token alive past JOB_TOKEN_MS (throttled to 1 write/min in auth.ts)
  touchJobTokens(turn);
  const steps = (m.steps ??= []);
  const step = stepLabel(label);
  const previous = m.progress;
  const now = Date.now();
  // A second command can have the same display name as the previous one.
  const newCommand = step === "Running a command" && !tool && !!previous?.result;
  const repeated = steps.at(-1) === step && !newCommand;
  const progress: NonNullable<AssistantMessage["progress"]> = m.progress = repeated && previous ? { ...previous } : {
    started: now, changed: now, count: (previous?.count ?? steps.length) + 1, completed: previous?.completed,
  };
  // Only the latest call can report here. Repeated polls with the same answer aren't progress.
  const finish = (result: string, completed = false) => {
    const current = messageOf(username, turn);
    if (current?.status !== "thinking" || current.progress !== progress || progress.result === result) return;
    progress.result = result;
    if (completed) progress.completed = step;
    progress.changed = Date.now();
    saveSoon(username, turn);
  };
  // waiting for the writer calls the same tool again and again: one line; keep the latest 120 steps so long turns stay visible
  if (repeated) return finish;
  if (steps.length >= 120) steps.splice(0, steps.length - 119);
  steps.push(step);
  const chat = chatWith(load(username), turn);
  const sep = step.indexOf(":");
  const toolName = tool?.trim() || (sep > 0 && sep < 40 ? step.slice(0, sep).trim() : step.split(/\s+/)[0] ?? "step");
  recordLedgerTool(chat, toolName, step);
  // The command may outlive this process even if it has not produced text yet.
  if (step === "Running a command" && !steps.slice(0, -1).includes(step)) save(username);
  saveSoon(username, turn);
  return finish;
}

/**
 * Something the reply started or opened, as a card under it (mcp.ts): the same id updates its card (status and
 * detail; the title it first showed stays). onlyUpdate = change a card that's there, never add one. `resume`: what the chat
 * says and does once the work ends done (workEnded); it is kept on the card, so a restart keeps it.
 */
export function noteWork(
  username: string,
  turn: string,
  card: NonNullable<AssistantMessage["work"]>[number],
  onlyUpdate = false,
  resume?: string,
  opts?: { resumeOnError?: boolean },
): void {
  const m = messageOf(username, turn);
  if (m?.status !== "thinking") return;
  touchJobTokens(turn);
  const work = (m.work ??= []);
  const had = work.find((w) => w.id === card.id) as StoredWork | undefined;
  const chat = chatWith(load(username), turn);
  // this reply has just read work that ended while it was being written: it says so itself, so the waiting line is dropped
  let pendingChanged = false;
  const later = getLater();
  const prev = later.get(turn);
  if (prev) {
    const waiting = prev.filter((x) => !cardOf(card.id, x.idStart));
    if (waiting.length < prev.length) {
      if (!waiting.length) later.delete(turn);
      else later.set(turn, waiting);
      if (chat) {
        const dropped = prev.filter((x) => cardOf(card.id, x.idStart));
        const prevInMem = prev.flatMap((x) => (x.resume ? [x.resume] : [])).join("\n\n");
        const remInMem = waiting.flatMap((x) => (x.resume ? [x.resume] : [])).join("\n\n");
        if (chat.pendingResume) {
          const persisted = !prevInMem
            ? chat.pendingResume
            : chat.pendingResume === prevInMem
              ? ""
              : chat.pendingResume.endsWith(`\n\n${prevInMem}`)
                ? chat.pendingResume.slice(0, -(prevInMem.length + 2))
                : chat.pendingResume;
          const next = [persisted, remInMem].filter(Boolean).join("\n\n") || undefined;
          if (next !== chat.pendingResume) {
            chat.pendingResume = next;
            pendingChanged = true;
          }
        }
        if (dropped.some((x) => x.wake) && !waiting.some((x) => x.wake) && chat.pendingWake) {
          chat.pendingWake = undefined;
          pendingChanged = true;
        }
      }
    }
  }
  const extra: Partial<StoredWork> = {
    ...(resume ? { resume } : {}),
    ...(opts?.resumeOnError ? { resumeOnError: true } : {}),
  };
  const wasRunning = had?.status === "running";
  const changed = !had || had.status !== card.status || had.detail !== card.detail;
  if (changed && m.progress) m.progress.changed = Date.now();
  if (card.kind === "background" && changed) {
    extra.started = had?.started ?? Date.now();
    extra.changed = Date.now();
  }
  if (had) Object.assign(had, { status: card.status, detail: card.detail, ...extra });
  else if (!onlyUpdate && (work.length < 20 || card.kind === "background")) work.push({ ...card, ...extra });
  else if (!pendingChanged) return;
  recordLedgerTool(chat, `work:${card.kind}`, `${card.id} (${card.status}) ${card.title}${card.detail ? ` — ${card.detail}` : ""}${card.href ? ` → ${card.href}` : ""}`);
  if (
    !wasRunning &&
    !onlyUpdate &&
    card.status === "running" &&
    (/^cut:[^:]+:[^:]+/.test(card.id) || /^edit:[^:]+:(?:[^:]+:)?(?:patch|revise|fix|critique|render|rebuild|retry|update)\b/.test(card.id))
  ) {
    const editId = card.id.split(":")[1];
    if (editId) bumpFixRound(chat, `edit:${editId}`);
  }
  saveSoon(username, turn);
}

/** The videos one reply shows. */
export const MAX_SHOWN = 10;
/** A video the reply shows in the chat (show_video, mcp.ts): the same id replaces its card. False: the reply is full, so this one is not shown. */
export function noteMedia(username: string, turn: string, card: AssistantMedia): boolean {
  const m = messageOf(username, turn);
  if (m?.status !== "thinking") return true;
  const media = (m.media ??= []);
  const at = media.findIndex((x) => x.id === card.id);
  if (at >= 0) media[at] = card;
  else if (media.length < MAX_SHOWN) media.push(card);
  else return false;
  saveSoon(username, turn);
  return true;
}

/** A picture's type by its first bytes (never by what its sender calls it), or null. */
export function pictureType(b: Buffer): AssistantImage["type"] | null {
  if (b.length >= 4 && b.readUInt32BE(0) === 0x89504e47) return "image/png";
  if (b.length >= 2 && b[0] === 0xff && b[1] === 0xd8) return "image/jpeg";
  if (b.length >= 12 && b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  if (b.length >= 4 && b.toString("latin1", 0, 4) === "GIF8") return "image/gif";
  return null;
}

/**
 * A picture the reply made (show_picture, mcp.ts) goes under it in the chat, at its own size: kept with the chat's
 * pictures (GET /images/:id), copied with a branch and gone with the chat. Throws, in the AI's words, when it can't.
 */
export function notePicture(username: string, turn: string, name: string, bytes: Buffer): { id: string; name: string } {
  const type = pictureType(bytes);
  if (!type) throw new Error("That file isn't a PNG, JPEG, WebP or GIF picture.");
  const m = messageOf(username, turn);
  if (m?.status !== "thinking") throw new Error("That reply has ended: show the picture from the reply being written.");
  // named as a file is (the chat's Download keeps it under this name)
  const title = name.replace(/[\s/\\:]+/g, " ").trim().replace(/\.(png|jpe?g|webp|gif)$/i, "").slice(0, 120) || "Picture";
  const saved = saveImage(username, { type, name: `${title}.${IMAGE_EXT[type]}`, data: "" }, bytes);
  (m.images ??= []).push(saved);
  saveSoon(username, turn);
  return saved;
}

/**
 * The reply asks for a folder on the user's computer (ask_folder, mcp.ts): a Choose a folder button under it. Only the
 * Mac app can choose one (its own open panel hands the page the path); elsewhere the AI is told to ask for a drop or a typed path.
 */
export function askFolder(username: string, turn: string, why: string): void {
  if (!fromMac.has(turn)) throw new Error("The user is not in the Creator Toolset Mac app, so no button can choose a folder: ask them to drop the folder on the chat, or to type its path.");
  const m = messageOf(username, turn);
  if (m?.status !== "thinking") return;
  m.folderAsk = { why: why.replace(/\s+/g, " ").trim().slice(0, 200) };
  saveSoon(username, turn);
}

/**
 * A tool needs the person first (ActionNeeded, contracts/library.ts): the chat card under the reply. The reply ends
 * with one line (callTool, mcp.ts), and the card's own answer carries the ask on (ChatCard).
 */
export function noteAction(username: string, turn: string, action: ActionNeeded): void {
  const m = messageOf(username, turn);
  if (m?.status !== "thinking") return;
  m.action = stepped(turn, action);
  saveSoon(username, turn);
}

/** A card on message `id`: its Retry re-asks the server about that message (GET /action/:id). */
const stepped = (id: string, a: ActionNeeded): ActionNeeded => ({ ...a, actions: a.actions.map((x) => (x.id === "retry" ? { ...x, label: RETRY, call: { method: "GET", path: `/api/assistant/action/${id}` } } : x)) });

// a card's goal reached by any route (lib/action-done.ts): its messages lose the card, and the last word of a chat goes on
onActionDone((username, done, goOn) => {
  const conv = load(username);
  let changed = false;
  for (const chat of chatsHere(conv)) {
    const list = chat.messages;
    list.forEach((m, i) => {
      if (!m.action || !done(m.action)) return;
      delete m.action;
      changed = true;
      // the person's last own ask, however far back (an AI Editor's wait card sits on the line its work posted, after the
      // reply); never one the app sent (wake): the woken reply has had its one turn
      const asked = list.slice(0, i).reverse().find((x) => x.role === "user");
      const ask = asked && !asked.woke ? asked.text : "";
      if (!goOn || !ask || i !== list.length - 1) return;
      const context = chatContextOf(chat);
      const go: Resume = { url: goOn.url, admin: goOn.admin, ...(chat.ai ? { ai: chat.ai } : {}), ...(context ? { context } : {}) };
      if (m.status === "thinking") {
        const later = getLater();
        later.set(m.id, [...(later.get(m.id) ?? []), { idStart: `action:${m.id}`, carry: { text: goOn.say(ask), go } }]);
        return;
      }
      carryOn(conv, list, { text: goOn.say(ask) }, go);
    });
  }
  if (!changed) return;
  save(username);
  tell(username);
  if (goOn) void pump(username);
});

/** The chat goes on by itself: `ask` as the user's next message, its reply started by pump like any turn sent. Call pump after saving. */
function carryOn(conv: Conv, list: AssistantMessage[], ask: Pick<AssistantMessage, "text" | "woke" | "resumeOf">, go: Resume & Pick<Held, "reconnect">): void {
  const t = Date.now();
  const asked: AssistantMessage = { id: randomUUID(), role: "user", at: t, internal: true, ...ask };
  const reply: AssistantMessage = { id: randomUUID(), role: "assistant", text: "", at: t + 1, status: "thinking" };
  list.push(asked, reply);
  (conv.held ??= {})[reply.id] = { ask: asked.id, files: [], pasted: [], ...go, at: t };
}

/** Save before returning to the model. Ordinary streamed progress can wait for saveSoon. */
export function saveWorkCheckpoint(username: string, turn: string, point: NonNullable<AssistantMessage["checkpoint"]>): "saved" | "handoff" | false {
  const m = messageOf(username, turn);
  if (m?.status !== "thinking" || !runsOf(username).has(turn) || unattended(username, turn)) return false;
  if (point.handoff) {
    const chat = chatWithTurn(username, turn);
    const job = chat && latestJob(chat.messages);
    // A repeated checkpoint is not a new pass. Jobs already have their own completion signal.
    if (job?.reply !== m || job.work.some(w => w.status === "running") ||
        job.history.some(h => h !== m && h.checkpoint?.completed === point.completed && h.checkpoint.evidence === point.evidence)) delete point.handoff;
  }
  noteStep(username, turn, point.completed, "work_checkpoint")?.("Saved", true);
  m.checkpoint = point;
  save(username);
  tell(username, turn);
  return point.handoff ? "handoff" : "saved";
}

// A presented plan is the completed answer. End this particular provider run
// immediately so it cannot proceed straight from proposing to rendering.
const PLAN_PRESENTED = Symbol("plan presented");

export function presentEditPlan(username: string, turn: string, args: Record<string, unknown>): boolean {
  const m = messageOf(username, turn);
  const run = runsOf(username).get(turn);
  if (m?.status !== "thinking" || !run || run.signal.aborted || unattended(username, turn)) return false;
  Object.assign(m, editProposal(args));
  const list = chatWithTurn(username, turn)?.messages;
  if (list) markProduction(list, m);
  run.abort(PLAN_PRESENTED);
  return true;
}

/** Answers the reply offers as buttons (offer_choices, mcp.ts): the newest offer replaces an earlier one. */
export function noteChoices(username: string, turn: string, choices: string[], openings: AssistantMedia[] = []): void {
  const m = messageOf(username, turn);
  if (m?.status !== "thinking") return;
  const other = (m.media ?? []).filter(v => !v.opening);
  if (openings.length || m.media?.some(v => v.opening)) m.media = [...other, ...openings];
  m.choices = choices;
  saveSoon(username, turn);
}

function beforeTurn(username: string, turn: string) {
  const list = everyChat(load(username)).find((l) => l.some((m) => m.id === turn)) ?? [];
  return { list, total: Math.max(0, list.findIndex((m) => m.id === turn)) };
}

/** Bug reports carry the words alone, without private file paths. */
export function chatBefore(username: string, turn: string) {
  const { list, total } = beforeTurn(username, turn);
  return list.slice(0, total).map((m) => ({ role: m.role, text: m.text ?? "" }));
}

/** Resolve files only for the requested page of this chat. */
export function chatHistoryPage(username: string, turn: string, skip: number, count: number) {
  const { list, total } = beforeTurn(username, turn);
  const end = Math.max(0, total - skip);
  const from = Math.max(0, end - count);
  const messages = list.slice(from, end).map((m) => ({ role: m.role, text: [...cuts(m), promptWords(username, m, true)].join(" ") }));
  return { total, from, messages };
}

/* ---- a tool asks before it deletes, publishes or sends (mcp.ts sure) ---- */

const MAX_CONFIRMS = 10;

/** Every message list of the account: the open chat's, then each earlier chat's. */
function everyChat(conv: Conv): AssistantMessage[][] {
  return [conv.messages, ...(conv.past ?? []).map((p) => p.messages)];
}

/**
 * A tool's question as a Yes / No card under the reply, with the call it stands for kept here. The same call asked
 * twice in one reply keeps its one card. false when the reply is gone or already has too many.
 */
export function askConfirm(username: string, turn: string, question: string, call: { tool: string; args: unknown }, labels?: { yes: string; no: string; skill?: SkillProposal }): boolean {
  const m = messageOf(username, turn);
  if (!m || m.role !== "assistant") return false;
  if (labels?.skill && (m.status !== "thinking" || unattended(username, turn))) return false;
  const conv = load(username);
  const calls = (conv.calls ??= {});
  const list = (m.confirms ??= []);
  const same = JSON.stringify(call);
  if (list.some((x) => x.status === "waiting" && JSON.stringify(calls[x.id]) === same)) return true;
  if (list.filter((c) => c.status === "waiting").length >= MAX_CONFIRMS) return false;
  const id = randomUUID();
  // Keep every destination and the complete caption on a publishing approval.
  const shown = call.tool === "finals_publish"
    ? { question, doneLabel: "Publishing requested. Check Finals for the result." }
    : { question: question.replace(/\s+/g, " ").trim().slice(0, 300) };
  list.push({ id, ...shown, at: Date.now(), status: "waiting", ...labels });
  calls[id] = call;
  save(username);
  tell(username, turn);
  attend(username, turn, "asks", question);
  return true;
}

/** Runs a confirmed call as the person who pressed Yes (mcp.ts registers it: this file can't import that one). */
type ConfirmRunner = (user: SessionUser, headers: Headers, origin: string, tool: string, args: unknown) => Promise<{ ok: boolean; text: string }>;
let confirmRunner: ConfirmRunner | undefined;
export const setConfirmRunner = (run: ConfirmRunner): void => void (confirmRunner = run);
const answering = new Set<string>();

/** What this install's plug-ins add to the assistant's guide (mcp.ts gathers it at boot). */
let installGuide = "";
/** What they add for the workspace a reply works in (mcp.ts PluginTools.guideHere), asked in that workspace. */
let guideHere: (username: string) => Promise<string> = async () => "";
export const setInstallGuide = (text: string, here?: (username: string) => Promise<string>): void => {
  installGuide = text ? `\n\n${text}` : "";
  if (here) guideHere = here;
};

/** The scheduled task a reply is a run of (api/automations.ts posts the prompt with its task). */
function taskOf(username: string, turn: string): AssistantMessage["task"] {
  for (const list of everyChat(load(username))) {
    const i = list.findIndex((m) => m.id === turn);
    if (i >= 0) return list[i - 1]?.task;
  }
  return undefined;
}
/** The reply belongs to a scheduled run: nobody is at the screen. */
export function unattended(username: string, turn: string): boolean {
  return !!taskOf(username, turn);
}

/* ---- work the assistant started has ended: its cards finish, and the chat says so ---- */

/**
 * Lines waiting for a reply that is still being written in their chat, by that reply's id (said when it ends).
 * ponytail: in memory, so a line waiting for a reply that goes on after a restart is never said; the work's own card still shows its end. Kept in the conversation file if that is missed.
 */
type LaterItem = { line?: AssistantMessage; idStart: string; resume?: string; wake?: boolean; carry?: { text: string; go: Resume } };
var _later: Map<string, LaterItem[]> | undefined;
function getLater(): Map<string, LaterItem[]> {
  return (_later ??= new Map());
}
function cardOf(id: string, idStart: string): boolean {
  return id === idStart || id.startsWith(`${idStart}:`);
}
const lastInstruction = (list: AssistantMessage[]) => [...list].reverse().find((m) => m.role === "user" && !statusQuestion(m));

/** If the same job fails the same way again, surface it instead of starting an identical retry. */
function failureFollowUp(list: AssistantMessage[], id: string, why?: string, original?: string): string | undefined {
  const head = `Work ${id} failed${why ? `: ${why}` : ""}. Inspect the error with your tools and recover if possible, or report what happened.`;
  const last = lastInstruction(list);
  if (last?.woke && last.text.includes(head)) return;
  return original ? `${head}\n\nOriginal follow-up:\n${original}` : head;
}

function chatForList(conv: Conv, list: AssistantMessage[]): Chat | undefined {
  return list === conv.messages ? (conv as Chat) : conv.past?.find((c) => c.messages === list);
}

/**
 * Work the assistant started has ended (an edit's job, a Video Note, the Workshop's writer). Its running cards, in
 * whatever chat they sit, get their end; the cards are found by the start of their id ("edit:<id>" ends
 * "edit:<id>:new" and "edit:<id>:draft"). With `say`, one line is posted in that chat as the assistant's, with
 * answer buttons under it (`choices`: a press sends that answer) and the videos it made (`media`, played in the chat). Nothing is said when no card was running: work
 * started on its own page tells nobody in the chat. While a reply is being written in that chat the line waits for
 * it to end, and is dropped if that reply reads the ended work with a tool meanwhile (noteWork): it then says so in
 * its own words, once. With `wake` (work that failed), the chat then answers that line by itself (wake). Returns
 * whether a card was running.
 */
export function workEnded(
  username: string,
  idStart: string,
  end: Omit<WorkEnd, "status"> & {
    status: WorkEnd["status"] | "error" | "skipped";
    say?: string;
    choices?: string[];
    media?: AssistantMedia[];
    href?: string;
    action?: ActionNeeded;
    wake?: boolean;
    resume?: string;
    resumeNote?: string;
    resumeOnError?: boolean;
    redone?: boolean;
    error?: string;
  },
): boolean {
  const isFailure = end.status === "failed" || end.status === "error";
  const isSkipped = end.status === "skipped";
  const storedStatus: WorkEnd["status"] = end.status === "failed" || end.status === "error" ? "failed" : end.status === "skipped" ? "done" : end.status;
  // every tool's work ends here, started in the chat or not: a failure is kept for the person's next report
  // (`error`: what failed as a program printed it, where the card's `detail` leaves that out)
  if (isFailure) noteFailure(username, "work", workNameOf(idStart.split(":")[0]!), { error: end.error ?? end.detail, ref: idStart });
  const conv = load(username);
  const later = getLater();
  let hit = false;
  let woke = false;
  for (const list of everyChat(conv)) {
    let said = false;
    // Match exact cardId/jobId first so scoped edit:<editId>:<variant>:<step>:<jobId> cards never collide across variants/steps; fall back to prefix match only when no exact running card exists.
    const exact = (w: NonNullable<AssistantMessage["work"]>[number]) => w.status === "running" && w.id === idStart;
    const prefix = (w: NonNullable<AssistantMessage["work"]>[number]) => w.status === "running" && cardOf(w.id, idStart);
    const hasExact = list.some((m) => m.work?.some(exact));
    const mine = hasExact ? exact : prefix;
    const holders = list.filter((m) => m.work?.some(mine));
    if (!holders.length) continue;
    hit = true;
    // href: where the card leads once the work is there (a card may lead elsewhere while it runs). The card's resume text (noteWork) is taken off it here: once the work is over it is said, or dropped.
    const ended = holders.flatMap((m) => m.work!.filter(mine)) as StoredWork[];
    const texts = ended.flatMap((w) => (w.resume ? [w.resume] : []));
    const cardWantsErrorResume = ended.some((w) => !!w.resumeOnError);
    for (const w of ended) {
      if (w.kind === "background") w.changed = Date.now();
      Object.assign(w, { status: storedStatus, ...(end.detail ? { detail: end.detail } : {}), ...(end.href ? { href: end.href } : {}) });
      if (w.kind === "background") forgetBackground(conv, w.id);
      delete w.resume;
      delete w.resumeOnError;
    }
    const chat = chatForList(conv, list);
    recordLedgerTool(
      chat,
      "work_ended",
      `${idStart} → ${end.status}${end.detail ? `: ${end.detail}` : ""}${end.error ? ` (${end.error})` : ""}${end.href ? ` → ${end.href}` : ""}`,
    );
    // `redone`: the caller made what was asked, nothing failed or waits: the same thing's ("edit:<id>") failed tries
    // further up stop showing as failures (owner, 2026-11-20: a chat whose edit got made was still all red cards)
    if (end.redone && storedStatus === "done") {
      const root = idStart.split(":").slice(0, 2).join(":");
      for (const m of list.slice(0, list.indexOf(holders[0]!)))
        for (const w of m.work ?? []) if (w.status === "failed" && cardOf(w.id, root)) Object.assign(w, { status: "done", detail: "Done on a later try" });
    }
    // the chat goes on by itself after the work (`resume`: from the caller, else the cards', joined); also supports failure/skipped recovery when resumeOnError or explicit resume is set
    let baseCardResume: string | undefined;
    if (storedStatus === "done" && texts.length) {
      const joined = texts.join("\n\n");
      baseCardResume = isSkipped
        ? `Work ${idStart} was skipped${end.detail ? ` (${end.detail})` : ""}. Check status and continue:\n\n${joined}`
        : joined;
    } else if (isFailure && (end.resumeOnError || cardWantsErrorResume)) {
      baseCardResume = failureFollowUp(list, idStart, end.error ?? end.detail, texts.join("\n\n"));
    }
    const cardResume = baseCardResume && end.resumeNote ? `${end.resumeNote}\n\n${baseCardResume}` : baseCardResume;
    const canContinue = storedStatus !== "stopped" && !holders.some((m) => m.text.endsWith("*Stopped.*")) && !unattended(username, holders[0]!.id);
    const activeResume = canContinue ? (end.resume ?? cardResume) : undefined;
    const shouldWake = canContinue && !activeResume && !!end.wake;
    const say = end.say;
    const thinking = [...list].reverse().find((m) => m.status === "thinking");
    // the resume or wake starts now, or (behind a reply being written) once that reply finishes: sayLater
    let deferred = false;
    if (say && !said) {
      said = true;
      // the line carries the card it is about, so it has a page to open however far back the work was started; `media`: the cuts it made, to play in the chat
      const about = ended[0];
      const id = randomUUID();
      const line: AssistantMessage = { id, role: "assistant", text: say, at: Date.now(), status: "done", ...(about ? { work: [{ ...about }] } : {}), ...(end.choices?.length ? { choices: end.choices.slice(0, 4) } : {}), ...(end.media?.length ? { media: end.media.slice(0, 4) } : {}), ...(end.action ? { action: stepped(id, end.action) } : {}) };
      // a reply being written there keeps the last word until it ends
      if (thinking) {
        deferred = true;
        later.set(thinking.id, [...(later.get(thinking.id) ?? []), { line, idStart, ...(activeResume ? { resume: activeResume } : {}), ...(shouldWake ? { wake: true } : {}) }]);
        if (chat && activeResume) chat.pendingResume = chat.pendingResume ? `${chat.pendingResume}\n\n${activeResume}` : activeResume;
        if (chat && shouldWake) chat.pendingWake = true;
      } else {
        list.push(line);
        if (shouldWake && wake(username, conv, list)) woke = true;
      }
    } else if (thinking && (activeResume || shouldWake)) {
      deferred = true;
      later.set(thinking.id, [...(later.get(thinking.id) ?? []), { idStart, ...(activeResume ? { resume: activeResume } : {}), ...(shouldWake ? { wake: true } : {}) }]);
      if (chat && activeResume) chat.pendingResume = chat.pendingResume ? `${chat.pendingResume}\n\n${activeResume}` : activeResume;
      if (chat && shouldWake) chat.pendingWake = true;
    } else if (!say && shouldWake) {
      if (wake(username, conv, list)) woke = true;
    }
    if (activeResume && !deferred) {
      if (resumeChat(username, conv, list, activeResume)) woke = true;
      else if (chat) chat.pendingResume = [chat.pendingResume, activeResume].filter(Boolean).join("\n\n");
    }
  }
  if (hit) {
    save(username);
    tell(username);
  }
  if (woke) void pump(username);
  return hit;
}

/** True for an admin, and for every account on an install of one's own (no team to be a member of). */
export function isAdminHere(username: string): boolean {
  return !hasTeam() || findUser(username)?.role === "admin";
}

/** The tools' address: PUBLIC_ORIGIN, else the Mac app's own server on this Mac (CT_LOCAL), where the Mac's AI runs too. */
export function toolsUrl(): string | null {
  const origin = process.env.PUBLIC_ORIGIN?.replace(/\/$/, "") || (serverKind() === "mac" && process.env.PORT ? `http://127.0.0.1:${process.env.PORT}` : "");
  return origin ? `${origin}/api/mcp` : null;
}

function wakeText(): string {
  return "That stopped on an error. Fix it with your tools if you can; if it needs me, tell me what to do.";
}
/** What the chat says by itself when work it started failed (workEnded `wake`): its reply acts on the error. */
export const WAKE = wakeText();

/**
 * Work a chat started failed: the chat answers its line by itself, with one reply, so it can act on the error. Never
 * twice before the person writes: work that a woken reply started and that fails again gets its line only, so a failure
 * can't wake the chat in a loop. False when it didn't (no AI or no address for the tools: the line stays as it is).
 */
function wake(username: string, conv: Conv, list: AssistantMessage[]): boolean {
  if (lastInstruction(list)?.woke) return false;
  return carryFor(username, conv, list, { text: wakeText(), woke: true });
}

/** The chat's own address and AI for a turn the app starts there (wake, resume). False when the tools can't be reached. */
function carryFor(username: string, conv: Conv, list: AssistantMessage[], ask: Pick<AssistantMessage, "text" | "woke">): boolean {
  const admin = isAdminHere(username);
  const owner = chatForList(conv, list);
  const ai = owner?.ai;
  const context = chatContextOf(owner);
  const url = toolsUrl() ?? [...list].reverse().find(m => m.runner)?.runner?.url;
  if (!url || !routeOf(username, admin, ai)) return false;
  carryOn(conv, list, ask, { url, admin, ...(ai ? { ai } : {}), ...(context ? { context } : {}) });
  return true;
}

/**
 * Work ended and its chat goes on by itself, `text` as the app's own ask (like WAKE). One already waiting or running in
 * the chat is enough: a second one would be a second turn beside it. False when none was started.
 */
function resumeChat(username: string, conv: Conv, list: AssistantMessage[], text: string): boolean {
  if (list.some((m, i) => m.role === "user" && m.woke && list[i + 1]?.status === "thinking")) return false;
  return carryFor(username, conv, list, { text, woke: true });
}

/**
 * Work that waited for the person goes on by itself (an edit given the folder it waited for): its cards that ended
 * with `waited` as their detail run again, so its real end is said under them (workEnded).
 */
export function workResumed(username: string, idStart: string, waited: string): boolean {
  const conv = load(username);
  let hit = false;
  for (const list of everyChat(conv))
    for (const w of list.flatMap((m) => m.work ?? []))
      if (w.status !== "running" && w.detail === waited && cardOf(w.id, idStart)) {
        w.status = "running";
        delete w.detail;
        hit = true;
      }
  if (hit) {
    save(username);
    tell(username);
  }
  return hit;
}

/** How a card ends: what it says once its work is over. */
/** A work card's id start (workEnded), as a report names the tool. */
function workNameOf(prefix: string): string {
  switch (prefix) {
    case "export": return "Export";
    case "captions": return "Caption Studio";
    case "notes": return "Video Notes";
    case "edit":
    case "cut": return "AI Editor";
    case "workshop": return "Content Workshop writer";
    case "library-save": return "Media Library save";
    case "background": return "Background work";
    default: return prefix;
  }
}

export { checkWork, type WorkCheck, type WorkEnd };

/**
 * Work a chat's AI left running on the user's computer when its reply ended (a background command, a helper agent).
 * The Mac app keeps that run and says so with the reply's last post: the reply gets a card for the work. When the work
 * ends the Mac says so, the card ends, and the chat goes on by itself (the card's resume) in the same run. A Mac that
 * stops saying it is alive (it quit, it slept) fails the card, and the chat is started to pick the work up again.
 */
const BACKGROUND = "background";
const BACKGROUND_ENDED = "The work you left running in the background has ended. Verify the result against the requested output. If the connection was lost, first check for a surviving job or completed files. Continue only the missing steps. If you cannot verify the state, explain what is unknown.";
const BACKGROUND_SILENT_MS = 3 * 60_000;
const backgroundCard = (id: string): string => `${BACKGROUND}:${id}`;
/** Each kept run's card: whose chat it is in, which computer keeps the run, and when it last said it is alive. One not heard of since this server started counts from its start. */
const backgroundRuns = new Map<string, { seen: number; kept: number }>();
const backgroundSince = Date.now();
/** The replies that ended with such work: their tool token outlives them (ended). */
const backgroundKept = new Set<string>();

function forgetBackground(conv: Conv, id: string): void {
  backgroundRuns.delete(id);
  delete conv.backgroundJobs?.[id];
}

function backgroundStarted(username: string, turn: string, work: MacBackground, device: string): void {
  const card = backgroundCard(work.id);
  const conv = load(username);
  if (conv.backgroundJobs?.[card] || messageOf(username, turn)?.status !== "thinking") return;
  (conv.backgroundJobs ??= {})[card] = { device, taskIds: work.taskIds ?? [], revision: 0 };
  backgroundRuns.set(card, { seen: Date.now(), kept: 0 });
  backgroundKept.add(turn);
  noteWork(
    username,
    turn,
    { id: backgroundCard(work.id), kind: "background", title: "Working in the background", href: "", status: "running", ...(work.tasks.length ? { detail: work.tasks.join(" · ").slice(0, 200) } : {}) },
    false,
    BACKGROUND_ENDED,
    { resumeOnError: true },
  );
  save(username);
}

/** The relay can speak only for its own account and the computer that started this job, including after a restart. */
function backgroundFor(device: string, card: string) {
  const username = deviceOf(device)?.owner;
  if (!username) return;
  const conv = load(username);
  const job = conv.backgroundJobs?.[card];
  if (job && job.device !== device) return;
  for (const chat of everyChat(conv)) {
    for (const m of chat) {
      const work = m.work?.find((w) => w.id === card && w.kind === "background");
      if (work) return { username, conv, job, chat, work, turn: m.id };
    }
  }
}

/** Keep the machine binding across a deploy. A computer that is asleep cannot report a lost run yet. */
checkWork(BACKGROUND, (id, username) => {
  const job = load(username).backgroundJobs?.[id];
  if (job && deviceOf(job.device) && !isOnline(job.device)) return null;
  return Date.now() - (backgroundRuns.get(id)?.seen ?? backgroundSince) < BACKGROUND_SILENT_MS ? null : { status: "failed", detail: "The computer stopped running it" };
});

onBackgroundWork({
  alive: (device, id, snapshot) => {
    const card = backgroundCard(id);
    const found = backgroundFor(device, card);
    if (!found || found.work.status !== "running") return false;
    const { username, conv, chat, work, turn } = found;
    const now = Date.now();
    const run = backgroundRuns.get(card) ?? { seen: now, kept: 0 };
    run.seen = now;
    // A pre-upgrade card becomes bound on its first heartbeat.
    const job = ((conv.backgroundJobs ??= {})[card] ??= { device, revision: 0, taskIds: [] });
    if (snapshot && snapshot.revision > job.revision) {
      const detail = snapshot.tasks.filter(Boolean).join(" · ").slice(0, 200) || "Checking the result";
      const changed = detail !== work.detail || snapshot.taskIds.length !== job.taskIds.length || snapshot.taskIds.some((t, i) => t !== job.taskIds[i]);
      Object.assign(job, { revision: snapshot.revision, taskIds: snapshot.taskIds });
      if (changed) Object.assign(work, { detail, changed: now });
      save(username);
      if (changed) tell(username, turn);
    } else if (!found.job) save(username);
    // the run goes on using a reply's tool token for as long as it is kept: the token lasts with it
    if (now - run.kept > 60_000) {
      run.kept = now;
      const last = [...chat].reverse().find((m) => m.role === "assistant");
      if (last) moveJobTokens(new Set(chat.filter((m) => m.role === "assistant").map((m) => m.id)), last.id);
    }
    backgroundRuns.set(card, run);
    return true;
  },
  ended: (device, id, end) => {
    const card = backgroundCard(id);
    const found = backgroundFor(device, card);
    if (!found) return false;
    const { username, work } = found;
    // The saved terminal card is the receipt. A repeated post cannot wake the chat a second time or undo Stop.
    if (work.status !== "running") return true;
    // stopped: the person stopped the reply that held the run, and the work went with it. Nothing is started again.
    if (end.stopped) workEnded(username, card, { status: "stopped", detail: "Stopped" });
    // quiet: a reply has read the result already, so the card ends and the chat is not started for it
    else if (end.quiet) workEnded(username, card, { status: "done", detail: "Finished", resume: "" });
    else if (end.error) workEnded(username, card, { status: "failed", detail: end.error, resumeOnError: true });
    else workEnded(username, card, { status: "done", detail: "Finished" });
    return true;
  },
});
/** Cards whose work was not running at the last sweep: one more miss ends them. */
const suspects = new Set<string>();

/**
 * Asks every running card's check and ends the ones whose work is over. Two sweeps in a row must find it over, so work
 * that ends in its first seconds, before its own end reaches the chat, is told by that end. Production runs it every
 * 30 s: work held in memory is only known to the server that runs it, and dev servers can share the data folder.
 */
export async function sweepWork(): Promise<void> {
  let names: string[] = [];
  try {
    names = readdirSync(dirOf()).filter((f) => f.endsWith(".json"));
  } catch {
    return;
  }
  const seen = new Set<string>();
  for (const f of names) {
    const username = f.slice(0, -5);
    try {
      if (!readFileSync(path.join(dirOf(), f), "utf-8").includes('"status":"running"')) continue;
    } catch {
      continue;
    }
    const cards = (conv: Conv) => everyChat(conv).flatMap((l) => l.flatMap((m) => m.work ?? [])).filter((w) => w.status === "running");
    const ends = new Map<string, WorkEnd>();
    for (const id of new Set(cards(load(username)).map((w) => w.id))) {
      let end: WorkEnd | null | undefined;
      let checked = false;
      let threw = false;
      for (const c of workChecks()) {
        if (!cardOf(id, c.idStart)) continue;
        checked = true;
        try {
          end = await c.check(id, username);
        } catch {
          // a check that fails says nothing
          threw = true;
          end = undefined;
        }
        if (end !== undefined) break;
      }
      // every registered check for this kind ran cleanly and none recognized the job (e.g. deleted): stop it after two misses
      if (end === undefined && checked && !threw) end = { status: "stopped", detail: "Stopped" };
      if (!end) continue;
      const key = `${username}\n${id}`;
      seen.add(key);
      if (suspects.has(key)) ends.set(id, end);
      else suspects.add(key);
    }
    if (!ends.size) continue;
    // on the conversation as it is now, with no await between: a reply may have written while the checks ran
    const conv = load(username);
    let hit = false;
    let woke = false;
    for (const list of everyChat(conv)) {
      const chat = chatForList(conv, list);
      const resumes: string[] = [];
      let holderId: string | undefined;
      for (const m of list) {
        for (const raw of m.work ?? []) {
          const w = raw as StoredWork;
          if (w.status !== "running") continue;
          const end = ends.get(w.id);
          if (!end) continue;
          holderId ??= m.id;
          const followUp = end.status === "failed" && w.resumeOnError
            ? failureFollowUp(list, w.id, end.detail, w.resume)
            : end.status === "done" ? w.resume : undefined;
          if (followUp && !m.text.endsWith("*Stopped.*")) resumes.push(followUp);
          Object.assign(w, { status: end.status, ...(end.detail ? { detail: end.detail } : {}) });
          if (w.kind === "background") forgetBackground(conv, w.id);
          delete w.resume;
          delete w.resumeOnError;
          recordLedgerTool(chat, "work_ended", `${w.id} → ${end.status}${end.detail ? `: ${end.detail}` : ""}`);
          hit = true;
        }
      }
      if (resumes.length && holderId && !unattended(username, holderId)) {
        const joined = resumes.join("\n\n");
        const thinking = [...list].reverse().find((m) => m.status === "thinking");
        if (thinking) {
          const later = getLater();
          later.set(thinking.id, [...(later.get(thinking.id) ?? []), { idStart: "sweep", resume: joined }]);
          if (chat) chat.pendingResume = chat.pendingResume ? `${chat.pendingResume}\n\n${joined}` : joined;
        } else if (resumeChat(username, conv, list, joined)) {
          woke = true;
        } else if (chat) {
          chat.pendingResume = [chat.pendingResume, joined].filter(Boolean).join("\n\n");
        }
      }
    }
    if (hit) {
      save(username);
      tell(username);
    }
    if (woke) void pump(username);
  }
  for (const k of suspects) if (!seen.has(k)) suspects.delete(k);
}
if (env.isProduction) setInterval(() => void sweepWork().catch((e) => console.error("[assistant] card sweep:", e)), 30_000).unref();

/** A reply ended: the lines, resumes, and wakes that waited for it go under it. */
function sayLater(username: string, replyId: string): void {
  const later = getLater();
  const items = later.get(replyId);
  if (items) later.delete(replyId);
  const conv = load(username);
  const chat = chatWith(conv, replyId);
  if (!chat) return;
  const list = chat.messages;
  const replyIdx = list.findIndex((x) => x.id === replyId);
  const userAfter = replyIdx >= 0 && list.slice(replyIdx + 1).some((x) => x.role === "user" && !statusQuestion(x));
  // Stop also withdraws continuations already queued behind this reply. Keep the result cards.
  if (!userAfter && list[replyIdx]?.text.endsWith("*Stopped.*")) {
    chat.pendingResume = chat.pendingWake = undefined;
    for (const item of items ?? []) if (item.line) list.push(item.line);
    return;
  }
  const nextThinking = [...list].reverse().find((m) => m.status === "thinking");
  if (nextThinking) {
    // another reply is still thinking in this chat: hand off any items waiting on this reply and keep pendingResume/pendingWake until it finishes
    const forward = userAfter ? items?.filter((l) => !l.carry) : items;
    if (forward?.length) later.set(nextThinking.id, [...forward, ...(later.get(nextThinking.id) ?? [])]);
    return;
  }
  const pendingResume = chat.pendingResume;
  const pendingWake = chat.pendingWake;
  if (!items?.length && !pendingResume && !pendingWake) return;
  const now = Date.now();
  const lines = (items ?? []).flatMap((l) => (l.line ? [l.line] : []));
  if (lines.length) list.push(...lines.map((line, i) => ({ ...line, at: now + i })));
  // the resumes, carries or wake held back behind this reply start, as one turn, after its lines are in the chat; the caller saves and pumps
  const itemResumes = (items ?? []).flatMap((l) => (l.resume ? [l.resume] : []));
  const carries = userAfter ? [] : (items ?? []).flatMap((l) => (l.carry ? [l.carry] : []));
  const inMem = itemResumes.join("\n\n");
  const texts = pendingResume
    ? !inMem || pendingResume === inMem || pendingResume.endsWith(`\n\n${inMem}`)
      ? [pendingResume]
      : [pendingResume, ...itemResumes]
    : itemResumes;
  const shouldWake = Boolean(pendingWake) || Boolean(items?.some((l) => l.wake));
  if (texts.length) {
    const joined = [...texts, ...carries.map((c) => c.text)].join("\n\n");
    if (resumeChat(username, conv, list, joined)) {
      chat.pendingResume = undefined;
      chat.pendingWake = undefined;
      void pump(username);
    } else {
      chat.pendingResume = joined;
      if (shouldWake) chat.pendingWake = true;
    }
  } else if (carries.length) {
    const lastCarry = carries[carries.length - 1]!;
    carryOn(conv, list, { text: carries.map((c) => c.text).join("\n\n") }, lastCarry.go);
    chat.pendingWake = undefined;
    void pump(username);
  } else if (shouldWake) {
    if (wake(username, conv, list)) {
      chat.pendingWake = undefined;
      void pump(username);
    } else if (lastInstruction(list)?.woke) {
      // already woke once without a user message in between: don't keep a stale pendingWake loop
      chat.pendingWake = undefined;
    } else {
      chat.pendingWake = true;
    }
  }
}

/* ---- what the reply asks to do on the user's Mac (MacOpts.onAsk) ---- */

/** Unanswered this long = no. */
export const APPROVAL_MS = 10 * 60_000;
const MAX_APPROVALS = 200;
/** Time spent waiting on unanswered Mac approvals per active reply, so m.took excludes approval waits. */
const approvalWait = new Map<string, { since?: number; pausedMs: number }>();

function syncApprovalWait(turn: string, m: AssistantMessage, now = Date.now()): void {
  const waiting = m.approvals?.some((a) => a.status === "waiting") ?? false;
  const st = approvalWait.get(turn);
  if (waiting) {
    if (!st) approvalWait.set(turn, { since: now, pausedMs: 0 });
    else if (st.since === undefined) st.since = now;
  } else if (st?.since !== undefined) {
    st.pausedMs += Math.max(0, now - st.since);
    st.since = undefined;
  }
}

function takeApprovalWaitMs(turn: string, now = Date.now()): number {
  const st = approvalWait.get(turn);
  if (!st) return 0;
  approvalWait.delete(turn);
  return st.pausedMs + (st.since !== undefined ? Math.max(0, now - st.since) : 0);
}

/** Waiting approvals older than maxAge become expired; true when one did. */
function expireApprovals(m: AssistantMessage, maxAge = APPROVAL_MS, now = Date.now()): boolean {
  let changed = false;
  for (const a of m.approvals ?? []) if (a.status === "waiting" && now - a.at >= maxAge) {
    a.status = "expired";
    changed = true;
  }
  return changed;
}

/** A question from Claude Code in plain words; the exact command or path goes beside it. */
export function approvalSummary(ask: Pick<MacAsk, "tool" | "description" | "reason">): string {
  const said = ask.description.replace(/\s+/g, " ").trim();
  switch (ask.tool) {
    case "Bash":
      return said ? `Run a command: ${said}` : "Run a command on the Mac";
    case "Write":
      return "Create or replace a file";
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit":
      return "Change a file";
    case "Read":
    case "Glob":
    case "Grep":
      return "Read files outside the assistant's folder";
    case "WebFetch":
    case "WebSearch":
      return "Use the web";
    default:
      return `Use ${ask.tool}`;
  }
}

/**
 * The reply's approval for one ask: recorded the first time it comes (waiting), then its answer. A reply that's no
 * longer running, or one with too many unanswered asks, gets a no.
 */
export function approvalFor(username: string, turn: string, ask: MacAsk): MacAskStatus {
  const m = messageOf(username, turn);
  if (m?.status !== "thinking") return "denied";
  if (readWorkPrefs(username).macPermissions === "allow") {
    const existing = m.approvals?.find((x) => x.id === ask.id);
    if (existing?.status === "waiting") {
      existing.status = "allowed";
      syncApprovalWait(turn, m);
      save(username);
      tell(username, turn);
    }
    return "allowed";
  }
  const list = (m.approvals ??= []);
  let a = list.find((x) => x.id === ask.id);
  if (!a) {
    expireApprovals(m);
    if (list.filter((q) => q.status === "waiting").length >= MAX_APPROVALS) return "denied";
    a = { id: ask.id, tool: ask.tool, summary: approvalSummary(ask), detail: ask.detail, at: Date.now(), status: "waiting" };
    list.push(a);
    syncApprovalWait(turn, m);
    save(username);
    tell(username, turn);
    attend(username, turn, "asks", `Needs approval · ${a.summary}`);
  } else if (expireApprovals(m)) {
    syncApprovalWait(turn, m);
    save(username);
    tell(username, turn);
  }
  return a.status;
}

/** The user's answer to one of their own replies' approvals, in whatever chat; null when there is no such approval. */
export function answerApproval(username: string, id: string, allow: boolean): AssistantApproval | null {
  const all = everyChat(load(username)).flat();
  // the Mac's ask ids are Claude's own tool-call ids: a waiting one first, should one ever repeat
  for (const m of [...all.filter((x) => x.approvals?.some((a) => a.id === id && a.status === "waiting")), ...all]) {
    const a = m.approvals?.find((x) => x.id === id);
    if (!a) continue;
    if (expireApprovals(m) || a.status === "waiting") {
      if (a.status === "waiting") a.status = allow ? "allowed" : "denied";
      syncApprovalWait(m.id, m);
      save(username);
    }
    return a;
  }
  return null;
}

/** The app's own path only: relative, inside this app, no scheme, host or whitespace. */
export function appPath(p: string): string | null {
  return /^\/(?!\/)[A-Za-z0-9/_.~%-]*(\?[A-Za-z0-9_=&.%-]*)?$/.test(p) ? p : null;
}

/** The assistant's navigate tool: records the page for the dock to open. `turn` is the reply that asked: the page opens in its chat. */
export async function navigateTo(username: string, p: string, turn?: string): Promise<string> {
  const to = appPath(p);
  if (!to) throw new Error("navigate takes a relative path in this app, such as /workshop or /settings/connectors");
  const conv = load(username);
  conv.navigate = to;
  conv.navigateChat = (turn && chatOfTurn(username, turn)) || undefined;
  save(username);
  tell(username);
  return to;
}

/** The assistant's ask_secret tool: a pending request for one key, shown as a secure box. Never takes a value. */
export async function askSecret(username: string, env: MyKeyEnv, why: string, turn?: string): Promise<void> {
  load(username).pending = { env, why, at: Date.now(), ...(turn ? { turn } : {}) };
  save(username);
  tell(username, turn);
  if (turn) attend(username, turn, "asks", `Needs the ${MY_KEYS.find((k) => k.env === env)?.name ?? env} key`);
}

/* ---- the turn ---- */


/**
 * The account's own AI only: the workspace's providers (the owner's own logins) answer the assistant for an admin alone.
 * `ai`: one chosen AI (a scheduled task's), null when that one can't run.
 */
export const routeOf = (username: string, admin: boolean, ai?: Selection): Route | null => {
  const r = ai ? routeForInstance(username, admin, JOB, ai) : routeFor(username, admin, JOB);
  if (ai && r?.instance.id !== ai.instance) return null;
  return r && (admin || r.scope !== "workspace") ? r : null;
};

const providerOf = (route: Route | null): AssistantProvider => (!route ? "none" : route.instance.driver === "claude" ? "claude" : "other");

/** The AI identity recorded on an assistant reply so model swaps show inline in the chat. */
const aiOf = (r: Route): AssistantMessageAi => ({
  instance: r.instance.id,
  driver: r.instance.driver,
  model: r.selection.model,
  ...(r.instance.name ? { name: r.instance.name } : {}),
});
/** Every Mac CLI/ACP driver that connects to Creator Toolset's MCP server (under a job token); Muse Code has no MCP yet. */
const TOOL_DRIVERS: string[] = ["claude", "codex", "gemini", "grok", "antigravity", "opencode", "cursor", "pi", "acp"];
export const hasTools = (route: Route | null) => !!route && TOOL_DRIVERS.includes(route.instance.driver);

type Cut = NonNullable<AssistantMedia["cut"]>;

/** Parse an edit id (and optional variant) from a cut card's `/editor/<id>/<variant>` link. */
function cutEdit(cut: Cut, meta?: ReturnType<typeof readMetaSync>): { editId: string; variant?: string } | null {
  const m = cut.editor ? /^\/editor\/([^/?#]+)(?:\/([^/?#]+))?/.exec(cut.editor) : null;
  if (m) return { editId: decodeURIComponent(m[1]!), ...(m[2] ? { variant: decodeURIComponent(m[2]) } : {}) };
  const draft = meta?.versions.find((v) => v.n === cut.n)?.draft;
  return draft ? { editId: draft.edit, variant: draft.name } : null;
}

/** True while an edit (or this variant of it) has queued or running jobs in SQLite; `making`: only jobs that make a cut (a check of one does not). */
function editBusy(editId: string, variant?: string, making = false): boolean {
  try {
    const db = libraryDb();
    const skip = making ? " AND kind != 'critique'" : "";
    if (variant) {
      return !!db
        .prepare(`SELECT 1 FROM edit_jobs WHERE edit_id = ? AND state IN ('queued', 'running') AND (version_id = ? OR version_id = ?)${skip} LIMIT 1`)
        .get(editId, `${editId}:`, `${editId}:${variant}`);
    }
    return !!db.prepare(`SELECT 1 FROM edit_jobs WHERE edit_id = ? AND state IN ('queued', 'running')${skip} LIMIT 1`).get(editId);
  } catch {
    return false;
  }
}

/** True when a running work card in a later message belongs to this edit (and not solely to another variant's review card). */
function workForCut(w: AssistantWork, editId: string, variant?: string): boolean {
  if (w.status !== "running" || !(cardOf(w.id, `edit:${editId}`) || cardOf(w.id, `cut:${editId}`))) return false;
  // a check of the cut (editor-agent.ts `:critique` card) makes no new version
  if (/:critique(?::|$)/.test(w.id)) return false;
  const rev = /^(?:edit:[^:]+:review|cut:[^:]+):(.+)$/.exec(w.id);
  return !rev || !variant || rev[1] === variant;
}

/**
 * Computes live state (`replaced`, `updating`, `rejected`, `changes`, `approved`, `removed`) on every ready cut card
 * without mutating the stored chat messages. Reads Review metadata and edit_jobs lazily and memoizes per call.
 */
export function enrichMessages(stored: AssistantMessage[], latestByAsset?: ReadonlyMap<string, number>): AssistantMessage[] {
  // a card's resume text is the chat's own (workEnded), never the page's
  // Recovery evidence can name files or commands. Only the human-readable milestone is a chat step.
  const messages = stored.map(({ checkpoint: _checkpoint, runner: _runner, production: _production, ...m }) =>
    m.work?.some((w) => w.resume !== undefined) ? { ...m, work: m.work.map(({ resume: _resume, ...w }) => w) } : m);
  for (const m of messages) if (m.status === "thinking" && waitingForRelay(m.id)) {
    const refusal = refusedDelivery(m.id);
    m.wait = { for: "computer", text: refusal
      ? `Your computer saved the answer. Delivery failed (HTTP ${refusal}). Reopen Creator Toolset on that computer to retry.`
      : "Waiting for your computer to reconnect" };
  }
  if (!messages.some((m) => m.media?.some((v) => v.cut))) return messages;
  const metas = new Map<string, ReturnType<typeof readMetaSync>>();
  const metaOf = (asset: string) => {
    if (!metas.has(asset)) metas.set(asset, readMetaSync(asset));
    return metas.get(asset) ?? null;
  };
  const commentLists = new Map<string, ReturnType<typeof readCommentsSync>>();
  const commentsOf = (asset: string) => {
    if (!commentLists.has(asset)) commentLists.set(asset, readCommentsSync(asset));
    return commentLists.get(asset)!;
  };
  const busyMap = new Map<string, boolean>();
  const busyOf = (editId: string, variant?: string) => {
    const key = `${editId}:${variant ?? ""}`;
    if (!busyMap.has(key)) busyMap.set(key, editBusy(editId, variant, true));
    return busyMap.get(key)!;
  };
  const drafts = new Map<string, ReturnType<typeof readDraft>>();
  const draftOf = (editId: string, variant: string) => {
    const key = `${editId}:${variant}`;
    if (!drafts.has(key)) {
      try {
        drafts.set(key, readDraft(editId, variant));
      } catch {
        drafts.set(key, null);
      }
    }
    return drafts.get(key) ?? null;
  };
  // highest version number seen in this chat per Review asset
  const chatLatest = new Map<string, number>(latestByAsset);
  for (const m of messages) {
    for (const v of m.media ?? []) {
      if (v.cut) chatLatest.set(v.cut.asset, Math.max(chatLatest.get(v.cut.asset) ?? 0, v.cut.n));
    }
  }
  return messages.map((m, i) => {
    if (!m.media?.some((v) => v.cut)) return m;
    const after = messages.slice(i + 1);
    const media = m.media.map((v) => {
      if (!v.cut) return v;
      const cut = v.cut;
      const meta = metaOf(cut.asset);
      const ed = cutEdit(cut, meta);
      const metaLatest = meta ? Math.max(0, ...meta.versions.filter((x) => !x.removed).map((x) => x.n)) : 0;
      const latest = Math.max(metaLatest, chatLatest.get(cut.asset) ?? 0);
      const updating = !!ed && (busyOf(ed.editId, ed.variant) || after.some((x) => x.work?.some((w) => workForCut(w, ed.editId, ed.variant))));
      let patch: Partial<Pick<Cut, "state" | "latest" | "rejected">> | null = null;
      const removed = Boolean(meta?.deletedAt || (!meta && UUID.test(cut.asset)));
      if (removed) {
        patch = { state: "removed" };
      } else if (latest > cut.n) {
        patch = { state: "replaced", latest };
      } else if (updating || meta?.approval?.status === "in_progress") {
        patch = { state: "updating", ...(meta?.approval?.status === "rejected" ? { rejected: true as const } : {}) };
      } else if (meta?.approval?.status === "rejected" || meta?.approval?.status === "changes" || meta?.approval?.status === "approved") {
        patch = { state: meta.approval.status as CutState };
      }
      const isCurrent = !removed && !(latest > cut.n);
      const reviewVersion = removed ? undefined : meta?.versions.find((x) => x.n === cut.n);
      const liveDraft = isCurrent && ed?.editId && ed.variant ? draftOf(ed.editId, ed.variant) : null;
      let liveSymbolic = cut.symbolic;
      if (liveDraft) {
        liveSymbolic = liveDraft.symbolic;
      } else if (reviewVersion) {
        liveSymbolic = reviewVersion.symbolic
          ? {
              ...(cut.symbolic ?? { manifestRef: "" }),
              ...reviewVersion.symbolic,
            }
          : undefined;
      }
      const pendingSame =
        liveSymbolic?.pendingRevision === cut.symbolic?.pendingRevision ||
        (liveSymbolic?.pendingRevision !== undefined &&
          cut.symbolic?.pendingRevision !== undefined &&
          liveSymbolic.pendingRevision.assetId === cut.symbolic.pendingRevision.assetId &&
          liveSymbolic.pendingRevision.queuedAt === cut.symbolic.pendingRevision.queuedAt &&
          liveSymbolic.pendingRevision.fromVersion === cut.symbolic.pendingRevision.fromVersion &&
          liveSymbolic.pendingRevision.commentIds.join(",") === cut.symbolic.pendingRevision.commentIds.join(","));
      const symbolicSame =
        liveSymbolic === cut.symbolic ||
        (liveSymbolic !== undefined &&
          cut.symbolic !== undefined &&
          liveSymbolic.materialized === cut.symbolic.materialized &&
          liveSymbolic.materializing === cut.symbolic.materializing &&
          liveSymbolic.generator === cut.symbolic.generator &&
          liveSymbolic.manifestRef === cut.symbolic.manifestRef &&
          liveSymbolic.editId === cut.symbolic.editId &&
          liveSymbolic.variant === cut.symbolic.variant &&
          pendingSame);
      const threads = removed ? [] : commentsOf(cut.asset).filter((c) => !c.parentId && c.version === cut.n);
      const commentPatch: Partial<Pick<Cut, "comments" | "openComments">> = threads.length
        ? { comments: threads.length, openComments: threads.filter((c) => !c.resolved).length }
        : {};
      const nextPatch = patch || threads.length ? { ...(patch ?? {}), ...commentPatch } : null;
      if (!nextPatch && symbolicSame) {
        if (!cut.state && cut.latest === undefined && !cut.rejected && cut.comments === undefined && cut.openComments === undefined) return v;
        const { state: _s, latest: _l, rejected: _r, comments: _c, openComments: _o, ...base } = cut;
        return { ...v, cut: base };
      }
      const { state: _s, latest: _l, rejected: _r, comments: _c, openComments: _o, symbolic: _sym, ...base } = cut;
      return {
        ...v,
        cut: {
          ...base,
          ...(nextPatch ?? {}),
          ...(liveSymbolic ? { symbolic: liveSymbolic } : {}),
        },
      };
    });
    return { ...m, media };
  });
}

function notifyCutChats(match: (cut: Cut) => boolean): void {
  for (const [username, conv] of getCache()) {
    if (everyChat(conv).some((list) => list.some((m) => m.media?.some((v) => v.cut && match(v.cut))))) tell(username);
  }
}

onEvent("review.approval", ({ asset }) => notifyCutChats((c) => c.asset === asset));
onEvent("review.comments", ({ asset }) => notifyCutChats((c) => c.asset === asset));
onEvent("review.version.added", ({ asset }) => notifyCutChats((c) => c.asset === asset));
onEvent("editor.changed", ({ edit }) => notifyCutChats((c) => cutEdit(c, readMetaSync(c.asset))?.editId === edit));

/**
 * The open chat's view (the dock), or with `chat` that chat's (GET /chats/:id): its messages, and the key box only when
 * a reply in it asked (the open view shows the box whoever asked, as before). A chat's view lists no earlier chats: GET /chats does.
 */
function view(username: string, admin: boolean, chat?: Chat): AssistantView {
  const conv = load(username);
  const ask = conv.pending && (!chat || !conv.pending.turn || chat.messages.some((m) => m.id === conv.pending!.turn)) ? conv.pending : undefined;
  const pending = ask ? MY_KEYS.find((k) => k.env === ask.env) : undefined;
  const c = chat ?? (conv as Chat);
  const own = c.ai && routeOf(username, admin, c.ai);
  const fallback = routeOf(username, admin);
  const route = own || fallback;
  const notes = noteSplit(username, c.messages);
  const messages = enrichMessages(c.messages.slice(-80));
  for (const m of messages) {
    if (m.status === "thinking" && canSteer(runsOf(username).get(m.id)?.signal) === false) m.canSteer = false;
  }
  const job = latestJob(c.messages);
  return {
    id: chat?.id ?? conv.id!,
    provider: providerOf(route),
    aiName: route?.instance.name ?? "",
    tools: hasTools(route),
    messages: messages.map((m) => m.steps?.some((s) => s !== stepLabel(s)) ? { ...m, steps: m.steps.map(stepLabel) } : m),
    ...(job?.resumable && !replyWorking(c) ? { resumable: job.reply.id } : {}),
    ...(notes.fresh.length || notes.told.length ? { openNotes: notes } : {}),
    // a chat made by POST /chats shows here once it has a message
    past: chat ? [] : (conv.past ?? []).filter((p) => p.messages.length).map((p) => ({ id: p.id, title: p.title ?? titleOf(p.messages), at: p.messages.at(-1)?.at ?? 0, count: p.messages.length, ...(working(p) ? { working: true as const } : {}), ...(isSettled(conv, p) ? { settled: true as const } : {}) })),
    pending: pending && ask ? { env: pending.env, name: pending.name, why: ask.why } : null,
    ...(isSnoozed(conv, chat ?? (conv as Chat)) ? { snoozed: (chat ?? conv).snooze!.until } : {}),
    ...((chat ?? conv).workspace ? { workspace: (chat ?? conv).workspace } : {}),
    // the chat's own AI while it can still run (one that can't: the chat is on the default again)
    ...(own ? { ai: c.ai } : {}),
    ...(fallback ? { defaultAi: fallback.selection } : {}),
    navigate: (!conv.navigateChat || conv.navigateChat === (chat?.id ?? conv.id) ? conv.navigate : undefined) ?? null,
    sendNow: true,
    videosLater: true,
    adds: true,
    chats: true,
  };
}

function replyWorking(c: Chat): boolean {
  return c.messages.some((m) => m.status === "thinking");
}
const cardRunning = (c: Chat) => c.messages.some((m) => m.work?.some((w) => w.status === "running"));
// a reply being written, or a card it started (an edit, an export) still running: the chat is not done yet
const working = (c: Chat) => replyWorking(c) || cardRunning(c);
const workingSince = (c: Chat): number | undefined => {
  const m = c.messages.find((x) => x.status === "thinking" || x.work?.some((w) => w.status === "running"));
  return m ? (m.started ?? m.at) : undefined;
};

/** A reply in the chat waits for the person: an Allow / Deny, a Yes / No card, or a key's box. */
function asking(conv: Conv, c: Chat, now = Date.now()): boolean {
  return (
    c.messages.some((m) => m.approvals?.some((a) => a.status === "waiting" && now - a.at < APPROVAL_MS) || m.confirms?.some((q) => q.status === "waiting")) ||
    (!!conv.pending?.turn && c.messages.some((m) => m.id === conv.pending!.turn))
  );
}

/** Every chat, the open one included, newest first (GET /chats). */
/** Settled and nothing new since: no newer message, no reply at work, nothing it asks. Every device folds it away. */
/** Its newest reply ended after the person last sent or looked: finished (or failed) and not seen yet. A chat from before
 *  `seen` was kept, or a scheduled task's run nobody sent, is never unread. */
function unread(c: Chat): boolean {
  if (c.seen === undefined || working(c)) return false;
  const m = [...c.messages].reverse().find((x) => x.role === "assistant");
  return !!m && m.status !== "thinking" && (m.started ?? m.at) + (m.took ?? 0) > c.seen;
}

const isSettled = (conv: Conv, c: Chat) => c.settled !== undefined && (c.messages.at(-1)?.at ?? 0) <= c.settled && !replyWorking(c) && !asking(conv, c);
/**
 * Put away and still away: its time has not come, nothing in it asks the person, and no reply in it failed since.
 * A reply that ends well does not bring it back (a scheduled task posts in its chat on every run); the person's own
 * message does (sendTurn takes the snooze away).
 */
const isSnoozed = (conv: Conv, c: Chat, now = Date.now()) =>
  !!c.snooze && c.snooze.until > now && !asking(conv, c, now) && !c.messages.some((m) => m.role === "assistant" && m.status === "error" && (m.started ?? m.at) + (m.took ?? 0) > c.snooze!.at);
/** What a chat last made or opened: its newest card. */
const onOf = (c: Chat) => {
  for (let i = c.messages.length - 1; i >= 0; i--) {
    const w = c.messages[i]!.work?.at(-1);
    if (w) return { kind: w.kind, title: w.title };
  }
  return undefined;
};

function chatList(username: string): AssistantChat[] {
  const conv = load(username);
  const all: Chat[] = [{ id: conv.id!, ...kept(conv), messages: conv.messages }, ...(conv.past ?? [])];
  return all
    .map((c) => {
      const line = ([...c.messages].reverse().find((m) => !m.internal && !m.woke && m.text.trim())?.text ?? "").replace(/\s+/g, " ").trim();
      const isWorking = working(c);
      const since = isWorking ? workingSince(c) : undefined;
      return {
        id: c.id,
        title: c.title ?? titleOf(c.messages),
        at: c.messages.at(-1)?.at ?? c.made ?? 0,
        last: line.length > 140 ? `${line.slice(0, 139)}…` : line,
        count: c.messages.length,
        ...(c.id === conv.id ? { open: true as const } : {}),
        ...(isWorking ? { working: true as const, ...(!replyWorking(c) ? { processing: true as const } : {}), ...(since !== undefined ? { workingSince: since } : {}) } : {}),
        ...(asking(conv, c) ? { asks: true as const } : {}),
        ...(unread(c) ? { unread: true as const } : {}),
        ...(isSettled(conv, c) ? { settled: true as const } : {}),
        ...(c.pinned ? { pinned: c.pinned } : {}),
        ...(isSnoozed(conv, c) ? { snoozed: c.snooze!.until } : c.snooze ? { woke: true as const } : {}),
        ...(lastWorkMessage(c.messages)?.limit ? { limited: true as const } : {}),
        ...(onOf(c) ? { on: onOf(c) } : {}),
        ...(c.workspace ? { workspace: c.workspace } : {}),
        ...(c.ai ? { ai: c.ai } : {}),
      };
    })
    .sort((a, b) => b.at - a.at);
}

/**
 * Every chat with the workspace it is in. A chat from before chats had one is the first brand's (projectOf, the rule
 * old edits are filed by), written down the first time the list is read, so its tools and its mark agree from then on.
 */
async function chatsOf(u: SessionUser): Promise<AssistantChat[]> {
  const of = await projectOf(u).catch(() => null);
  if (of) {
    const conv = load(u.username);
    const old = [conv as Chat, ...(conv.past ?? [])].filter((c) => c.messages.length && !c.workspace);
    for (const c of old) c.workspace = of();
    if (old.length) save(u.username);
  }
  // an account with no workspace left (a member whose team's were taken away) has chats in none
  return chatList(u.username).map((c) => ({ ...c, workspace: of?.(c.workspace) }));
}

const chatWithTurn = (username: string, turn: string): Chat | undefined => {
  const conv = load(username);
  return [conv as Chat, ...(conv.past ?? [])].find((c) => c.messages.some((m) => m.id === turn));
};

/**
 * The workspace a chat works in now: the one it keeps, while its account owns it or is given it. One taken away since
 * (a member's, by the team's owner) is not the chat's any more: it works in what workspaceOf gives instead (their own
 * first brand, or none), written down, so the chat's mark, its tools and what its replies are told agree. Whatever
 * runs a reply's tools or tells it of its workspace reads it here. None for a chat that keeps none.
 */
async function workspaceNow(username: string, find: () => Chat | null | undefined): Promise<string | undefined> {
  const stored = find()?.workspace;
  if (!stored) return undefined;
  const ws = await workspaceOf(username, stored);
  // found again: a New chat meanwhile swaps what the open chat is
  const chat = find();
  if (ws !== stored && chat?.workspace === stored) {
    chat.workspace = ws;
    save(username);
    tell(username);
  }
  return ws;
}

/** The workspace of the chat a reply is written in, as it is now (above), for its tools (mcp.ts) and what it is told; none for a reply that is not in a chat. */
export const workspaceOfTurn = async (username: string, turn: string | null): Promise<string | undefined> =>
  turn ? workspaceNow(username, () => chatWithTurn(username, turn)) : undefined;

/** A fallback or resumed turn can be running on a different computer from the one that started the chat. */
export const computerOfTurn = (username: string, turn: string | null): string | undefined =>
  turn ? messageOf(username, turn)?.runner?.computer : undefined;

/** Active turn AI overrides (e.g. a scheduled task continuing an existing chat with a different AI), by reply id. */
const runAi = new Map<string, Selection | undefined>();

/** The AI picked for the chat a reply is written in, for its tools (mcp.ts) and scheduled tasks (automations.ts). */
export const aiOfTurn = (username: string, turn: string | null): Selection | undefined =>
  turn ? (runAi.has(turn) ? runAi.get(turn) : chatWithTurn(username, turn)?.ai) : undefined;

// a reply that switches workspace (workshop_set_project) takes its chat along: its next tools work there
onChatMoves((username, turn, id) => {
  const chat = chatWithTurn(username, turn);
  if (!chat || chat.workspace === id) return;
  chat.workspace = id;
  save(username);
  tell(username);
});

/** What a reply asked before a tool deleted or sent something, and how it was answered. */
const asked = (m: AssistantMessage) =>
  (m.confirms ?? []).map((q) => `[asked: "${q.question}" → ${q.status === "waiting" ? "not answered yet" : q.status === "no" ? "the user said no" : q.status === "done" ? `yes, done${q.result ? `: ${q.result}` : ""}` : `yes, but it failed: ${q.result ?? ""}`}]`);

/** What a reply started or opened, with its page, so "show me" a few messages later has somewhere to go. */
const cards = (m: AssistantMessage) => (m.work ?? []).map((w) => `[${w.status === "running" ? "started" : w.status === "failed" ? "failed" : w.status === "stopped" ? "stopped" : "made"}: ${w.title} → ${w.href}]`);

/** A cut's live status in words for the AI prompt, so it sees what the user rejected, what is updating, what has feedback, and what is still active. */
const cutStatus = (cut: Cut): string => {
  const base =
    cut.state === "replaced" ? `replaced by Draft ${cut.latest}`
    : cut.state === "updating" ? `${cut.rejected ? "rejected, " : ""}making Draft ${cut.n + 1}`
    : cut.state === "rejected" ? "rejected"
    : cut.state === "changes" ? "changes requested"
    : cut.state === "approved" ? "approved"
    : cut.state === "removed" ? "in trash"
    : "awaiting review";
  if (!cut.comments) return base;
  const open = cut.openComments ?? cut.comments;
  const notes = open > 0
    ? `${open} open comment${open === 1 ? "" : "s"}`
    : `${cut.comments} resolved comment${cut.comments === 1 ? "" : "s"}`;
  return `${base}, ${notes}`;
};

const openingMark = (v: AssistantMedia) => {
  const o = v.opening!;
  return o.timeline ? JSON.stringify({ ...o.timeline, playback_s: [o.start, o.end] }) : `${o.versionId ?? v.src}, ${o.start}–${o.end}s`;
};
/** Ready cuts shown on an earlier message, with their live Review/Editor state. */
const cuts = (m: AssistantMessage) =>
  (m.media ?? []).flatMap((v) => v.opening
    ? [`[opening ${JSON.stringify(v.title)}: ${openingMark(v)}]`]
    : (v.cut ? [`[cut: ${v.title} → ${v.href} (${cutStatus(v.cut)})]`] : []));

/** An earlier message's pictures: where the Mac's folder keeps them, or that they are not with this turn (names only). */
const pictures = (username: string, m: AssistantMessage, folder: boolean): string => {
  const n = m.images?.length ?? 0;
  if (!n) return "";
  const word = n === 1 ? "1 picture" : `${n} pictures`;
  // a reply's own (show_picture): in the chat, never in the Mac's folder
  if (m.role === "assistant") return `[showed ${word} in the chat: ${m.images!.map((im) => im.name).join(", ")}]`;
  return folder ? `[${word} in attached/${m.id.slice(0, 8)}/: ${folderPictures(username, m).map((p) => path.basename(p.path)).join(", ")}]` : `[${word}, not with this turn: ${m.images!.map((im) => im.name).join(", ")}]`;
};

/** Put the actual relay filenames and file ids beside the words that refer to them.
 * Resolve pictures by stored id so a missing earlier picture never shifts the association. */
function promptWords(username: string, m: AssistantMessage, folder: boolean, newest = false) {
  if (m.openingChoice?.opening) return `${m.text} [selected opening ${openingMark(m.openingChoice)}]`;
  if (!m.inline?.length) return m.text;
  const pictures = folder && m.images?.length ? folderPictures(username, m) : [];
  return inlineParts(m.text, m.inline).map((part) => {
    if (typeof part === "string") return part;
    const { kind, index } = part;
    switch (kind) {
      case "images": {
        const im = m.images?.[index];
        const path = pictures.find((p) => p.id === im?.id)?.path;
        return path ? `[Image: ${path}]` : `[Image ${index + 1}: ${im?.name ?? "missing"}]`;
      }
      case "pasted": {
        const name = m.pasted?.[index] ?? "";
        return newest ? `[File: ${pastedName(name, index, m.id)}]` : `[File ${index + 1}: ${name}]`;
      }
      case "files": return `[File: ${m.files?.[index]?.name}, file id ${m.files?.[index]?.id}]`;
      case "localFiles": return `[File: ${JSON.stringify(m.localFiles?.[index])}]`;
      case "folders": return `[Folder: ${JSON.stringify(m.folders?.[index])}]`;
      case "clips": {
        const k = m.clips?.[index];
        return k ? `[library clip: ${k.title}, version_id ${k.versionId}]` : "";
      }
      case "refs": {
        const r = m.refs?.[index];
        return r ? refMarks([r])[0]! : "";
      }
    }
  }).join("");
}

/** An earlier message's attachments: its pictures (where they are, or names only), pastes, videos and folders. */
const marks = (username: string, m: AssistantMessage, folder: boolean) =>
  [...cards(m), ...cuts(m), ...asked(m), pictures(username, m, folder), ...(m.pasted ?? []).map((n) => `[pasted: ${n}]`), ...(m.files ?? []).map((f) => `[video: ${f.name}, file id ${f.id}]`), ...(m.folders ?? []).map((p) => `[folder: ${p}]`), ...(m.localFiles ?? []).map((p) => `[video on their computer: ${p}]`), ...(m.clips ?? []).map((k) => `[library clip: ${k.title}, version_id ${k.versionId}]`), ...refMarks(m.refs ?? [])].filter(Boolean).join(" ");

/** What came with the newest message, as facts: its files in the folder, the page it was sent from, what was highlighted. */
function newestFacts(input: TurnInput, msgId: string, hasReadTool = true): string[] {
  const out: string[] = [];
  const n = input.images.length;
  if (n) {
    const readHint = hasReadTool ? " (the Read tool shows a picture)" : "";
    out.push(`The user attached ${n === 1 ? "a picture" : `${n} pictures`}: ${input.images.map((im, i) => picturePath(msgId, im.name, i, IMAGE_EXT[im.type])).join(", ")}${readHint}.`);
  }
  for (const f of input.files) out.push(`The user attached ${f.mime.startsWith("audio/") ? "a recording" : "a video"}: "${f.name}" (${(f.size / 1048576).toFixed(f.size < 10485760 ? 1 : 0)} MB), file id ${f.id}.`);
  for (const f of input.uploading ?? [])
    out.push(`The user attached a video still uploading from their phone: "${f.name}", file id ${f.id}. Go on with it now: use_file waits for it (and says when to call again), and a tool whose description says it takes videos still uploading takes it at once. Never wait for it yourself or ask the user to.`);
  for (const p of input.paths) out.push(`The user dropped a folder from their computer: ${JSON.stringify(p)} (its path there).`);
  for (const p of input.local) out.push(`The user dropped a file from their computer: ${JSON.stringify(p)} (its path there). use_file takes it by this path and the app sends it itself: never copy, upload or inspect it with a shell command.`);
  if (input.clips.length) out.push(clipsSaid(input.clips));
  if (input.refs.length) out.push(refsSaid(input.refs));
  if (input.note) out.push(input.note);
  for (const [i, p] of input.pasted.entries()) out.push(`The user pasted "${p.name}" (${p.text.length.toLocaleString("en-US")} characters), in ${pastedName(p.name, i, input.pasteSource ?? msgId)}.`);
  const c = input.context;
  if (c) {
    out.push(`The user is on ${c.path}${c.title ? ` (page title: ${c.title})` : ""}.${c.visible ? ` On screen: ${c.visible}` : ""}`);
    if (c.selection) out.push(`They highlighted this on the page: «${c.selection}»`);
  }
  return out;
}

/** Dynamic live clock line kept at the tail of the user turn (never in the static prompt prefix) so prompt caching hits. */
function clockLine(context?: AssistantContext): string | null {
  if (!context?.timezone) return null;
  const now = new Intl.DateTimeFormat("en-GB", { timeZone: context.timezone, weekday: "long", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).format(new Date());
  return `The user's time zone is ${context.timezone}; there it is ${now}.`;
}

/** The answers under the fit question (fitLine): the last one turns the question off (POST /turn). */
const FIT_NEW = "New workspace";
const FIT_OFF = "Don't ask again";
/** Told to the reply that answers "Don't ask again". */
const FIT_OFF_SAID = "That answer turned the question off (Settings, General has the switch): carry on in the open workspace.";
/** Asked when footage comes with a message and askFit is on (work-prefs; Settings, General). */
export const fitLine = (project: string) =>
  `The workspace open in the app is ${JSON.stringify(project)}. If the footage clearly doesn't belong there (by its file names, what the user said and, once read, what is said in it), say so in one line and offer_choices "${FIT_NEW}" / ${JSON.stringify(`Keep it in ${project}`)} / "${FIT_OFF}" ("${FIT_OFF}" turns this question off by itself).`;

/**
 * Told with every message sent while a project is open: which one, and its id. The tools that take a project use the
 * app's current one when they get none, and that may be another by the time a tool runs (the project is the account's,
 * not the chat's: picked for a new chat, it is picked for every chat).
 */
export const projectLine = (project: { id: string; name: string }) =>
  `The user's current workspace is ${JSON.stringify(project.name.replace(/\s+/g, " ").trim().slice(0, 60))} (id ${project.id}). Work in it unless they name another: give this id to a tool that takes a workspace (the API calls it a project).`;

/**
 * The user's own open comments on the newest version of the Review videos this chat made (newest first, still in play),
 * word for word. A message about something else never leaves them undone: a comment is only counted in the chat's cut
 * marks, and a reply that only did what the message named made a draft that ignored them. A video a reply only showed
 * (cut.shown) is another chat's work: its comments stay there.
 */
function ownOpenNotes(username: string, messages: AssistantMessage[]) {
  const assets = [...new Set(messages.flatMap((m) => (m.media ?? []).flatMap((v) => (v.cut && !v.cut.shown ? [v.cut.asset] : []))).reverse())];
  const out: Array<{ asset: string; name: string; n: number; own: ReturnType<typeof readCommentsSync> }> = [];
  let lines = 0;
  for (const asset of assets) {
    const meta = readMetaSync(asset);
    if (!meta || meta.deletedAt) continue;
    // an approved or rejected video is settled and its older comments rest; one written after that is a new instruction
    // (four written on an approved video minutes before a message never reached the AI with it)
    const settled = meta.approval?.status === "rejected" || meta.approval?.status === "approved" ? (meta.approval.at ?? Infinity) : 0;
    const kept = new Set(meta.versions.filter((x) => !x.removed).map((x) => x.n));
    const n = Math.max(0, ...kept);
    // a note left open on an earlier draft is still one to do: nobody did it
    const own = readCommentsSync(asset).filter((c) => kept.has(c.version) && !c.parentId && !c.resolved && c.user === username && !c.ai && c.text.trim() && c.createdAt > settled).slice(0, 20);
    if (!own.length) continue;
    out.push({ asset, name: meta.name, n, own });
    if ((lines += 1 + own.length) >= 60) break;
  }
  return out;
}

/**
 * Those comments by whether a message of the person's took them to the AI yet (AssistantMessage.notes): `fresh` none did,
 * or the comment was edited since; `told` one did. A comment goes once (owner, 2026-12-10): the box's tick counts the
 * fresh ones, and sendTurn stamps them on the message that takes them.
 */
function noteSplit(username: string, messages: AssistantMessage[]) {
  // shortcut: ownOpenNotes keeps 20 comments a video, so a 21st open one is never sent; split before that cap when someone has that many
  const at = new Map<string, number>();
  // a message whose reply failed took nothing to the AI: its comments are still to send
  messages.forEach((m, i) => {
    if (messages[i + 1]?.status !== "error") for (const id of m.notes ?? []) at.set(id, m.at);
  });
  const fresh: string[] = [];
  const told: string[] = [];
  for (const v of ownOpenNotes(username, messages)) for (const c of v.own) (at.has(c.id) && at.get(c.id)! >= (c.editedAt ?? 0) ? told : fresh).push(c.id);
  return { fresh, told };
}

/**
 * A typed message's stamp (sendTurn): the comments it takes to the AI (`notes`: the fresh ones, with `allComments` the
 * told ones again; empty when there are none), or that it held fresh ones back (`noComments`, only when there were any).
 * Every typed message has one, so promptFor tells the person's last message from one the app sent for them.
 */
export function noteStamp(username: string, messages: AssistantMessage[], want: { noComments?: true; allComments?: true }): Pick<AssistantMessage, "notes" | "noComments"> {
  const { fresh, told } = noteSplit(username, messages);
  if (want.noComments) return fresh.length ? { noComments: true } : { notes: [] };
  return { notes: [...fresh, ...(want.allComments ? told : [])] };
}

/** The comments the person's last own message took (`only`), as a turn is told them, and one line for the others still open. */
export function openNotes(username: string, messages: AssistantMessage[], only: ReadonlySet<string>): string {
  let earlier = 0;
  const out = ownOpenNotes(username, messages).flatMap(({ asset, name, n, own: every }) => {
    const own = every.filter((c) => only.has(c.id));
    earlier += every.length - own.length;
    return !own.length ? [] : [
    `- Draft ${n} of ${JSON.stringify(name)} (/review/${asset}?v=${n}):`,
    ...own.map((c) => {
      const at = typeof c.t === "number" && Number.isFinite(c.t) ? `at ${Math.floor(c.t / 60)}:${String(Math.floor(c.t % 60)).padStart(2, "0")}: ` : "";
      return `  - ${c.id}${c.version === n ? "" : ` (left open on Draft ${c.version}, at its time there)`}, ${at}${JSON.stringify(c.text.trim())}`;
    }),
    ];
  });
  // not said again word for word, and not forgotten: a draft that ignored the open ones was the bug this section fixed
  const rest = earlier ? `${earlier} more of the user's Review comments on this chat's videos are still open and not repeated here (given earlier in this chat, or not sent yet): get_review lists them, and they still apply to that video's next draft unless the user says otherwise.` : "";
  if (!out.length) return rest;
  return [`The user's open comments in Review on the videos this chat made: on the newest draft, or left open on an earlier one and never done. They are the user's instructions for that video's next draft, as much as the messages: whenever you change one of these videos, do its comments too (get_review shows each one's frame and drawing), resolve_comment each one you did, and say which you left and why.\n${out.join("\n")}`, rest].filter(Boolean).join("\n");
}

/** The most a prompt says of what the user wrote before its window. */
const SAID_BEFORE_MAX = 6000;

/**
 * What the user wrote in the part of the chat a prompt no longer shows, in their own words, oldest first. The window
 * (HISTORY) fills with the app's own "Draft N is in Review" lines in a chat that makes several videos: one of eight
 * showed 6 of the user's 31 messages, and a new session never read the rest with chat_history.
 */
function saidBefore(username: string, older: AssistantMessage[], folder: boolean): string {
  const said = older.filter((m) => m.role === "user" && !m.internal && !m.task && (m.text.trim() || m.inline?.length)).map((m) => `- ${promptWords(username, m, folder).trim().replace(/\s+/g, " ").slice(0, 500)}`);
  let size = 0;
  const kept = said.reverse().filter((l) => (size += l.length + 1) <= SAID_BEFORE_MAX).reverse();
  return kept.length ? `What the user wrote earlier in this chat, oldest first (the replies are not shown). It is background, not a request: do not answer or redo any of it now. What they asked for, decided and ruled out there still holds, unless a later message of theirs changed it:\n${kept.join("\n")}` : "";
}

const STANDS: Record<string, string> = { approved: "approved", changes: "sent back for changes", in_progress: "being made" };

/**
 * Where each video this chat made stands now, one line each, when it made more than one. The window shows only the
 * latest few, and a video the user turned down has to stay out: a new session listed all eight episodes again, two of
 * them rejected days before, and the user rejected one a second time.
 */
function videosNow(messages: AssistantMessage[]): string {
  const assets = [...new Set(messages.flatMap((m) => (m.media ?? []).flatMap((v) => (v.cut && !v.cut.shown ? [v.cut.asset] : []))))].slice(-30);
  let rejected = false;
  const lines = assets.flatMap((asset) => {
    const meta = readMetaSync(asset);
    if (!meta || meta.deletedAt) return [];
    const at = `- ${JSON.stringify(meta.name)} (/review/${asset})`;
    const status = meta.approval?.status ?? "";
    if (status === "rejected") {
      rejected = true;
      return [`${at}: rejected`];
    }
    const kept = meta.versions.filter((x) => !x.removed).map((x) => x.n);
    const open = readCommentsSync(asset).filter((c) => kept.includes(c.version) && !c.parentId && !c.resolved && !c.ai && c.text.trim()).length;
    return [`${at}: Draft ${Math.max(0, ...kept)}, ${STANDS[status] ?? "waiting for the user's review"}${open ? `, ${open} open comment${open === 1 ? "" : "s"}` : ""}`];
  });
  if (lines.length < 2) return "";
  const out = rejected ? "\nA rejected video is out: the user turned it down. Never make a new draft of it, bring its parts back into another video, or count it among their videos, unless they ask for it by name." : "";
  const again = lines.some((l) => l.includes(", approved")) ? "\nAn approved video stays as it is. When the user asks for a change to one, set it to changes (review_set_approval) before you start, so Review says it is being reworked, and say in your reply that it will need their review again." : "";
  return `The videos this chat made, as they stand now:\n${lines.join("\n")}${out}${again}`;
}

/** The prompt: the recent messages, persisted working state, what came with the newest message, and the live clock at the dynamic tail. `all`: the whole chat, when `messages` is only what came after a kept session's last reply. */
export function promptFor(
  username: string,
  messages: AssistantMessage[],
  input?: TurnInput,
  folder = false,
  opts?: { ledger?: ChatLedger; hasReadTool?: boolean; historyTool?: boolean; all?: AssistantMessage[] },
): string {
  const newest = input ? [...messages].reverse().find((m) => m.role === "user") : undefined;
  const done = messages.filter((m) => m.status !== "thinking");
  const chatLatest = new Map<string, number>();
  for (const m of done) {
    for (const v of m.media ?? []) {
      if (v.cut) chatLatest.set(v.cut.asset, Math.max(chatLatest.get(v.cut.asset) ?? 0, v.cut.n));
    }
  }
  const lines = enrichMessages(done.slice(-HISTORY), chatLatest)
    .map((m) => `${m.role === "user" ? "User" : m.role === "note" ? "Note" : "Assistant"}: ${[promptWords(username, m, folder, m.id === newest?.id), m.error ? `[error: ${m.error}]` : "", m.id === newest?.id ? "" : marks(username, m, folder)].filter(Boolean).join(" ")}`);
  const working = ledgerBlock(opts?.ledger);
  const older = done.length - HISTORY;
  const earlier = opts?.historyTool && older > 0 ? `(${older} earlier message${older === 1 ? "" : "s"} of this chat are not shown: read them with chat_history (skip ${HISTORY}) when the request needs them.)` : "";
  const facts = input ? newestFacts(input, newest?.id ?? "", opts?.hasReadTool ?? true) : [];
  const clock = input ? clockLine(input.context) : null;
  // what the person's last typed message took, or held back (noteStamp; "Continue where you left off." after a limit, a
  // task's prompt and a wake carry no stamp): that holds for the turns the app sends after it too
  const asked = [...done].reverse().find((m) => m.role === "user" && (m.notes || m.noComments));
  const plain = asked?.noComments;
  // every video of the chat, not only the ones whose cards this prompt shows: a kept session's turn shows only what came
  // after its last reply, and a comment on any other video was dropped without a word
  const whole = (opts?.all ?? messages).filter((m) => m.status !== "thinking");
  const continuing = newest?.woke && !newest.resumeOf ? latestJob(whole) : undefined;
  const notes = openNotes(username, whole, new Set(plain ? [] : asked?.notes));
  const sections = [
    earlier,
    older > 0 ? saidBefore(username, done.slice(0, -HISTORY), folder) : "",
    lines.join("\n\n"),
    working,
    continuing && !done.slice(-HISTORY).includes(continuing.original)
      ? [`Original request: ${promptWords(username, continuing.original, folder)}`, marks(username, continuing.original, folder)].filter(Boolean).join("\n") : "",
    continuing && checkpointNote(continuing.history),
    editProposalReply(whole, newest),
    videosNow(whole),
    notes && plain ? "The user sent their last message without their open Review comments: leave those comments for later, unless the message asks for them." : notes,
    facts.length ? facts.join("\n") : "",
    clock ? `${clock}\n\nAnswer the user's last message.` : "Answer the user's last message.",
  ].filter(Boolean);
  return sections.join("\n\n");
}

/**
 * One answer from the account's AI on its Mac, with this server's MCP tools (Claude Code, Codex, Gemini CLI, Grok, Antigravity) under a job token made for
 * this answer only (turn names it: the reply id). The token is revoked when the answer ends
 * either way, and never appears in a thrown message. Used by the dock's turns and by scheduled runs (runInChat).
 * streamMacClaude queues the job synchronously, so the Mac's next poll gets it.
 */

export async function answerWithTools(
  username: string,
  route: Route,
  url: string,
  prompt: string,
  opts: {
    label: string;
    turn: string;
    onDelta?: (text: string) => void;
    background?: boolean;
    cancel?: AbortSignal;
    files?: Record<string, string>;
    /** Someone is there to answer: Claude may use the Mac's own tools and asks (MacOpts.onAsk). Never for scheduled runs. */
    onAsk?: (ask: MacAsk) => MacAskStatus;
    /** Include MAC_NOTE when the driver supports Mac tools (true by default for dock turns including internal auto-resumes; false for scheduled background runs). */
    macNote?: boolean;
    /** What the person told the assistant to keep (lib/memory.ts memoryBlock): a dock turn's alone, "" with nothing kept. */
    memory?: string;
    /** The person's own skills, a line each (lib/skills.ts skillLines): a dock turn's alone, "" with none on. */
    skills?: string;
    /** The turn keeps its chat's session on the Mac (reopen): `resume` is the one it reopens (`fork`: as a new one), with
     *  `prompt` holding only what came after it; `full` is the whole chat's prompt, for a fallback provider or a session
     *  the Mac no longer has. */
    session?: { key: string; resume?: string; fork?: true; full: string };
    /** The turn was started because work the AI left running has ended: on a Mac that kept the run, it carries the turn the CLI began by itself. */
    wake?: boolean;
  },
): Promise<string> {
  // Claude Code, Codex, Gemini CLI, Grok and Antigravity get Creator Toolset's MCP tools (under a job token for this answer); only Claude
  // Code also gets the Mac's tools. Non-tool drivers (OpenCode…) get the compact NO_TOOLS_SYSTEM + NO_TOOLS_NOTE without the 15KB MCP manual.
  let token = hasTools(route) ? mintJobToken(username, opts.turn) : undefined;
  // the reply's usage counts under its chat's workspace, whatever the window that sent the message is in (Settings → Usage)
  const workspace = await workspaceOfTurn(username, opts.turn);
  const here = await (workspace ? workspaceScope.run({ id: workspace }, () => guideHere(username)) : guideHere(username));
  const fullGuide = SYSTEM + "\n" + localDelivery() + installGuide + (here ? `\n\n${here}` : "");

  const setReplyAi = async (r: Route) => {
    const replyMsg = messageOf(username, opts.turn);
    if (!replyMsg) return;
    replyMsg.runner = { ...replyMsg.runner, computer: r.device, url };
    const nextAi = aiOf(r);
    if (replyMsg.ai?.instance !== nextAi.instance || replyMsg.ai?.model !== nextAi.model || replyMsg.ai?.driver !== nextAi.driver) {
      replyMsg.ai = nextAi;
    }
    await saveReply(username, opts.turn); // commit the prior receipt and new runner together
  };

  // A tool can change files before any text arrives. App tools report directly to the chat,
  // independently of the CLI's step events. Replaying the whole prompt could run them twice.
  let activity = false;
  const canReplay = () => {
    const m = messageOf(username, opts.turn);
    return !activity && !opts.cancel?.aborted && !m?.steps?.length && !m?.work?.length && !m?.approvals?.length && !m?.confirms?.length;
  };

  const runOn = async (r: Route, text = prompt, session?: { key: string; resume?: string; fork?: true }): Promise<string> => {
    await setReplyAi(r);
    const canAsk = hasTools(r);
    let kept: MacSession | undefined;
    const rToken = canAsk ? (token ??= mintJobToken(username, opts.turn)) : undefined;
    // a run the Mac keeps for work this chat's AI left running goes on using an earlier reply's tool token: its tools act for this reply now
    if (rToken) {
      const earlier = chatWith(load(username), opts.turn)?.messages ?? [];
      const cards = earlier.flatMap((m) => (m.work ?? []).filter((w) => w.kind === "background"));
      if (cards.length) {
        const before = new Set(earlier.filter((m) => m.role === "assistant" && m.id !== opts.turn).map((m) => m.id));
        moveJobTokens(before, opts.turn);
        for (const id of before) backgroundKept.delete(id);
        // the work is still running: the run outlives this reply as well, and its token with it
        if (cards.some((w) => w.status === "running")) backgroundKept.add(opts.turn);
      }
    }
    const includeMac = canAsk && (opts.macNote ?? !opts.background);
    // Keep system prompt static for prompt caching; dynamic memory/workspace/skills ride in a <system-reminder> on the user turn.
    // a Mac whose app keeps Claude's run for work the reply leaves running says so (keepsWork): the note then says to use it
    const macNote = r.instance.driver === "claude" && keepsWork(r.device) ? MAC_NOTE_KEEPS : MAC_NOTE;
    const system = !rToken ? NO_TOOLS_SYSTEM + NO_TOOLS_NOTE : includeMac ? fullGuide + macNote : fullGuide;
    const reminderParts = [
      rToken && opts.skills ? opts.skills.trim() : "",
      opts.memory?.trim() ?? "",
    ].filter(Boolean);
    const turnText = reminderParts.length
      ? `<system-reminder>\n${reminderParts.join("\n\n")}\n</system-reminder>\n\n${text}`
      : text;
    const asks = canAsk ? opts.onAsk : undefined;
    const permPref = asks ? (readWorkPrefs(username).macPermissions ?? DEFAULT_MAC_PERMISSIONS) : undefined;
    const permissionMode = permPref === "allow" ? "bypassPermissions" : permPref === "auto" ? "auto" : undefined;
    const hooks = hooksFor(username, opts.turn, asks);
    // Automatic passes and Resume use the original brief's local job records.
    // Exclude later queued messages, even when they share a chat and CLI session.
    const list = chatWith(load(username), opts.turn)?.messages;
    const history = list?.slice(0, list.findIndex((m) => m.id === opts.turn) + 1);
    const production = history ? productionIndex(history) : -1;
    const jobKey = history && production > 0 && history[production]?.production
      ? history[production - 1]!.id
      : (history && latestJob(history)?.original.id) ?? opts.turn;
    const answer = await usageIn(workspace, () => streamMacClaude(system, turnText, opts.cancel, (t) => {
      if (t.length > 0) activity = true;
      touchJobTokens(opts.turn);
      opts.onDelta?.(t);
    }, undefined, {
      label: opts.label,
      background: opts.background,
      web: true, // the assistant may search and read the web, as the Workshop's writer does
      provider: { instance: r.instance.id, driver: r.instance.driver, home: r.instance.home, model: r.selection.model, effort: r.selection.effort, device: r.device, scope: r.scope, ...runFields(r.instance, r.selection) },
      mcp: rToken ? { url, token: rToken } : undefined,
      files: opts.files,
      permissionMode,
      timeoutMs: 0, // An assistant turn runs until completion, Stop, or loss of its runner.
      // what the reply needs to go on after a restart of the server (onAdopt below)
      keep: { kind: "assistant", username, turn: opts.turn, jobKey, asks: !!asks, mac: fromMac.has(opts.turn) },
      ...(session ? { session: { ...session, chat: true, ...(opts.wake ? { wake: true } : {}) }, onSession: (s: MacSession) => (kept = s) } : {}),
      ...hooks,
      onStep: (label: string) => {
        if (label !== "Thinking") activity = true;
        hooks.onStep(label);
      },
      onBackground: (work: MacBackground) => backgroundStarted(username, opts.turn, work, r.device),
    }));
    if (kept) keepSession(username, opts.turn, r, kept.id);
    return answer;
  };

  return ended(
    opts.turn,
    (async () => {
      const s = opts.session;
      try {
        try {
          return await runOn(route, prompt, s && { key: s.key, resume: s.resume, fork: s.fork });
        } catch (e) {
          if (!s?.resume || !(e instanceof MacClaudeError) || opts.cancel?.aborted) throw e;
          // the Mac no longer has the session (another computer, cleared): this turn starts a new one from the whole chat
          if (canReplay() && (e.kind === "gone" || (e.kind === "failed" && GUESSED_GONE.has(route.instance.driver)))) return await runOn(route, s.full, { key: s.key });
          if (e.kind === "gone") keepSession(username, opts.turn, route, "");
          else if (e.kind === "failed" || e.kind === "timeout") reopenFailed(username, opts.turn, s.resume);
          throw e;
        }
      } catch (e) {
        // On a usage limit before any work started, fail over to the next runnable provider of the same owner before falling back to the delayed CONTINUE timer.
        if (e instanceof MacClaudeError && e.kind === "limit" && canReplay()) {
          const inst = instanceIn(route.scope, route.instance.id) ?? route.instance;
          const fallbacks = limitFallbacks(route.scope, inst, route.selection.model);
          for (const fb of fallbacks) {
            if (opts.cancel?.aborted) break;
            const fbRoute: Route = {
              scope: route.scope,
              device: fb.device,
              instance: fb.instance,
              selection: { instance: fb.instance.id, model: fb.model, effort: fb.instance.effort ?? route.selection.effort },
              source: "fallback",
            };
            try {
              console.warn(`[assistant] ${route.instance.id} hit its usage limit: trying fallback ${fb.instance.id}`);
              return await runOn(fbRoute, s?.full ?? prompt);
            } catch (fbErr) {
              if (fbErr instanceof MacClaudeError && fbErr.kind === "limit" && canReplay()) continue;
              throw fbErr;
            }
          }
          // Every fallback also hit a limit before streaming: restore the original route so the rethrown error matches reply.ai.
          if (fallbacks.length) await setReplyAi(route);
        }
        throw e;
      }
    })(),
  );
}

/** What a reply hears from the Mac's run, the same for a new answer and for one taken up after a restart. */
/** The CLIs besides Claude whose session the Mac app keeps for a chat (when it says so: keepsSessions); Muse Code and plug-in kinds keep none. */
const SESSION_DRIVERS = new Set(["codex", "gemini", "grok", "cursor", "opencode", "antigravity", "pi", "acp"]);
/** The CLIs that reopen a session as a new one (a branched chat's), the original left as it was. */
const FORK_DRIVERS = new Set(["claude", "grok"]);
/** The CLIs whose "session not found" the Mac can only guess from their words: a reopened turn of theirs that failed before
 *  it said or did anything runs again from the whole chat, as a gone one does. */
const GUESSED_GONE = new Set(["gemini", "grok"]);

/** Whether a turn on this route keeps its chat's session on the Mac: Claude's always, another CLI's where the app keeps it. */
export const keepsSession = (route: Pick<Route, "instance" | "device">): boolean =>
  route.instance.driver === "claude" || (SESSION_DRIVERS.has(route.instance.driver) && keepsSessions(route.device));

/**
 * The session a turn reopens: its chat's, when the turn runs on the same provider and computer and the chat still has the
 * reply that session last wrote. `since`: the chat's messages after that reply, which is all the turn is sent. While
 * another reply in the chat is being written both would write into one session, so the turn starts a new one.
 */
export function reopen(kept: KeptSession | undefined, route: Pick<Route, "instance" | "device">, messages: AssistantMessage[], reply: string): { id: string; since: AssistantMessage[]; fork?: true } | undefined {
  if (!kept || (kept.failed ?? 0) >= 2 || kept.instance !== route.instance.id || kept.driver !== route.instance.driver || kept.device !== route.device) return undefined;
  const at = messages.findIndex((m) => m.id === kept.seen);
  if (at < 0 || messages.some((m) => m.status === "thinking" && m.id !== reply)) return undefined;
  return { id: kept.id, since: messages.slice(at + 1), ...(kept.fork ? { fork: true as const } : {}) };
}

/** The session ids the Mac reopens (its requestOptions): one it would refuse is never kept, or every turn would fail. */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** A turn's session, kept with its chat for the next turn (reopen). */
function keepSession(username: string, turn: string, r: { device: string; instance: Pick<Route["instance"], "id" | "driver"> }, id: string): void {
  const chat = chatWithTurn(username, turn);
  if (!chat) return;
  chat.session = SESSION_ID.test(id) ? { id, instance: r.instance.id, driver: r.instance.driver, device: r.device, seen: turn } : undefined;
  if (!savingAnswers.has(turn)) save(username);
}

/** A turn that reopened its chat's session failed (not gone, not a usage limit): counted toward letting it go (reopen). */
function reopenFailed(username: string, turn: string, id: string): void {
  const kept = chatWithTurn(username, turn)?.session;
  if (kept?.id !== id) return;
  kept.failed = (kept.failed ?? 0) + 1;
  save(username);
}

const hooksFor = (username: string, turn: string, onAsk?: (ask: MacAsk) => MacAskStatus) => ({
  // A quiet tool can outlive its token. A heartbeat renews the lease without reporting progress.
  onHeartbeat: () => touchJobTokens(turn),
  onAsk: onAsk && ((ask: MacAsk) => {
    touchJobTokens(turn);
    return onAsk(ask);
  }),
  // Claude's own reads and searches; its MCP calls are noted by mcp.ts already, and "Thinking" is the reply's own status
  onStep: (label: string) => {
    touchJobTokens(turn);
    if (label === "Thinking" || label.startsWith("mcp__")) return;
    if (label === "Command finished" || label === "Command failed") {
      noteStep(username, turn, "Running a command", "command")?.(label, label === "Command finished");
    } else noteStep(username, turn, label);
  },
});

/**
 * An answer's end, either way: its token stops working, and never goes into a stored reply. Except a reply whose run
 * the Mac keeps for work its AI left running (backgroundStarted): that run goes on calling tools with the same token,
 * which becomes the next reply's when one starts, and ends with it.
 */
async function ended(turn: string, answer: Promise<string>): Promise<string> {
  try {
    return await answer;
  } catch (e) {
    const limited = (e as { limited?: unknown } | null)?.limited;
    const disconnected = e instanceof MacClaudeError && e.kind === "disconnected";
    throw Object.assign(new Error((e instanceof Error ? e.message : String(e)).replace(/ctj_[a-f0-9]{48}/g, "")), { limited, disconnected });
  } finally {
    if (!backgroundKept.has(turn)) revokeJobTokens(turn);
    turnWorkspace.delete(turn);
  }
}

/**
 * Replies of one account written at the same time, each in its own chat (one chat writes one at a time). More wait, in
 * the order they were sent. Scheduled runs count too, but never wait (automations.ts already waits for a busy chat).
 * These share the computer's relay slots with Workshop and editor jobs. When all slots are occupied,
 * the relay keeps the assistant request queued until it can pick it up.
 */
export const MAX_RUNNING = 3;

/** The replies each account has being written now (by reply id, in whatever chat each is), for Stop and the cap. */
var _running: Map<string, Map<string, AbortController>> | undefined;
function runsOf(username: string): Map<string, AbortController> {
  const running = (_running ??= new Map());
  return running.get(username) ?? running.set(username, new Map()).get(username)!;
}
/** Replies sent from the Mac app (their page context said so) while they are written: their open panel can choose a folder (askFolder). */
const fromMac = new Set<string>();
/** The page each reply being written was asked from, for the editor commands (api/editor/nle-bridge.ts). */
const pages = new Map<string, AssistantContext>();
export const pageOfTurn = (turn: string | null): AssistantContext | undefined => (turn ? pages.get(turn) : undefined);
/**
 * The long texts pasted with the message a reply answers, while that reply is being written (pastedInChat).
 * ponytail: kept in this process only, so a reply that carries on after a restart has none (a style's words are then
 * taken from what was typed alone, as before pastes counted); keep them with the reply when that matters.
 */
const pastedFor = new Map<string, { ask: string; texts: string[] }>();

/** Attach the brief to the chat, not to a CLI session or a temporary execution slot. */
export function noteVideoStart(username: string, turn: string) {
  const chat = chatWithTurn(username, turn);
  const m = messageOf(username, turn);
  if (!chat || m?.status !== "thinking" || !runsOf(username).has(turn)) return;
  const prior = chat.messages[chat.messages.indexOf(m) - 1];
  if (prior?.role !== "user" || prior.internal || prior.resumeOf || prior.woke || statusQuestion(prior)) return;
  markProduction(chat.messages, m);
}

// A guide or plan can start a production. Reopening one keeps the active script and approvals.
function markProduction(list: AssistantMessage[], m: AssistantMessage) {
  const before = list.slice(0, list.indexOf(m));
  const first = productionIndex(before);
  if (first < 0 || before[first]?.production === false || m.production === false) m.production = true;
}

function productionIndex(list: AssistantMessage[]) {
  for (let i = list.length - 1; i >= 0; i--) if (list[i]!.production !== undefined) return i;
  return list.findIndex(m => m.editPlan);
}

/** Decide before the first request goes to the computer. The guide runs inside that request. */
function productionChat(list: AssistantMessage[], asked: AssistantMessage, reply: AssistantMessage) {
  const first = productionIndex(list);
  if (first < 1) return list;
  if (list[first]!.production !== false && reply.production === undefined && !asked.internal && !asked.woke && !asked.resumeOf && !statusQuestion(asked)) {
    const fresh = /\b(?:new|another|next|separate|different|second|fresh)\s+(?:short\s+|youtube\s+)?(?:film|video|documentary|doc|movie|production|edit)\b/i.test(asked.text);
    const revision = /\b(?:revis\w*|changes?|updat\w*|replac\w*|continu\w*|same|feedback|references?|notes|correction\w*|additional)\b/i.test(asked.text);
    const finished = list.slice(first).reverse().find(m => m.checkpoint)?.checkpoint?.status === "complete";
    if (fresh || (!revision && (asked.pasted?.length || finished))) {
      reply.production = !!(fresh || asked.pasted?.length);
      return list.slice(list.indexOf(asked));
    }
  }
  // Reopening a provider session or rebuilding its prompt must use the same boundary.
  return productionIndex(list.slice(0, first)) >= 0 ? list.slice(first - 1) : list;
}

function productionNote(username: string, list: AssistantMessage[], files: Record<string, string>): string {
  // A plan from an older app also establishes a production. The guide marks the
  // first reply on newer ones. Keep revisions and their approvals in that film.
  const first = productionIndex(list);
  if (first < 1 || list[first]!.production === false) return "";
  const film = list.slice(first - 1);
  const plan = film.map(m => m.editPlan).lastIndexOf(true);
  const brief = film[0]!;
  const note = [`Active video brief: ${promptWords(username, brief, true)} ${marks(username, brief, true)}`];
  if (plan >= 0 && plan < film.length - 2) {
    note.push(`Latest proposed plan (check the creator's response): ${film[plan]!.text}`);
    for (const answer of film.slice(plan + 1, -1)) {
      if (answer.role === "user" && !answer.internal && !answer.resumeOf && !statusQuestion(answer)) note.push(`Creator's response: ${answer.text}`);
    }
  }
  const helper = serverKind() === "mac" ? undefined : reviewSource();
  if (helper) {
    files[reviewScript] = helper;
    note.push(reviewHelp);
  }
  const point = checkpointNote(film);
  if (point) note.push(point);
  for (const m of film) {
    if (m.role !== "user" || !m.pasted?.length || !UUID.test(m.id)) continue;
    const file = pasteFile(username, m.id);
    if (!existsSync(file)) {
      note.push(`Original paste unavailable: ${m.pasted.join(", ")}. Verify the script with the creator before using it.`);
      continue;
    }
    const pastes: AssistantPaste[] = JSON.parse(readFileSync(file, "utf8"));
    pastes.forEach((p, i) => {
      const name = pastedName(p.name, i, m.id);
      files[name] = p.text;
      note.push(`Input ${name} (SHA-256 ${createHash("sha256").update(p.text).digest("hex")})`);
    });
  }
  return note.join("\n");
}

/**
 * What a reply knows as it starts: what the person told the assistant to keep, its chat's workspace (workspaceNote) and
 * the skills on there, all read inside that workspace. Read when the reply starts, never when its message was sent: one
 * that waited (behind another reply, for a video, for a usage limit to reset) is told the instructions as they are by then.
 */
async function turnKnows(username: string, reply: string): Promise<{ memory: string; skills: string }> {
  const ws = await workspaceOfTurn(username, reply);
  const inWs = <T,>(fn: () => Promise<T>) => (ws ? workspaceScope.run({ id: ws }, fn) : fn());
  const { skills, learning } = await inWs(() => dockSkillContext(username));
  const chatEdit = chatWithTurn(username, reply)?.edit;
  const page = pageOfTurn(reply)?.path;
  const editNote = chatEdit || page?.includes("editor/")
    ? await inWs(async () => (await import("./editor/insight")).editReminder(username, ws, chatEdit, page)).catch(() => "")
    : "";
  const hint = ws && learning?.enabled && !unattended(username, reply)
    ? "Skill suggestions are on here. During relevant video work you can check skill_propose for repeated feedback on approved edits. Leave one-off fixes in the project."
    : "";
  return {
    memory: (await inWs(() => memoryBlock({ username } as SessionUser))) + (await workspaceNote(username, ws, reply)) + editNote,
    skills: [skillLines(skills, "tool"), hint].filter(Boolean).join("\n"),
  };
}

/** One turn of the dock, told what it knows (above) once that is read. `internal`: automated server turns (directorPass, revisePrompt, auto-resumes) keep Mac tools + permissionMode when the user enabled auto/allow permissions, dropping interactive prompts only in manual "ask" mode. */
const runTurn = (username: string, replyId: string, route: Route, url: string, prompt: string, knows: ReturnType<typeof turnKnows>, files?: Record<string, string>, internal = false, session?: { key: string; resume?: string; fork?: true; full: string }): Promise<void> =>
  runReply(username, replyId, async (run) => {
    const known = await knows;
    // stopped while that was read: nothing is asked of the Mac
    if (run.cancel.aborted) throw new Error("Stopped");
    const perm = readWorkPrefs(username).macPermissions ?? DEFAULT_MAC_PERMISSIONS;
    const keepMac = !internal || perm === "auto" || perm === "allow";
    const wake = internal && prompt.includes(BACKGROUND_ENDED);
    return answerWithTools(username, route, url, prompt, { label: "Assistant", turn: replyId, files, ...known, ...run, ...(keepMac ? { macNote: true } : { onAsk: undefined, macNote: true }), ...(session ? { session } : {}), ...(wake ? { wake: true } : {}) });
  });

/** The server restarted under a reply and it could not go on (nothing was running on the Mac yet, or the Mac is gone too). */
function restartedText(): string {
  return "The server restarted during the reply. Send the message again.";
}

// A terminal POST stays unacknowledged until the chat file contains the result
// and its receipt. Keep the private receipt only as long as its conversation.
type RetrySave = () => void;
const savingAnswers = new Map<string, { receipt: AssistantReceipt; resolve: (retry?: RetrySave) => void }>();
onReplyDelivery({
  steered(keep, id) {
    const username = String(keep.username);
    const target = String(keep.turn);
    const entry = Object.entries(load(username).held ?? {}).find(([, h]) => h.steering?.target === target && h.steering.id === id);
    if (entry) acceptHeld(username, target, entry[0], entry[1]);
  },
  begin(keep, receipt) {
    const turn = String(keep.turn);
    return new Promise<RetrySave | undefined>((resolve) => savingAnswers.set(turn, { receipt, resolve }));
  },
  received(device, id) {
    const owner = deviceOf(device)?.owner;
    if (!owner) return;
    for (const list of everyChat(load(owner))) for (const m of list) {
      const receipt = m.runner?.receipts?.find((r) => r.id === id && r.device === device);
      if (receipt) return receipt.outcome;
    }
  },
  changed(keep) {
    const username = String(keep.username);
    tell(username, String(keep.turn));
    if (waitingForRelay(String(keep.turn))) void pump(username);
  },
});

function saveReply(username: string, turn: string): void | Promise<void> {
  const pending = savingAnswers.get(turn);
  if (!pending) return save(username);
  const runner = messageOf(username, turn)?.runner;
  if (runner) (runner.receipts ??= []).push(pending.receipt);
  savingAnswers.delete(turn);
  try {
    save(username);
    pending.resolve();
  } catch {
    // Return 503, keeping the completed result and its receipt together. Retry
    // only the write on the next POST. No second tool call, charge or handoff.
    return new Promise<void>((resume) => pending.resolve(() => {
      save(username);
      resume();
    }));
  }
}

/** A scheduled run whose reply went on after a restart has ended: api/automations.ts records it (this file can't import that one). */
type RunEnded = (username: string, task: string, result: { status: "done" | "error"; text: string; chat?: string }) => void;
let runEnded: RunEnded | undefined;
export const setRunEnded = (fn: RunEnded): void => void (runEnded = fn);

/**
 * After a restart of the server: a reply the Mac is still writing goes on where it was, with its Stop, its
 * approvals and its tools. A scheduled run's reply too. When: the Mac's next post about it arrives, its person
 * presses Stop, or a minute after boot (lib/mac-claude.ts adoptKept).
 */
onAdopt("assistant", (open) => {
  // every reply first: reading an account's chats (load) ends the replies in them that aren't running
  for (const { keep } of open) runsOf(String(keep.username)).set(String(keep.turn), new AbortController());
  for (const { id, keep, device, provider, session } of open) {
    const [username, turn] = [String(keep.username), String(keep.turn)];
    // The process can exit between committing the answer and unlinking the request.
    const message = messageOf(username, turn);
    if (message?.status !== "thinking" || message.runner?.receipts?.some((receipt) => receipt.id === id)) {
      runsOf(username).delete(turn);
      continue;
    }
    if (keep.mac) fromMac.add(turn);
    void runReply(username, turn, (run) =>
      ended(turn, (async () => {
        const answer = messageOf(username, turn)?.status === "thinking" ? adoptMacClaude(id, run.cancel, run.onDelta, {
          ...hooksFor(username, turn, keep.asks ? run.onAsk : undefined),
          onBackground: (work) => backgroundStarted(username, turn, work, device),
          onSession: (s) => {
            if (session?.chat && provider) keepSession(username, turn, { device, instance: { id: provider.instance, driver: provider.driver } }, s.id);
          },
        }) : null;
        if (!answer) throw new Error(restartedText());
        return answer;
      })()),
    ).then(() => {
      const [task, m] = [taskOf(username, turn), messageOf(username, turn)];
      if (m?.limit?.until && !task) {
        const chat = chatWithTurn(username, turn);
        const url = toolsUrl() ?? m.runner?.url;
        if (chat && url) {
          (load(username).resume ??= {})[turn] = { url, admin: isAdminHere(username), ai: chat.ai, context: chatContextOf(chat) };
          void pump(username);
        } else {
          m.limit.resume = undefined;
        }
        save(username);
        tell(username);
      }
      if (task && m) runEnded?.(username, task.id, { status: m.status === "error" ? "error" : "done", text: m.status === "error" ? (m.error ?? m.text) : m.text, chat: chatOfTurn(username, turn) ?? undefined });
    });
  }
});

/** Clears stranded draft.symbolic.pendingRevision when an edit-linked turn ends without filing v(N+1) or leaving an active job. */
async function clearStrandedPendingRevisions(editId: string): Promise<void> {
  const reviewStep = readStep(editId, "review");
  for (const variant of draftNames(editId)) {
    const d = readDraft(editId, variant);
    const pending = d?.symbolic?.pendingRevision;
    if (!d?.symbolic || !pending) continue;
    if (editBusy(editId, variant)) continue;
    const stepN = reviewStep?.[variant]?.assetId === pending.assetId ? reviewStep[variant]!.n : 0;
    const meta = readMetaSync(pending.assetId);
    const metaN = meta ? Math.max(0, ...meta.versions.filter((x) => !x.removed).map((x) => x.n)) : 0;
    const currentReviewVersion = Math.max(stepN, metaN);
    if (pending.fromVersion >= currentReviewVersion) {
      const { pendingRevision: _pr, ...cleanSymbolic } = d.symbolic;
      await markDraft(editId, variant, { ...d, symbolic: cleanSymbolic }).catch(() => {});
    }
  }
}

/** A delayed chunk may arrive after the user stopped the reply or after the final answer. */
function replyDelta(username: string, id: string, stop: AbortController, text: string): void {
  if (stop.signal.aborted || runsOf(username).get(id) !== stop) return;
  const m = messageOf(username, id);
  if (m?.status !== "thinking" || m.text === text) return;
  m.text = text;
  const now = Date.now();
  if (m.progress) m.progress.changed = now;
  else m.progress = { changed: now, started: m.started ?? m.at, count: m.steps?.length ?? 0 };
  saveSoon(username, id);
}

/** A reply being written: it fills in as its answer streams, then its status says how it ended. */
async function runReply(username: string, replyId: string, answer: (run: { cancel: AbortSignal; onAsk: (ask: MacAsk) => MacAskStatus; onDelta: (text: string) => void }) => Promise<string>): Promise<void> {
  const stop = new AbortController();
  runsOf(username).set(replyId, stop);
  const existing = messageOf(username, replyId);
  const started = existing?.started ?? Date.now();
  Object.assign(existing ?? {}, { started });
  try {
    const text = await answer({
      cancel: stop.signal,
      onAsk: (ask) => approvalFor(username, replyId, ask),
      onDelta: (t) => replyDelta(username, replyId, stop, t),
    });
    if (stop.signal.aborted) throw new Error("Stopped.");
    Object.assign(messageOf(username, replyId) ?? {}, { status: "done", text, error: undefined });
  } catch (e) {
    const m = messageOf(username, replyId);
    if (stop.signal.reason === PLAN_PRESENTED && m?.editPlan) m.status = "done";
    // stopped by the user: what it had written stays, marked as stopped
    else if (stop.signal.aborted) Object.assign(m ?? {}, { status: "done", text: m?.text ? `${m.text}\n\n*Stopped.*` : "*Stopped.*", error: undefined });
    else {
      const errText = (e instanceof Error ? e.message : String(e)).slice(0, 300) || "Reply failed";
      const interrupted = (e as { disconnected?: boolean })?.disconnected;
      markError(m, errText, interrupted ? { interrupted: true } : limitOf(username, e));
      noteFailure(username, "work", "Assistant reply", { error: errText });
    }
  } finally {
    // what it asked and nobody answered can't be done any more
    const m = messageOf(username, replyId);
    const now = Date.now();
    const waited = takeApprovalWaitMs(replyId, now);
    const chat = chatWith(load(username), replyId);
    if (m) {
      expireApprovals(m, 0, now);
      m.took = Math.max(0, now - started - waited);
      // stopped by a usage limit: put away till it resets, when the person asked for that (Settings)
      if (chat && m.status === "done" && m.text) updateLedgerChecklists(chat, m.text);
      if (chat && m.limit?.until && m.limit.until > now && readWorkPrefs(username).snoozeLimited) chat.snooze = { until: m.limit.until, at: now };
    }
    sayLater(username, replyId);
    runsOf(username).delete(replyId);
    fromMac.delete(replyId);
    pages.delete(replyId);
    pastedFor.delete(replyId);
    if (
      chat?.edit &&
      !chat.pendingResume &&
      !chat.pendingWake &&
      !m?.limit?.resume &&
      !chat.messages.some((x) => x.id !== replyId && x.status === "thinking")
    ) {
      await clearStrandedPendingRevisions(chat.edit).catch(() => {});
    }
    const pendingSave = getPendingSave();
    const t = pendingSave.get(username);
    if (t) clearTimeout(t);
    pendingSave.delete(username);
    await saveReply(username, replyId);
    tell(username, replyId);
    nameIfUnnamed(username, chatWith(load(username), replyId));
    // the person hears it ended (a Stop is their own doing), and the next message's turn starts
    if (m && (!stop.signal.aborted || stop.signal.reason === PLAN_PRESENTED)) attend(username, replyId, m.status === "error" ? "failed" : "done", m.status === "error" ? (m.error ?? m.text) : m.text);
    void pump(username);
  }
}

/** A reply a usage limit stopped: when it resets, and whether the chat carries on by itself then (Settings, on by default). */
function limitOf(username: string, e: unknown): Pick<AssistantMessage, "limit"> {
  const limited = (e as { limited?: { until: number | null } } | null)?.limited;
  if (!limited) return {};
  const until = limited.until ?? undefined;
  return { limit: { ...(until ? { until } : {}), ...(until && readWorkPrefs(username).autoResume !== false ? { resume: true as const } : {}) } };
}

/** The chat a message is in, the open one included. */
function chatWith(conv: Conv, id: string): Chat | undefined {
  return [conv as Chat, ...(conv.past ?? [])].find((c) => c.messages.some((m) => m.id === id));
}

/* ---- turns that wait: for their message's videos, or for the reply before them ---- */

/** A video that stops arriving: this long after its last part (or the message), the reply says it didn't arrive. */
export const WAIT_MS = 12 * 3600_000;
/** Replies that may wait behind the one being written; one more is refused. */
const MAX_WAITING = 10;

/** One line about a reply for whatever listens (lib/attention.ts): not for a scheduled run, nobody sent it. */
function attend(username: string, reply: string, kind: Attention["kind"], body: string): void {
  if (unattended(username, reply)) return;
  const conv = load(username);
  const chat = [{ id: conv.id!, title: conv.title, messages: conv.messages }, ...(conv.past ?? [])].find((c) => c.messages.some((m) => m.id === reply));
  if (!chat) return;
  const i = chat.messages.findIndex((m) => m.id === reply);
  const line = body.replace(/\s+/g, " ").trim();
  needsAttention({
    username,
    reply,
    chat: chat.id,
    kind,
    title: chat.title ?? titleOf(chat.messages),
    body: (line.length > 140 ? `${line.slice(0, 139)}…` : line) || (kind === "failed" ? "Reply failed" : "New reply"),
    path: `/?chat=${chat.id}`,
    sentAt: chat.messages.slice(0, i).reverse().find((m) => m.role === "user")?.at ?? chat.messages[i]!.at,
  });
}

/**
 * A turn that never started ends: stopped by the person (what it waited for is deleted here: nothing will use it), its
 * video never arrived, the file it was to send isn't in the window any more (gone), or a Media Library add of its message
 * is not in the library (removed: its upload failed or was dropped, or its clip was deleted). The next one may start.
 */
function endHeld(username: string, m: AssistantMessage, how: "stopped" | "lost" | "gone" | "removed" | "stalled" | "failed", removed: string[] = [], detail?: string): boolean {
  const conv = load(username);
  const h = conv.held?.[m.id];
  const asked = everyChat(conv).flat().find((x) => x.id === h?.ask);
  if (conv.held) delete conv.held[m.id];
  // a `later` turn's videos go on up from the phone whatever happens to the reply: deleting them would only make it send parts to nothing
  if (how === "stopped" && !h?.later) for (const id of h?.files ?? []) void removeFile(username, id).catch((e) => console.warn("[assistant] remove a stopped upload:", e instanceof Error ? e.message : e));
  const lost = m.send ? [`"${m.send.name}"`] : (asked?.files ?? []).filter((f) => f.uploading).map((f) => `"${f.name}"`);
  const text =
    how === "stopped"
      ? "*Stopped.*"
      : how === "failed"
        ? detail || `${lost[0] ?? "The file"} could not be sent.`
        : how === "stalled"
          ? "This message got no reply: send it again."
          : how === "removed"
            ? `${removed.map((n) => `"${n}"`).join(" and ")} ${removed.length > 1 ? "are" : "is"} not in the Media Library, so this message got no reply: add ${removed.length > 1 ? "them" : "it"} again and send the message again.`
            : how === "gone"
              ? `${lost[0]} was not sent (the page was reloaded): drop it in the chat again.`
              : m.send
                ? `${lost[0]} was not uploaded: drop it in the chat again.`
                : `${lost.length > 1 ? `${lost.join(" and ")} were not uploaded` : `${lost[0] ?? "A video"} was not uploaded`}, so this message got no reply: add ${lost.length > 1 ? "them" : "it"} again and send the message again.`;
  // sibling sends from the same turn settle together: fold this failure/cancel into a remaining sibling instead of emitting one bubble per file
  const labeled = (line: string) => (m.send?.name && !line.includes(m.send.name) ? `"${m.send.name}": ${line}` : line);
  if (h?.fromTurn && (how === "failed" || how === "gone" || how === "lost" || how === "stopped")) {
    const list = everyChat(conv).find((l) => l.includes(m));
    const siblingId = list && Object.keys(conv.held ?? {}).find((sid) => conv.held?.[sid]?.fromTurn === h.fromTurn && list.some((x) => x.id === sid));
    if (list && siblingId) {
      const sibling = conv.held![siblingId]!;
      const note = how === "stopped" ? `${lost[0] ?? "A file"} was cancelled by the user.` : labeled(text);
      sibling.sendErrors = [...(sibling.sendErrors ?? []), ...(h.sendErrors ?? []), note];
      if (h.fixable) sibling.fixable = true;
      const idx = list.indexOf(m);
      if (idx >= 0) list.splice(idx, 1);
      save(username);
      tell(username);
      return true;
    }
  }
  // the last of a turn's sends failed, one of them in a way the AI can put right: the AI carries on with why, once (a
  // file outside the folders the Mac reads gets copied into one and sent again); a turn that was itself such a carry-on
  // ends with the error instead of going round
  if (how === "failed" && h?.fixable && h.send && m.send && !(h.fromTurn && conv.resent?.includes(h.fromTurn))) {
    const sendErrors = [...new Set([...(h.sendErrors ?? []), labeled(text)])];
    conv.held![m.id] = { ...h, send: undefined, files: [], sendErrors };
    delete m.send;
    // the reasons stay on the reply whatever becomes of the AI's turn (a provider error would otherwise be all it says)
    m.steps = [...(m.steps ?? []), ...sendErrors];
    conv.resent = [...(conv.resent ?? []), m.id].slice(-50);
    save(username);
    tell(username);
    return true;
  }
  const finalText = how !== "stopped" && h?.sendErrors?.length ? [...new Set([...h.sendErrors, labeled(text)])].join("\n") : text;
  Object.assign(m, { status: how === "lost" || how === "removed" || how === "stalled" || how === "failed" ? "error" : "done", text: finalText, wait: undefined, at: Date.now() });
  sayLater(username, m.id);
  const owner = chatWith(conv, m.id);
  if (owner?.edit && !owner.pendingResume && !owner.pendingWake && !owner.messages.some((x) => x.status === "thinking")) {
    void clearStrandedPendingRevisions(owner.edit).catch(() => {});
  }
  save(username);
  tell(username);
  if (how !== "stopped") attend(username, m.id, "failed", finalText);
  return false;
}

// the uploads a waiting turn names stay through the orphan sweep: WAIT_MS ends that turn instead
setWaitedFor((username) => {
  const conv = load(username);
  const uploading = everyChat(conv).flat().flatMap((m) => (m.files ?? []).filter((f) => f.uploading).map((f) => f.id));
  return new Set([...Object.values(conv.held ?? {}).flatMap((h) => h.files), ...uploading]);
});

// a dropped file is whole: the messages that carry it stop saying it uploads, and a turn waiting for it may start
onFileIn.push((username, file) => {
  void finishReferences(username, "file:" + file.id).catch(() => console.warn("[assistant] Could not archive an uploaded reference"));
  let changed = false;
  for (const m of everyChat(load(username)).flat())
    for (const f of m.files ?? [])
      if (f.id === file.id && f.uploading) {
        delete f.uploading;
        changed = true;
      }
  if (changed) {
    save(username);
    tell(username);
  }
  void pump(username);
});

/* ---- a message's Media Library adds (the iPhone app's files, sent by its upload road): the reply waits until each is ready ---- */

/** How often a turn waiting on its adds looks again (a test shortens it). A finished upload wakes it at once (onUploadDone). */
export const ADDS_POLL = { ms: 15_000 };

/** How long a reply's start may stay claimed and not begun before it counts as lost: the process that claimed it stopped (a test shortens it). */
export const CLAIM_STALE = { ms: 60_000 };

/** One add now: its upload still going, gone (the upload failed or was dropped, or its clip is deleted or in the trash), or its clip with how far it is. */
type AddNow = "uploading" | "gone" | Intake;

/**
 * How far each add is, read every time from the uploads and the library's own intake (library/held.ts intakeOf): nothing
 * of it is kept, so a restart, a late answer and a second look all find the same.
 */
async function addsNow(adds: AssistantAdd[]): Promise<Map<string, AddNow>> {
  const d = libraryDb();
  const out = new Map<string, AddNow>();
  const clips = new Map<string, Array<{ upload: string; asset: string }>>();
  for (const a of adds) {
    const up = d.prepare("SELECT state, version_id FROM uploads WHERE id = ?").get(a.id) as { state: string; version_id: string | null } | undefined;
    const clip = up?.version_id ? (d.prepare("SELECT a.id FROM asset_versions v JOIN assets a ON a.id = v.asset_id WHERE v.id = ? AND a.trashed_at IS NULL").get(up.version_id) as { id: string } | undefined) : undefined;
    if (clip) clips.set(a.libraryId, [...(clips.get(a.libraryId) ?? []), { upload: a.id, asset: clip.id }]);
    else out.set(a.id, up && (up.state === "open" || up.state === "finishing") ? "uploading" : "gone");
  }
  for (const [lib, of] of clips) {
    const steps = new Map((await intakeOf(lib, of.map((x) => x.asset))).map((i) => [i.assetId, i]));
    for (const x of of) out.set(x.upload, steps.get(x.asset) ?? "gone");
  }
  return out;
}

/** What a turn waiting on its adds says (waits only while uploads are in flight); undefined: every one is ready. */
function addsWait(adds: AssistantAdd[], now: Map<string, AddNow>): AssistantMessage["wait"] {
  const steps = adds.map((a) => now.get(a.id) ?? "uploading");
  const of = (n: number) => (adds.length > 1 ? ` ${n} of ${adds.length}` : "");
  const up = steps.filter((x) => x !== "uploading").length;
  if (up < adds.length) return { for: "files", text: `Uploading${of(up + 1)}` };
  return undefined;
}

// a Media Library upload is in: an ask of its sender's that waits on it looks again (pump reads the upload itself)
onUploadDone.push((id) => {
  const upload = libraryDb().prepare("SELECT created_by, library_id FROM uploads WHERE id=?").get(id) as
    { created_by: string; library_id: string } | undefined;
  const by = upload?.created_by, library = upload?.library_id;
  if (by && Object.keys(load(by).held ?? {}).length) void pump(by);
  if (by && library) void finishReferences(by, "intake:" + library + ":" + id).catch(() => console.warn("[assistant] Could not attach a Media Library reference"));
});

var _pumping: Map<string, { again: boolean; done?: Promise<void> }> | undefined;
function getPumping(): Map<string, { again: boolean; done?: Promise<void> }> {
  return (_pumping ??= new Map());
}
var _wakes: Map<string, ReturnType<typeof setTimeout>> | undefined;
function getWakes(): Map<string, ReturnType<typeof setTimeout>> {
  return (_wakes ??= new Map());
}
// a process that leaves (a deploy's swap) stops looking by the clock: the next process looks from its start (resumeFromDisk)
var leaving = false;
onLeave(() => {
  leaving = true;
  const wakes = getWakes();
  for (const w of wakes.values()) clearTimeout(w);
  wakes.clear();
});

/**
 * The account's waiting turns, in order: each shows what it waits for, one whose video stopped arriving ends, and one
 * whose videos are all in starts once nothing is ahead of it in its chat and fewer than MAX_RUNNING replies are being written. Called whenever that may have changed (a turn
 * sent or ended, a file in, a Stop, the clock, a restart); a call during a run makes it run again, and resolves with it.
 */
function pump(username: string): Promise<void> {
  const pumping = getPumping();
  const on = pumping.get(username);
  if (on) {
    on.again = true;
    return on.done ?? Promise.resolve();
  }
  const state: { again: boolean; done?: Promise<void> } = { again: false };
  pumping.set(username, state);
  state.done = (async () => {
    try {
      do {
        state.again = false;
        await pumpOnce(username);
      } while (state.again);
    } finally {
      pumping.delete(username);
    }
  })();
  return state.done;
}

/** A newly queued reply consumes the handoff or interruption, including across a restart.
 * The replacement verifies the outputs first. The original command could still be running. */
function continueSavedWork(username: string, conv: Conv, chat: Chat): boolean {
  const m = lastWorkMessage(chat.messages);
  const interrupted = m?.interrupted && m.status === "error" &&
    (m.checkpoint || m.progress?.completed || m.steps?.includes("Running a command"));
  const handoff = m?.status === "done" && m.checkpoint?.handoff;
  if (!m || (!interrupted && !handoff) || m.checkpoint?.status === "waiting" || m.checkpoint?.status === "complete" ||
      m.editPlan || m.folderAsk || m.choices?.length || m.send ||
      chat.pendingResume || chat.pendingWake || isSettled(conv, chat) || asking(conv, chat) ||
      m.approvals?.some(a => a.status === "expired") || unattended(username, m.id)) return false;
  const job = latestJob(chat.messages);
  if (!job || job.reply !== m || job.stopped || job.live || (interrupted && !job.resumable)) return false;
  const admin = isAdminHere(username);
  const route = routeOf(username, admin, chat.ai);
  const url = toolsUrl() ?? m.runner?.url;
  if (!url || !route || route.instance.id !== m.ai?.instance || route.instance.driver !== m.ai.driver || route.device !== m.runner?.computer) return false;
  const context = chatContextOf(chat);
  if (interrupted) {
    const message = "The connection was interrupted. Progress was saved.";
    if (m.error) m.error = message;
    else m.text = message;
  }
  delete m.interrupted;
  if (m.checkpoint) delete m.checkpoint.handoff;
  const ask = interrupted
    ? { text: "Check the interrupted work and continue from the last verified step.", resumeOf: m.id }
    : { text: "Verify the saved result and continue with the next pass." };
  carryOn(conv, chat.messages, { ...ask, woke: true },
    { url, admin, ai: route.selection, reconnect: { computer: route.device, turn: m.id }, ...(context ? { context } : {}) });
  return true;
}

// Recheck only accounts waiting for this computer. Boot rebuilds the index from held replies.
const waitingForComputer = new Map<string, Set<string>>();
onRelayReady((computer) => {
  for (const [username, waiting] of waitingForComputer) if (waiting.has(computer)) void pump(username);
});

async function pumpOnce(username: string): Promise<void> {
  const conv = load(username);
  const ids = [...new Set(Object.values(conv.held ?? {}).flatMap((h) => h.files))];
  const files = new Map(
    await Promise.all(
      ids.map(async (id) => {
        let f = await uploadOf(username, id);
        // every part is in and nobody joined it: its last part came before the message did, or before a restart
        if (f && !("file" in f) && (await allPartsIn(username, id))) {
          const done = await finishUpload(username, id);
          if (!("error" in done)) f = { file: done };
        }
        return [id, f] as const;
      }),
    ),
  );
  const asks = new Set(Object.values(conv.held ?? {}).map((h) => h.ask));
  const adds = await addsNow(everyChat(conv).flat().filter((m) => asks.has(m.id)).flatMap((m) => m.adds ?? []));
  // another server process wrote the conversation meanwhile (two answer side by side in a deploy's swap): look again at what it wrote
  if (load(username) !== conv) return pumpOnce(username);
  // from here on nothing awaits: the conversation is read and changed in one go
  const t = Date.now();
  let changed = false;
  let soonest = Infinity;
  // a turn waits on its Media Library adds: how soon to look again
  let look = Infinity;
  // a reply a usage limit stopped, still the newest in its chat: once the limit resets (and the chat is no longer put
  // away), the chat says "Continue where you left off." by itself and that turn waits here like any other
  for (const [id, r] of Object.entries(conv.resume ?? {})) {
    const chat = chatWith(conv, id);
    const m = chat && lastWorkMessage(chat.messages);
    if (!chat || m?.id !== id || !m.limit?.until) {
      delete conv.resume![id];
      changed = true;
      continue;
    }
    if (!m.limit.resume || isSettled(conv, chat) || asking(conv, chat, t)) continue;
    const due = Math.max(m.limit.until, isSnoozed(conv, chat, t) ? chat.snooze!.until : 0);
    if (due > t) {
      soonest = Math.min(soonest, due);
      continue;
    }
    delete conv.resume![id];
    chat.snooze = undefined;
    const asked: AssistantMessage = { id: randomUUID(), role: "user", text: CONTINUE, at: t, woke: true };
    const reply: AssistantMessage = { id: randomUUID(), role: "assistant", text: "", at: t + 1, status: "thinking" };
    chat.messages.push(asked, reply);
    const context = r.context ?? chatContextOf(chat);
    (conv.held ??= {})[reply.id] = { ask: asked.id, files: [], pasted: [], ...r, ...(context ? { context } : {}), at: t };
    changed = true;
  }
  for (const chat of chatsHere(conv)) {
    if (continueSavedWork(username, conv, chat)) changed = true;
    if ((!chat.pendingResume && !chat.pendingWake) || replyWorking(chat)) continue;
    const pendingResume = chat.pendingResume;
    const pendingWake = chat.pendingWake;
    if (pendingResume) {
      if (resumeChat(username, conv, chat.messages, pendingResume)) {
        chat.pendingResume = undefined;
        chat.pendingWake = undefined;
        changed = true;
      }
    } else if (pendingWake) {
      if (wake(username, conv, chat.messages)) {
        chat.pendingWake = undefined;
        changed = true;
      } else if (lastInstruction(chat.messages)?.woke) {
        chat.pendingWake = undefined;
        changed = true;
      }
    }
  }
  const held = conv.held ?? {};
  const starting: Promise<unknown>[] = [];
  // replies being written now, in every chat: up to MAX_RUNNING at once
  let busy = [...runsOf(username).keys()].filter((turn) => !waitingForRelay(turn)).length;
  // a chat with a reply that waits (for its videos, the reply before it, or a free place) holds the messages after it there: another chat goes on
  waitingForComputer.delete(username);
  const stalled = new Set<AssistantMessage[]>();
  for (const id of Object.keys(held)) if (messageOf(username, id)?.status !== "thinking") {
    delete held[id];
    changed = true;
  }
  const inNow = (fid: string) => {
    const f = files.get(fid);
    return f && "file" in f ? f.file : null;
  };
  const missingOf = (h: Held) => (h.send && !h.files.length && !h.added ? [""] : h.later ? [] : h.files.filter((fid) => !inNow(fid)));
  // in the order they were sent, in whatever chat each is now (New chat and opening an earlier one don't move them)
  for (const id of Object.keys(held)) {
    const h = held[id];
    if (!h) continue;
    const list = everyChat(conv).find((l) => l.some((m) => m.id === id))!;
    const i = list.findIndex((m) => m.id === id);
    const m = list[i]!;
    const asked = list.find((x) => x.id === h.ask);
    for (const f of asked?.files ?? []) if (f.uploading && inNow(f.id)) {
      delete f.uploading;
      changed = true;
    }
    // a send waits for the dock to start its upload first; a `later` turn starts while its videos go on uploading
    const missing = missingOf(h);
    // a scheduled run being written in its own chat goes first there too
    const runningBefore = list.slice(0, i).some((x) => x.status === "thinking" && !held[x.id]);
    let wait: AssistantMessage["wait"];
    if (missing.length) {
      // a file between its last part and its meta (being joined) has neither: only the clock says it is lost
      const last = Math.max(h.at, ...missing.map((id) => {
        const f = files.get(id);
        return f && "at" in f ? f.at : 0;
      }));
      if (t - last >= WAIT_MS) {
        if (endHeld(username, m, "lost")) void pump(username);
        changed = true;
        continue;
      }
      soonest = Math.min(soonest, last + WAIT_MS);
      wait = m.send
        ? { for: "videos", videos: 1, text: `Sending "${m.send.name}" to ${m.send.to}` }
        : { for: "videos", videos: missing.length, text: `Waiting for ${missing.length === 1 ? "a video" : `${missing.length} videos`} to upload` };
    } else if (h.fromTurn) {
      // sibling sends from the same turn settle together into one resumed reply
      const waitingSiblings = Object.keys(held).filter((sid) => sid !== id && held[sid]?.fromTurn === h.fromTurn && list.some((x) => x.id === sid) && missingOf(held[sid]!).length > 0);
      if (waitingSiblings.length) {
        wait = {
          for: "videos",
          videos: waitingSiblings.length,
          text: waitingSiblings.length === 1 ? "Waiting for the last file to finish sending" : `Waiting for ${waitingSiblings.length} more files to finish sending`,
        };
      }
    }
    if (!wait && !missing.length && asked?.adds?.length) {
      // its Media Library adds: one that is gone ends it; else it waits, with no clock, until every one is ready
      const gone = asked.adds.filter((a) => adds.get(a.id) === "gone");
      if (gone.length) {
        endHeld(username, m, "removed", gone.map((a) => a.name));
        changed = true;
        continue;
      }
      for (const a of asked.adds) {
        const now = adds.get(a.id);
        if (typeof now === "object" && a.assetId !== now.assetId) {
          a.assetId = now.assetId;
          changed = true;
        }
      }
      wait = addsWait(asked.adds, adds);
      if (wait) {
        look = ADDS_POLL.ms;
        // a file that stopped is told once, as a failed reply is: it waits for its Retry
        if (wait.failed && JSON.stringify(m.wait) !== JSON.stringify(wait)) attend(username, m.id, "failed", wait.text);
      }
    }
    const computer = h.reconnect?.computer ?? (asked?.woke ? routeOf(username, h.admin, h.ai)?.device : undefined);
    if (!wait && computer && deviceOf(computer) && !isOnline(computer)) {
      wait = { for: "computer", text: "Waiting for your computer to reconnect" };
      const waiting = waitingForComputer.get(username) ?? new Set<string>();
      waiting.add(computer);
      waitingForComputer.set(username, waiting);
    }
    if (!wait && (runningBefore || stalled.has(list))) wait = { for: "reply", text: "Waiting for the reply before it" };
    else if (!wait && busy >= MAX_RUNNING) wait = { for: "reply", text: `Waiting: ${MAX_RUNNING} other chats are working` };
    if (wait) {
      if (JSON.stringify(m.wait) !== JSON.stringify(wait)) {
        m.wait = wait;
        changed = true;
      }
      stalled.add(list);
      continue;
    }
    // During a deploy two processes can see the same finished add or interrupted turn.
    // Both must claim the same original interruption even if each allocated its own new reply.
    if (asked?.adds?.length || h.reconnect) {
      const claim = h.reconnect ? `continue:${h.reconnect.turn}` : id;
      if (!libraryDb().prepare("INSERT OR IGNORE INTO chat_starts (reply, at) VALUES (?, ?)").run(claim, t).changes) {
        // taken: another process is starting it now, or the one that took it stopped before it saved, and the reply
        // still waits here. A claim over a minute old on a reply not started is the second: it ends, saying to send again
        // (never started a second time: its first start may have reached the AI)
        const at = (libraryDb().prepare("SELECT at FROM chat_starts WHERE reply = ?").get(claim) as { at: number } | undefined)?.at ?? t;
        if (t - at > CLAIM_STALE.ms) {
          endHeld(username, m, "stalled");
          changed = true;
          continue;
        }
        look = Math.min(look, CLAIM_STALE.ms);
        stalled.add(list);
        continue;
      }
    }
    if (asked?.adds?.length) {
      const title = libraryDb().prepare("SELECT title FROM assets WHERE id = ?");
      const have = new Set((asked.clips ?? []).map((c) => c.versionId));
      asked.clips = [...(asked.clips ?? []), ...asked.adds.map((a) => adds.get(a.id) as Intake).filter((i) => !have.has(i.versionId)).map((i) => ({ id: i.assetId, versionId: i.versionId, title: (title.get(i.assetId) as { title: string }).title }))];
    }
    // merge any ready sibling sends from the same turn into this single resumed reply
    const extraSends: Array<{ reply: AssistantMessage; h: Held; files: AssistantFile[] }> = [];
    if (h.fromTurn) {
      for (const sid of Object.keys(held)) {
        if (sid === id || held[sid]?.fromTurn !== h.fromTurn) continue;
        const sm = list.find((x) => x.id === sid);
        if (!sm) continue;
        const sh = held[sid]!;
        extraSends.push({ reply: sm, h: sh, files: sh.files.flatMap((fid) => inNow(fid) ?? []) });
        delete held[sid];
        const sIdx = list.indexOf(sm);
        if (sIdx >= 0) list.splice(sIdx, 1);
      }
    }
    // one that can't start ends there, and the next may start in its place
    const started = startHeld(username, conv, list, list.indexOf(m), h, h.files.flatMap((fid) => inNow(fid) ?? []), extraSends);
    if (started) {
      busy++;
      starting.push(started);
    }
    changed = true;
  }
  if (changed) {
    save(username);
    tell(username);
  }
  const wakes = getWakes();
  clearTimeout(wakes.get(username));
  wakes.delete(username);
  const next = Math.min(soonest - t + 1000, look);
  if (next < Infinity && !leaving) wakes.set(username, setTimeout(() => void pump(username), Math.min(next, 2 ** 31 - 1)).unref());
  // a reply that started is with its computer once what it knows is read: whoever sent it gets their answer after that
  await Promise.allSettled(starting);
}

/** One landed send's resume instruction line for the AI. */
function sentLine(reply: AssistantMessage, h: Held, file?: AssistantFile): string | undefined {
  const sendArgs = [
    h.sound ? `sound: ${h.sound}` : "",
    h.sendName ? `name: ${JSON.stringify(h.sendName)}` : "",
    h.versionOf ? `version_of: ${JSON.stringify(h.versionOf)}` : "",
  ].filter(Boolean);
  return h.added
    ? `"${reply.send?.name ?? "The file"}" is in the Media Library now${h.sound ? ` (in ${SOUNDS[h.sound].folder})` : ""}, read where it is on the user's computer (version_id ${h.added}): don't use_file it again; carry on with the rest of what the user asked.`
    : h.send && file
      ? `"${file.name}" is on this server now, file id ${file.id}: carry on, use_file with it to ${h.send}${sendArgs.length ? ` (${sendArgs.join(", ")})` : ""}, then the rest of what the user asked.`
      : undefined;
}

/**
 * A waiting turn starts, with what it was sent with: its prompt is the chat up to its own message. What it knows of its
 * workspace is read now (turnKnows), and that read is what it returns. false: it ended instead.
 */
function startHeld(
  username: string,
  conv: Conv,
  list: AssistantMessage[],
  i: number,
  h: Held,
  files: AssistantFile[],
  extraSends: Array<{ reply: AssistantMessage; h: Held; files: AssistantFile[] }> = [],
): Promise<unknown> | false {
  const reply = list[i]!;
  const asked = list.find((x) => x.id === h.ask);
  delete conv.held![reply.id];
  reply.wait = undefined;
  // the chat's own AI; one that can't run any more (removed, turned off) answers on the default instead of failing
  const route = (h.ai && routeOf(username, h.admin, h.ai)) || routeOf(username, h.admin);
  if (h.reconnect && (route?.device !== h.reconnect.computer || route.instance.id !== h.ai?.instance)) {
    markError(reply, "The computer or AI for this work changed. Check the existing files before continuing.");
    return false;
  }
  if (!route || !asked) {
    Object.assign(reply, { status: "error", text: route ? "Message not found" : "Needs an AI provider" });
    sayLater(username, reply.id);
    attend(username, reply.id, "failed", reply.text);
    return false;
  }
  reply.ai = aiOf(route);
  // Recheck the job after the queue, even across a server restart.
  if (!h.fromTurn && asked.resumeOf) {
    const job = latestJob(list.slice(0, list.indexOf(asked)));
    if (!job?.resumable || job.reply.id !== asked.resumeOf) {
      reply.status = "done";
      reply.text = job ? jobStatus(job) : "I can’t verify any earlier work in this chat.";
      delete reply.ai;
      sayLater(username, reply.id);
      return false;
    }
    const original = { ...job.original, text: promptWords(username, job.original, true) };
    h.fit = resumeNote({ ...job, original }, marks(username, job.original, true));
  }
  const images = (asked.images ?? []).flatMap((im) => {
    const f = imageFile(username, im.id);
    return f ? [{ name: im.name, type: f.type, data: readFileSync(f.file).toString("base64"), bytes: Buffer.alloc(0) }] : [];
  });
  const sendBatch = [{ reply, h, files }, ...extraSends];
  const landed = new Set(sendBatch.map((s) => s.reply.send?.path).filter((p): p is string => !!p));
  const local = (asked.localFiles ?? []).filter((p) => !landed.has(p));
  const allFiles = sendBatch.flatMap((s) => s.files);
  const allFileIds = sendBatch.flatMap((s) => s.h.files);
  const sentLines = sendBatch.flatMap((s) => {
    const line = sentLine(s.reply, s.h, s.files[0]);
    return line ? [line] : [];
  });
  const sendErrors = [...new Set(sendBatch.flatMap((s) => s.h.sendErrors ?? []))];
  const fix = sendBatch.some((s) => s.h.fixable)
    ? `\nFix what you can and send again: a file this Mac cannot read is outside your working folder and this workspace's ${FOLDER_LABELS.footage} and ${FOLDER_LABELS.library} folders (a Connected drive is outside them too), so copy it into one of them (a finished video into the ${FOLDER_LABELS.library} folder) and use_file that path. Never send a file the user cancelled again. Tell the user only what you can't fix.`
    : "";
  if (sendErrors.length) sentLines.push(`Some files could not be sent:\n${sendErrors.map((e) => `- ${e}`).join("\n")}${fix}`);
  const sent = sentLines.length ? sentLines.join("\n") : undefined;
  const uploading = (asked.files ?? []).filter((f) => f.uploading).map(({ id, name }) => ({ id, name }));
  let pasted = h.pasted;
  let pasteSource = asked.id;
  const projectFiles: Record<string, string> = {};
  const chat = productionChat(list.slice(0, i + 1), asked, reply);
  let production = "";
  try {
    if (pasted.length) keepPastes(username, asked.id, pasted);
    else if (asked.pasted?.length && UUID.test(asked.id)) {
      // Retry reuses the question, including its inline file references.
      const saved: AssistantPaste[] = JSON.parse(readFileSync(pasteFile(username, asked.id), "utf8"));
      if (saved.length !== asked.pasted.length || saved.some((p, i) => p.name !== asked.pasted![i] || typeof p.text !== "string"))
        throw new Error("Incomplete paste");
      pasted = saved;
    } else if (asked.resumeOf || asked.woke) {
      const original = latestJob(list.slice(0, i + 1))?.original;
      if (original?.pasted?.length && UUID.test(original.id)) {
        const file = pasteFile(username, original.id);
        if (existsSync(file)) {
          pasteSource = original.id;
          pasted = JSON.parse(readFileSync(file, "utf8")) as AssistantPaste[];
        }
      }
    }
    production = productionNote(username, chat, projectFiles);
  } catch {
    markError(reply, "Could not save or read the pasted text. Check the storage folder and try again.");
    return false;
  }
  const input: TurnInput = { text: asked.text, images, pasted, fileIds: allFileIds, files: allFiles, uploading, paths: asked.folders ?? [], local, clipIds: [], clips: asked.clips ?? [], refInputs: [], refs: asked.refs ?? [], pasteSource, projectFiles, context: h.context, note: [sent, h.fit, h.designEdits, production].filter(Boolean).join("\n") || undefined };
  if (h.context?.mac) fromMac.add(reply.id);
  if (h.context) pages.set(reply.id, h.context);
  if (pasted.length && pasteSource === asked.id) pastedFor.set(reply.id, { ask: h.ask, texts: pasted.map((p) => p.text) });
  const knows = turnKnows(username, reply.id);
  // All drivers receive active & recent referenced image attachments cleanly; only Claude gets the Read tool hint.
  const keeps = true;
  const ownerChat = chatForList(conv, list);
  const hasReadTool = route.instance.driver === "claude";
  const separate = chat.length < i + 1;
  const full = promptFor(username, chat, input, keeps, { ledger: separate ? undefined : ownerChat?.ledger, hasReadTool, historyTool: hasTools(route) });
  // the CLI keeps the chat in a session on the Mac: a turn that reopens it is sent only what came after its last reply
  const keeping = keepsSession(route);
  const again = keeping ? reopen(ownerChat?.session, route, chat, reply.id) : undefined;
  const session = keeping ? { key: separate ? chat[0]!.id : ownerChat?.id ?? reply.id, resume: again?.id, fork: again?.fork, full } : undefined;
  const prompt = again ? promptFor(username, again.since, input, keeps, { hasReadTool, all: chat }) : full;
  void runTurn(username, reply.id, route, h.url, prompt, knows, filesFor(username, chat, asked.id, input, keeps), !!asked.internal, session).then(() => {
    // a usage limit stopped it: what it needs to carry on when the limit resets (pump)
    if (!messageOf(username, reply.id)?.limit?.until) return;
    const ctx = keptContext(h.context);
    (load(username).resume ??= {})[reply.id] = { url: h.url, admin: h.admin, ...(h.ai ? { ai: h.ai } : {}), ...(ctx ? { context: ctx } : {}) };
    save(username);
    void pump(username);
  });
  return knows;
}

/**
 * use_file on a file the user dropped in the Mac app (a path), from a reply in the dock, on a server that isn't on their
 * computer: the file has to be sent here first. A reply that carries on goes after this one, waiting for it (`send`); the
 * dock uploads that one file and names its upload (POST /sends/:reply). Its name; null when no chat has that reply or
 * nobody is at it (a scheduled run): the tool then answers as it would without a chat.
 */
export interface AskSendOptions {
  sound?: Sound;
  name?: string;
  versionOf?: string;
}

export async function askSend(
  user: SessionUser,
  turn: string,
  url: string,
  p: string,
  to: AssistantFileUse,
  opts: Sound | AskSendOptions = {},
): Promise<string | null> {
  const { sound, name: customName, versionOf } = typeof opts === "string" ? { sound: opts, name: undefined, versionOf: undefined } : opts;
  const conv = load(user.username);
  const list = everyChat(conv).find((l) => l.some((m) => m.id === turn));
  const i = list?.findIndex((m) => m.id === turn) ?? -1;
  const asked = list?.slice(0, Math.max(i, 0)).reverse().find((m) => m.role === "user");
  if (!list || !asked || unattended(user.username, turn)) return null;
  if (!fromMac.has(turn)) {
    throw new Error("This file is on a Mac, but this chat isn't open in the Creator Toolset Mac app. Open Creator Toolset on your Mac (or drop the file into chat) and try again.");
  }
  const name = path.basename(p);
  // one send per file and tool while it waits
  if (list.some((m) => m.status === "thinking" && m.send?.path === p && m.send.to === USE_NAMES[to])) return name;
  if (everyChat(conv).flat().filter((m) => m.status === "thinking").length > MAX_WAITING) throw new Error("Too many messages are waiting for an answer: try again once they are answered.");
  const reply: AssistantMessage = { id: randomUUID(), role: "assistant", text: "", at: Date.now(), status: "thinking", send: { path: p, name, to: USE_NAMES[to] } };
  list.push(reply);
  const context = pages.get(turn);
  (conv.held ??= {})[reply.id] = {
    ask: asked.id,
    files: [],
    pasted: [],
    ...(context ? { context } : {}),
    url,
    admin: user.role === "admin",
    at: reply.at,
    send: to,
    fromTurn: turn,
    ...(sound ? { sound } : {}),
    ...(customName ? { sendName: customName } : {}),
    ...(versionOf ? { versionOf } : {}),
    ai: chatWith(conv, turn)?.ai,
  };
  save(user.username);
  void pump(user.username);
  return name;
}

/**
 * A minute after boot, when the process before this one is surely gone and every computer has posted about what it is
 * writing: a kept reply nobody posted about is taken up anyway (it then ends as "The Mac stopped answering" unless a
 * post comes), and a chat read while that process still answered is read again, since a reply may have ended there.
 */
export function settleAfterRestart(): void {
  adoptKept(() => true);
  const cache = getCache();
  for (const [username, conv] of [...cache]) {
    if (!everyChat(conv).flat().some((m) => m.status === "thinking" && !conv.held?.[m.id] && !runsOf(username).has(m.id))) continue;
    cache.delete(username);
    load(username);
    tell(username);
  }
}

/** At boot: the accounts whose conversation file has turns waiting carry on (a test calls it to stand for a restart). */
export function resumeFromDisk(): void {
  // answers kept for a caller that is gone are dropped; a reply's own waits for its computer's next post, since the
  // process before this one may still be answering it (a deploy's reload overlaps the two)
  dropUnowned();
  setTimeout(settleAfterRestart, SILENT_MS + 5_000).unref();
  let names: string[] = [];
  try {
    names = readdirSync(dirOf()).filter((f) => f.endsWith(".json"));
  } catch {
    return;
  }
  const cache = getCache();
  for (const f of names) {
    const text = readFileSync(path.join(dirOf(), f), "utf-8");
    if (!text.includes('"held":{"') && !text.includes('"resume":{"') && !text.includes('"pendingResume":') && !text.includes('"pendingWake":') &&
        !text.includes('"interrupted":true') && !text.includes('"handoff":true') && !(text.includes('"status":"thinking"') && (text.includes('"checkpoint":') || text.includes('"completed":') || text.includes('"Running a command"')))) continue;
    const username = f.slice(0, -5);
    cache.delete(username);
    void pump(username);
  }
}

/* ---- scheduled runs (api/automations.ts): a task's prompt and its reply, as a turn in one of the account's chats ---- */

const chatOf = (conv: Conv, id: string | undefined): Chat | null =>
  !id ? null : conv.id === id ? (conv as Chat) : (conv.past?.find((p) => p.id === id) ?? null);

/** The name of the chat a reply is written in (its title in the list), or null: the Imports/ folder its files go into. */
export function chatNameOfTurn(username: string, turn: string): string | null {
  const conv = load(username);
  const chat = [{ title: conv.title, messages: conv.messages }, ...(conv.past ?? [])].find((c) => c.messages.some((m) => m.id === turn));
  return chat ? (chat.title ?? titleOf(chat.messages)) : null;
}

/** The chat a message is in (the chat a scheduled task was made from: the reply that made it). */
export function chatOfTurn(username: string, turn: string): string | null {
  const conv = load(username);
  if (conv.messages.some((m) => m.id === turn)) return conv.id!;
  return conv.past?.find((p) => p.messages.some((m) => m.id === turn))?.id ?? null;
}

/**
 * What the person typed themselves in the chat a reply is being written in, newest first, among the messages its
 * prompt carries. A quote to remember is checked against these alone (api/memory.ts): never a reply, a note, a
 * paste or a highlight, never a scheduled task's prompt (an AI may have written it), and never an answer button
 * they pressed (offer_choices: the AI wrote those words). null for a reply that is not being written, or one of a
 * scheduled run.
 */
export function saidInChat(username: string, turn: string, scope: "history" | "turn" = "history"): Array<{ id: string; text: string; at: number }> | null {
  const list = everyChat(load(username)).find((l) => l.some((m) => m.id === turn && m.status === "thinking"));
  if (!list || unattended(username, turn)) return null;
  // Delivered steering is moved immediately before the reply by acceptHeld.
  // Later status checks and queued requests have not been sent to this worker.
  const sent = (scope === "turn" ? list.slice(0, list.findIndex(m => m.id === turn)) : list).filter(m => m.status !== "thinking");
  let start = 0;
  if (scope === "turn") {
    start = sent.length - 1;
    while (start > 0 && (sent[start]!.role !== "user" || sent[start]!.steerOf === turn)) start--;
  }
  const typed = (m: AssistantMessage, i: number) => m.role === "user" && !m.task && !m.internal && !m.woke &&
    (!sent[i - 1]?.choices?.includes(m.text) || (scope === "turn" && m.text === SKILL_DRAFT_CHOICE));
  return sent.map((m, i) => (i >= start && typed(m, i) ? { id: m.id, text: m.text, at: m.at } : null)).slice(-HISTORY).filter((m) => !!m).reverse();
}
/**
 * What the person gave the chat a reply is written in, for folder_list (POST /folder-list): the folders they
 * dropped or chose there (and the folders of videos dropped by path), and the words they typed. null as saidInChat.
 */
function chatGave(username: string, turn: string): { folders: string[]; said: string[] } | null {
  const said = saidInChat(username, turn);
  const list = everyChat(load(username)).find((l) => l.some((m) => m.id === turn && m.status === "thinking"));
  if (!said || !list) return null;
  const folders = list.flatMap((m) => (m.role === "user" ? [...(m.folders ?? []), ...(m.localFiles ?? []).map((f) => path.dirname(f))] : []));
  return { folders, said: said.map((m) => m.text) };
}
/**
 * The long texts the person pasted into the box with the message a reply answers (each went beside the message as a
 * file, never in its text), while that reply is being written. A style's own words may be taken from one, word for
 * word (api/editor/own-words.ts), and nothing else may: a quote to remember is checked against saidInChat alone. The
 * message is held to what typed words are held to: the person's own, in the chat the reply is written in, not a
 * scheduled task's prompt and not an answer button. A paste of an earlier message or of another chat is not here: the
 * texts are kept for the one reply they came with. null as saidInChat; empty when the message carried none.
 */
export function pastedInChat(username: string, turn: string): string[] | null {
  const list = everyChat(load(username)).find((l) => l.some((m) => m.id === turn && m.status === "thinking"));
  if (!list || unattended(username, turn)) return null;
  const kept = pastedFor.get(turn);
  const sent = list.filter((m) => m.status !== "thinking");
  const i = sent.findIndex((m) => m.id === kept?.ask);
  const asked = sent[i];
  if (!kept || !asked || asked.role !== "user" || asked.task || asked.internal || asked.woke || sent[i - 1]?.choices?.includes(asked.text)) return [];
  return kept.texts;
}

/**
 * The pictures the person sent in the chat a reply is being written in, oldest first: each one's id and its file. Null
 * when that reply is not being written, or nobody is there (a scheduled run). The assistant's animation_style_save
 * adds the newest of them to a style as inspirations (api/editor/animation-styles.ts).
 */
export function picturesInChat(username: string, turn: string): Array<{ id: string; file: string }> | null {
  const list = everyChat(load(username)).find((l) => l.some((m) => m.id === turn && m.status === "thinking"));
  if (!list || unattended(username, turn)) return null;
  return list
    .filter((m) => m.role === "user" && !m.task && !m.internal && !m.woke)
    .flatMap((m) => m.images ?? [])
    .flatMap((im) => {
      const found = imageFile(username, im.id);
      return found ? [{ id: im.id, file: found.file }] : [];
    });
}
/** The check a quote is held to against those; a style's own text is held to it too (api/editor/own-words.ts). */
export { foundIn } from "./lib/memory";

/** A reply is being written in this chat now: a run waits for it to end. */
export function chatBusy(username: string, chat: string | undefined): boolean {
  return !!chatOf(load(username), chat)?.messages.some((m) => m.status === "thinking");
}

/**
 * One scheduled run as a turn: the prompt goes in as the user's message (marked with its task), the reply streams in
 * under it, and the dock shows both like any other turn. `chat` is the chat to post in; gone or absent, a new chat
 * named after the task starts among the earlier chats (the open one is left alone). `fresh`: the reply sees only this
 * prompt, not the chat's earlier messages. Stop by its reply id stops it (in the open chat, the dock's Stop too). It runs
 * beside other chats' replies, counts toward MAX_RUNNING and never waits for it. Resolves with the chat and the
 * answer; rejects with the reason when the run fails. `workspace`: the one the task was made for. The run's chat is
 * that workspace's, as a chat started by hand is the one picked for it, so the reply's tools work there (mcp.ts)
 * whatever the app has open, and the reply is told its context (workspaceNote). A task for no workspace runs as before.
 */
export async function runInChat(
  username: string,
  o: { chat?: string; task: { id: string; name: string }; prompt: string; preface: string; fresh: boolean; route: Route; url: string; workspace?: string; ai?: Selection; cancel?: AbortSignal },
): Promise<{ chat: string; text: string }> {
  const conv = load(username);
  let chat = chatOf(conv, o.chat);
  if (!chat) {
    chat = { id: randomUUID(), messages: [], title: o.task.name, task: o.task.id, ...(o.ai ? { ai: o.ai } : {}) };
    keepPast(username, conv, [chat, ...(conv.past ?? [])]);
  }
  // a new chat is the task's workspace's; one it continues stays where it is (a task never moves a chat)
  if (o.workspace) chat.workspace ??= o.workspace;
  const now = Date.now();
  const asked: AssistantMessage = { id: randomUUID(), role: "user", text: o.prompt, at: now, task: o.task };
  const reply: AssistantMessage = { id: randomUUID(), role: "assistant", text: "", at: now + 1, status: "thinking" };
  chat.messages.push(asked, reply);
  save(username);
  tell(username, reply.id);
  const hasReadTool = o.route.instance.driver === "claude";
  const full = `${o.preface}\n\n${promptFor(username, o.fresh ? [asked] : chat.messages, undefined, false, { ledger: o.fresh ? undefined : chat.ledger, hasReadTool, historyTool: hasTools(o.route) })}`;
  // a run that carries the chat on keeps its session as a dock turn does; a fresh one (its prompt alone) keeps none
  const keeping = !o.fresh && keepsSession(o.route);
  const again = keeping ? reopen(chat.session, o.route, chat.messages, reply.id) : undefined;
  const prompt = again ? `${o.preface}\n\n${promptFor(username, again.since, undefined, false, { hasReadTool, all: chat.messages })}` : full;
  const session = keeping ? { key: chat.id, resume: again?.id, fork: again?.fork, full } : undefined;
  const stop = new AbortController();
  // the task's own Stop (automations.ts) stops it as the dock's Stop does
  if (o.cancel?.aborted) stop.abort();
  else o.cancel?.addEventListener("abort", () => stop.abort(), { once: true });
  const chatId = chat.id; // `chat` may be the open one, whose id changes with a New chat
  runsOf(username).set(reply.id, stop);
  runAi.set(reply.id, o.ai);
  try {
    // the task's workspace as it is now: one the account can't open any more is their first brand's (workspaceNow)
    const memory = o.workspace ? await workspaceNote(username, await workspaceNow(username, () => chatOf(load(username), chatId))) : undefined;
    // stopped while that was read: nothing is asked of the Mac
    if (stop.signal.aborted) throw new Error("Stopped.");
    const text = await answerWithTools(username, o.route, o.url, prompt, {
      label: "Scheduled task",
      turn: reply.id,
      memory,
      background: true,
      cancel: stop.signal,
      ...(session ? { session } : {}),
      onDelta: (t) => replyDelta(username, reply.id, stop, t),
    });
    if (stop.signal.aborted) throw new Error("Stopped.");
    Object.assign(messageOf(username, reply.id) ?? {}, { status: "done", text });
    return { chat: chatId, text };
  } catch (e) {
    const m = messageOf(username, reply.id);
    const why = stop.signal.aborted ? "Stopped." : (e instanceof Error ? e.message : String(e)).slice(0, 300) || "The run failed.";
    if (stop.signal.aborted) {
      Object.assign(m ?? {}, { status: "done", text: m?.text ? `${m.text}\n\n*Stopped.*` : why, error: undefined });
    } else {
      markError(m, why);
    }
    // its chat, so a one-chat task keeps the chat a stopped or failed first run made (automations.ts)
    throw Object.assign(new Error(why), { chat: chatId });
  } finally {
    Object.assign(messageOf(username, reply.id) ?? {}, { took: Date.now() - reply.at });
    sayLater(username, reply.id);
    runsOf(username).delete(reply.id);
    runAi.delete(reply.id);
    const pendingSave = getPendingSave();
    const t = pendingSave.get(username);
    if (t) clearTimeout(t);
    pendingSave.delete(username);
    await saveReply(username, reply.id);
    tell(username, reply.id);
    // a message sent while it ran, in its chat, waited for it
    void pump(username);
  }
}

assistantApp.use("*", async (c, next) => {
  const u = c.get("user");
  return u.role === "visitor" ? c.json({ error: "Sign in with an account to use the assistant" }, 403) : next();
});

assistantApp.get("/", (c) => {
  const u = c.get("user");
  return c.json(view(u.username, u.role === "admin"));
});

/** `p` written in `text` as a whole path: followed by nothing, a space or a stop, never by more of a name ("/A" in "/A/B" or "/AB" is not). */
const typedIn = (text: string, p: string) => {
  for (let i = text.indexOf(p); i >= 0; i = text.indexOf(p, i + 1)) if (/^\/?(?:[\s,;!?)"'`\]]|\.(?=[\s,;!?)"'`\]]|$)|$)/.test(text.slice(i + p.length))) return true;
  return false;
};

/**
 * POST /folder-list { path, depth?, match? } → FolderListing: what is inside a folder on one of this person's computers,
 * subfolders too (lib/folder-list.ts), for the assistant's folder_list. Only a folder the workspace keeps in Settings →
 * Storage, one the person dropped, chose or typed in the chat the reply is written in, or one inside those: with none
 * of that the AI does not go looking through drives (MAC_NOTE). The computer that holds it walks it: this one when the
 * server runs there and may read its folders (watchAllowed), else a Mac of theirs (the Storage folder's own, or for a
 * folder from the chat, any of theirs that is on).
 */
assistantApp.post("/folder-list", async (c) => {
  const u = c.get("user");
  const b = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  const raw = typeof b?.path === "string" ? b.path.trim().slice(0, 1000) : "";
  const depth = Math.min(FOLDER_LIST.depth, Math.max(1, Number.isInteger(b?.depth) ? (b!.depth as number) : FOLDER_LIST.depth));
  const match = typeof b?.match === "string" ? b.match.slice(0, 200) : "";
  const newest = b?.newest === true;
  const here = watchAllowed(u.username);
  // "~/…" is the home folder of the computer that holds it: this one's when the server may read its folders, else the Mac's own
  const full = (p: string) => (here && (p === "~" || p.startsWith("~/")) ? path.join(os.homedir(), p.slice(1)) : p).normalize("NFC").replace(/(.)\/+$/, "$1");
  const asked = full(raw);
  if (!/^(\/|~\/)/.test(asked) || asked.split("/").includes("..")) return c.json({ error: "Give the folder's full path on the computer it is on." }, 400);

  const turn = jobTurn(c.req.header("authorization"));
  const ws = await workspaceOfTurn(u.username, turn);
  const inWs = ws ? await inProjectOf(u, ws) : await inCurrentWorkspace(u);
  const devices = listDevices((d) => d.owner === u.username);
  const allStorage = withMounts(
    (await storageOf(u.username)).folders,
    devices.map((d) => ({ id: d.id, disks: d.report?.machine?.disks })),
  );
  const kept = allStorage.filter((f) => folderIn(f, inWs));
  const gave = turn ? chatGave(u.username, turn) : null;
  const rankOf = (h: string): { host?: string; rank: number } => {
    if (h === THIS_COMPUTER) return { host: h, rank: here ? 0 : 3 };
    if (here && isThisMachine(h)) return { host: h, rank: 0 };
    // a plug-in's folder may name its computer in its own words: then any Mac of theirs that is on walks it
    if (!deviceOf(h)) return { host: undefined, rank: 2 };
    return { host: h, rank: noMacFor(u.username, h) === null ? 1 : 3 };
  };
  const picks: { host?: string; path: string; drive: boolean; rank: number }[] = [];
  for (const f of kept) {
    const roots = [{ host: f.origin.host, path: full(f.origin.path) }, ...Object.entries(f.reach).map(([host, r]) => ({ host, path: full(r.path) }))];
    let rel: string | null = null;
    for (const r of roots) {
      rel = inside(asked, r.path);
      if (rel !== null) break;
    }
    if (rel === null) continue;
    for (const r of roots) {
      const { host, rank } = rankOf(r.host);
      picks.push({ host, path: joinRoot(r.path, rel), drive: rel === "", rank });
    }
  }
  picks.sort((a, b) => a.rank - b.rank);
  const own = picks[0];
  // Connected external drives (/Volumes/...) on online Macs that hold no workspace Storage folder: allowed once this
  // workspace has Settings → Folders (e.g. a camera card plugged in for ingest), never before setup or across workspaces.
  const openDisk = kept.length ? openVolumes(u.username, allStorage).find((v) => within(asked, full(v.path))) : undefined;
  // a path the person typed: it, or a folder it is in, written whole in their words
  const named = asked.split("/").some((_, i, parts) => i > 1 && !!gave?.said.some((t) => typedIn(t.normalize("NFC"), parts.slice(0, i + 1).join("/"))));
  if (!own && !openDisk && !gave?.folders.some((f) => within(asked, full(f))) && !named) {
    return c.json(
      {
        error: kept.length
          ? `That folder is not one of this workspace's (${kept.map((f) => f.origin.path).join(", ")}) and the user did not give it in this chat: ask them for it (ask_folder).`
          : "This workspace has no folders in Settings → Folders yet, so drives are not searched: offer to open Settings → Folders (/settings/folders) to add its Media folders, or ask for the folder (ask_folder).",
      },
      400,
    );
  }
  const walkPath = own?.path ?? asked;
  // a workspace's own Storage folder or mounted external drive may be a drive's own top folder; nothing else may
  const drive = (own?.drive ?? false) || (!!openDisk && full(openDisk.path) === asked);
  const host = own ? own.host : openDisk?.deviceId;
  try {
    if (here && (!host || host === THIS_COMPUTER || isThisMachine(host))) {
      const f = await folderHere(walkPath, drive);
      if ("error" in f) return c.json({ error: f.error }, 400);
      const walk = await walkFolder(f.real, depth);
      return c.json(listing(f.real, walk, match, knownDurations(f.real, walk), newest));
    }
    if (host === THIS_COMPUTER) return c.json({ error: "That folder is on the computer this server runs on, which may not read it for this account." }, 400);
    return c.json(listing(walkPath, await walkOnMac(u.username, walkPath, depth, drive, host), match, {}, newest));
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : String(e) }, 400);
  }
});

/** A message in the open chat (POST /turn), or with `chatId` in that chat, which stays where it is (POST /chats/:id/turn). */
async function sendTurn(c: Context<{ Variables: AuthVars }>, chatId?: string, about?: string) {
  const u = c.get("user");
  const target = () => (chatId === undefined ? (load(u.username) as Chat) : chatOf(load(u.username), chatId));
  if (!target()) return c.json({ error: "Chat not found" }, 404);
  let input: TurnInput;
  const body = await c.req.json().catch(() => null);
  try {
    input = parseTurn(body);
  } catch (e) {
    return c.json({ error: (e as Error).message }, 400);
  }
  // a video may still be uploading (the caller's own upload): the message goes now and its turn waits for the file
  const files: NonNullable<AssistantMessage["files"]> = [];
  input.fileIds = [...new Set(input.fileIds)];
  for (const id of input.fileIds) {
    const f = await uploadOf(u.username, id);
    if (!f) return c.json({ error: "A video was not found: add it again" }, 400);
    files.push("file" in f ? { id, name: f.file.name } : { id, name: f.name, uploading: true });
  }
  // the iPhone app's files are Media Library adds, sent by its upload road: only the caller's own uploads
  const adds: AssistantAdd[] = [];
  for (const id of input.uploadIds ?? []) {
    const up = libraryDb().prepare("SELECT filename, library_id FROM uploads WHERE id = ? AND created_by = ?").get(id, u.username) as { filename: string; library_id: string } | undefined;
    if (!up) return c.json({ error: "A file was not found: add it again" }, 400);
    adds.push({ id, name: up.filename, libraryId: up.library_id });
  }
  // the chat's workspace: its own once it has one, while the account can still open it (workspaceNow); a chat from
  // before chats had one is the first brand's, whichever window sends to it, as its list says (chatsOf); a new chat's
  // is the one picked for it, else the app's current
  const old = !!target()?.messages.length;
  const ws = (await workspaceNow(u.username, target)) ?? (old ? await workspaceOf(u.username) : await resolveProjectId(u, input.workspace));
  const inWs = <T,>(fn: () => Promise<T>) => (ws ? workspaceScope.run({ id: ws }, fn) : fn());
  // library clips dragged in: only the chat's workspace's, never one from another brand (nothing of them uploads)
  if (input.clipIds.length) {
    const clips = await inWs(() => clipsHere(u.username, input.clipIds));
    if (!clips) return c.json({ error: CLIP_ELSEWHERE }, 400);
    input.clips = clips;
  }
  // tagged workspace items (`@` references, `/` skills, or a dragged library folder): verified in the chat's workspace
  if (input.refInputs.length) {
    const refs = await inWs(() => resolveRefs(u, input.refInputs, ws));
    if (!refs) return c.json({ error: REF_NOT_HERE }, 400);
    input.refs = refs;
  }
  // and only into the chat's workspace's library, as a clip dragged in
  if (adds.length) {
    const here = new Set((await inWs(() => librariesHere(u.username))).map((l) => l.id));
    if (adds.some((a) => !here.has(a.libraryId))) return c.json({ error: CLIP_ELSEWHERE }, 400);
  }
  // "Don't ask again" pressed under the fit question turns it off (only under that offer: the same words elsewhere don't)
  const lastReply = [...(target()?.messages ?? [])].reverse().find((m) => m.role === "assistant");
  const fitOff = input.text === FIT_OFF && !!lastReply?.choices?.includes(FIT_OFF) && lastReply.choices.includes(FIT_NEW);
  if (fitOff) writeWorkPrefs(u.username, { askFit: false });
  const project = await inWs(() => currentProject(u)).catch(() => undefined);
  const page = input.context?.path;
  let designEdits: string | undefined;
  let designRead: AssistantMessage["designRead"];
  if (page?.startsWith("/design/")) {
    const previous = (target()?.messages ?? []).filter((m) => m.role === "user" && !m.internal && !m.woke && !statusQuestion(m));
    const last = previous.at(input.again ? -2 : -1);
    const read = last?.designRead;
    const since = read && page.split(/[?#]/)[0] === "/design/" + read.id ? read.through : last?.at ?? 0;
    const { designerNote } = await import("./designs");
    try {
      const snapshot = await designerNote(u, ws, page, since);
      if (snapshot) {
        designEdits = snapshot.note;
        designRead = { id: snapshot.id, through: snapshot.through };
      }
    } catch {
      designEdits = "The Designer edit history could not be read.";
    }
  }
  const footage = files.length || adds.length || input.paths.length || input.local.length;
  // the project is named once: by the question whether dropped footage belongs there, else by its own line
  const fit = fitOff ? FIT_OFF_SAID : !project ? undefined : footage && readWorkPrefs(u.username).askFit !== false ? fitLine(project.name) : projectLine(project);
  const conv = load(u.username);
  if (everyChat(conv).flat().filter((m) => m.status === "thinking").length > MAX_WAITING) return c.json({ error: "Too many messages are waiting for a reply" }, 409);
  // Before an AI is connected: no model call, no job, no paid call of any kind (the server's keys included).
  const route = routeOf(u.username, u.role === "admin");
  if (!route) return c.json({ error: "Needs an AI provider", code: "NO_PROVIDER" }, 409);
  // an AI picked in the message box: one of this account's own that the assistant can run on
  if (input.ai && !routeOf(u.username, u.role === "admin", input.ai)) return c.json({ error: "That AI provider cannot be used here: pick another in the message box." }, 400);
  // read after the last await: a New chat meanwhile swaps what the open chat is
  const chat = target();
  if (!chat) return c.json({ error: "Chat not found" }, 404);
  if (input.resumeOf) {
    // Idempotent across double clicks, delivery retries and reconnects. Never look outside the named chat.
    const job = latestJob(chat.messages);
    if (chat.messages.some((m) => m.resumeOf === input.resumeOf) || (job?.reply.id === input.resumeOf && job.live))
      return c.json(view(u.username, u.role === "admin", chat));
    if (job?.reply.id !== input.resumeOf || !job.resumable || replyWorking(chat)) return c.json({ error: "This reply can no longer be resumed." }, 409);
  }
  // Retry: the question is asked again as it stands, not said a second time; the failed reply goes only when it holds
  // nothing (a card of work it started, its steps or a question stay)
  const failed = chat.messages.at(-1);
  let askAt = chat.messages.length - 2;
  while (askAt >= 0 && chat.messages[askAt]!.role === "assistant" && chat.messages[askAt]!.status === "error") askAt--;
  const lastAsk = failed?.role === "assistant" && failed.status === "error" && chat.messages[askAt]?.role === "user" ? chat.messages[askAt] : undefined;
  const again = input.again ? lastAsk : undefined;
  if (input.again && !again) return c.json({ error: "Nothing to retry" }, 404);
  const prevRoute = (chat.ai && routeOf(u.username, u.role === "admin", chat.ai)) || route;
  if (input.ai !== undefined) chat.ai = input.ai ?? undefined;
  const replyRoute = (chat.ai && routeOf(u.username, u.role === "admin", chat.ai)) || route;
  const now = Date.now();
  // whoever sends has seen the chat up to here: the reply to this is unread until they look again
  chat.seen = now;
  chat.workspace ??= ws;
  if (again && !statusQuestion(again) && !failed!.work?.length && !failed!.steps?.length && !failed!.action) chat.messages.pop();
  const prevReply = [...chat.messages].reverse().find((m) => m.role === "assistant");
  if (prevReply && !prevReply.ai && (prevRoute.instance.id !== replyRoute.instance.id || prevRoute.selection.model !== replyRoute.selection.model)) {
    prevReply.ai = aiOf(prevRoute);
  }
  const images = input.images.map((im) => saveImage(u.username, im, im.bytes));
  const offer = chat.messages.at(-1);
  const openingChoice = offer?.role === "assistant" && offer.choices?.includes(input.text)
    ? offer.media?.find(v => v.opening && v.title === input.text) : undefined;
  const asked: AssistantMessage = again ?? {
    ...(openingChoice ? { openingChoice } : {}),
    id: randomUUID(),
    role: "user",
    text: input.text,
    ...(input.inline ? { inline: input.inline } : {}),
    ...(input.resumeOf ? { resumeOf: input.resumeOf } : {}),
    at: now,
    ...(images.length ? { images } : {}),
    ...(input.pasted.length ? { pasted: input.pasted.map((p) => p.name) } : {}),
    ...(files.length ? { files } : {}),
    ...(adds.length ? { adds } : {}),
    ...(input.paths.length ? { folders: input.paths } : {}),
    ...(input.local.length ? { localFiles: input.local } : {}),
    ...(input.clips.length ? { clips: input.clips } : {}),
    ...(input.refs.length ? { refs: input.refs } : {}),
    ...(input.context?.selection ? { quote: input.context.selection } : {}),
  };
  // A status check makes no AI request and must leave unread Review comments for the next real instruction.
  if (statusQuestion(asked)) {
    // Respond now, even while the foreground turn is running. No command goes on its queue.
    const active = chat.messages.findIndex((m) => m.status === "thinking" && !m.wait);
    const job = latestJob(active === -1 ? chat.messages : chat.messages.slice(0, active + 1));
    const text = job ? jobStatus(job) : "I can’t verify any earlier work in this chat.";
    if (!again) chat.messages.push(asked);
    chat.messages.push({ id: randomUUID(), role: "assistant", text, at: now + 1, status: "done" });
    save(u.username);
    tell(u.username, asked.id);
    return c.json(view(u.username, u.role === "admin", chatId === undefined ? undefined : chat), 202);
  }
  chat.snooze = undefined; // a real request brings a chat back, a status check leaves its timer alone
  if (!again) Object.assign(asked, noteStamp(u.username, chat.messages, input));
  if (designRead) asked.designRead = designRead;
  const reply: AssistantMessage = { id: randomUUID(), role: "assistant", text: "", at: now + 1, status: "thinking", ai: aiOf(replyRoute) };
  chat.messages.push(...(again ? [] : [asked]), reply);
  if (!again && !input.resumeOf) {
    const refs = chatReferences(asked, input.pasted, chat.edit).filter(r => r.kind !== "observation");
    if (refs.length) {
      try {
        const pictures = new Map(images.map((im, i) => ["image:" + im.id, input.images[i]!]));
        const scope = { username: u.username, workspace: ws ?? "" };
        const saved = keepReferences(scope, refs, undefined, { chat: chat.id, message: asked.id }, pictures);
        for (const item of saved) void preserveAttachment(scope, item);
      } catch {
        console.warn("[assistant] Could not index references for message", asked.id);
      }
    }
  }
  const effectiveContext = input.context ?? chatContextOf(chat);
  if (chat.messages.length === 2 && chat.title === undefined && chat.id && namesOn()) {
    const attachments = [...files.map((f) => f.name), ...adds.map((a) => a.name), ...input.paths, ...input.local, ...input.images.map((im) => im.name), ...input.refs.map((r) => r.title)];
    void nameChat(u.username, chat.id, { text: input.text, project: project?.name, page: effectiveContext?.title, visible: effectiveContext?.visible, quote: effectiveContext?.selection, attachments }, chat.ai);
  }
  // every turn goes through the queue: one with nothing ahead and its videos in starts in this call (Stop counts on that)
  if (input.context?.path) chat.context = keptContext(input.context);
  (conv.held ??= {})[reply.id] = {
    ask: asked.id,
    // its videos are the question's own: Retry sends only the words
    files: again ? (again.files ?? []).map((f) => f.id) : input.fileIds,
    pasted: input.pasted,
    ...(effectiveContext ? { context: effectiveContext } : {}),
    url: `${publicOrigin(c)}/api/mcp`,
    admin: u.role === "admin",
    at: now,
    ...(designEdits ? { designEdits } : {}),
    ...(fit || about ? { fit: [fit, about].filter(Boolean).join("\n") } : {}),
    ...(input.later ? { later: true as const } : {}),
    ...(chat.ai ? { ai: chat.ai } : {}),
  };
  save(u.username);
  await pump(u.username);
  if (typeof body?.steer === "string") await steerHeld(u.username, body.steer, reply.id);
  return c.json(view(u.username, u.role === "admin", chatId === undefined ? undefined : (chatOf(load(u.username), chatId) ?? undefined)), 202);
}

assistantApp.post("/turn", (c) => sendTurn(c));

/* ---- a chat about one AI Editor edit (api/editor/chat.ts: the edit's thread on the phone, its chat on the web) ---- */

/** A reply opened this edit: one of its cards goes to the edit's page. */
const opened = (m: AssistantMessage, edit: string) =>
  !!edit && !!m.work?.some((w) => w.kind === "edit" && (w.href === `/editor/${encodeURIComponent(edit)}` || w.href.startsWith(`/editor/${encodeURIComponent(edit)}/`)));
const isAbout = (c: Chat, edit: string) => c.edit === edit || (c.edit === undefined && c.messages.some((m) => opened(m, edit)));
function chatsHere(conv: Conv): Chat[] {
  return [conv as Chat, ...(conv.past ?? [])];
}

/** The newest chat about an edit ("" = the AI Editor in general): one made for it, else one whose reply opened it (not a
 *  scheduled task's run). */
export function editChat(username: string, edit: string): Chat | null {
  const newest = (c: Chat) => c.messages.at(-1)?.at ?? c.made ?? 0;
  return chatsHere(load(username)).filter((c) => !c.task && isAbout(c, edit)).sort((a, b) => newest(b) - newest(a))[0] ?? null;
}

/** A new chat about that edit among the earlier ones (the open chat stays open), in the edit's workspace: its id. */
export function newEditChat(username: string, edit: string, title?: string, workspace?: string): string {
  const conv = load(username);
  const chat: Chat = { id: randomUUID(), messages: [], made: Date.now(), edit, ...(title ? { title } : {}), ...(workspace ? { workspace } : {}) };
  keepPast(username, conv, [chat, ...(conv.past ?? [])]);
  save(username);
  return chat.id;
}

/** A new conversation about an edit: its chats are let go of (they stay among the person's chats), the next message starts another.
 *  shortcut: a chat that opened several edits is let go of for all of them; keep a per-edit set if that bites. */
export function forgetEditChat(username: string, edit: string): void {
  const conv = load(username);
  for (const c of chatsHere(conv)) if (isAbout(c, edit)) c.edit = null;
  save(username);
  tell(username);
}

/** A message to that chat (the body is the assistant's turn: `text`, …); `about` tells its AI which edit it means. */
export const sendEditTurn = (c: Context<{ Variables: AuthVars }>, chatId: string, about: string) => sendTurn(c, chatId, about);

export interface StartEditTurnOpts {
  /** The draft this request targets, even if a different timeline was open in chat. */
  variant?: string;
  images?: AssistantImage[];
  pasted?: AssistantPaste[];
  files?: string[];
  /** Queue behind an in-flight reply in this edit's chat instead of returning null when busy. */
  queueIfBusy?: boolean;
}

/** True when startEditTurn can launch (or queue, when `queueIfBusy`) a turn on this edit's chat. */
export function canStartEditTurn(username: string, editId: string, admin: boolean, opts?: { queueIfBusy?: boolean }): boolean {
  if (!toolsUrl() || !routeOf(username, admin)) return false;
  if (opts?.queueIfBusy) return everyChat(load(username)).flat().filter((m) => m.status === "thinking").length <= MAX_WAITING;
  const existing = editChat(username, editId);
  if (existing && chatBusy(username, existing.id)) return false;
  return true;
}

/**
 * The server starts a turn in an edit's chat, with `text` as the prompt (Review's revise, the director's pass):
 * the same held turn a message makes, answered with the editor's tools. Returns the chat's id when started or queued,
 * or null when no AI is connected, no tools address is known, or the chat is answering already (unless `queueIfBusy`).
 */
export function startEditTurn(
  username: string,
  edit: { id: string; name: string; projectId?: string },
  text: string,
  admin: boolean,
  opts?: StartEditTurnOpts,
): string | null {
  const url = toolsUrl();
  if (!url || !routeOf(username, admin)) return null;
  const id = editChat(username, edit.id)?.id ?? newEditChat(username, edit.id, edit.name, edit.projectId);
  if (!opts?.queueIfBusy && chatBusy(username, id)) return null;
  const conv = load(username);
  const chat = chatOf(conv, id);
  if (!chat) return null;
  if (opts?.queueIfBusy && everyChat(conv).flat().filter((m) => m.status === "thinking").length > MAX_WAITING) return null;
  const now = Date.now();
  const savedImages: Array<{ id: string; name: string }> = [];
  for (const im of (opts?.images ?? []).slice(0, 12)) {
    if (!(im.type in IMAGE_EXT) || !im.data) continue;
    const bytes = Buffer.from(im.data, "base64");
    if (!bytes.length || bytes.length > MAX_IMAGE_BYTES) continue;
    savedImages.push(saveImage(username, im, bytes));
  }
  const pasted = (opts?.pasted ?? []).slice(0, MAX_PASTES).filter((p) => typeof p.text === "string");
  const fileIds = [...new Set((opts?.files ?? []).slice(0, MAX_FILES).filter((fid) => typeof fid === "string" && fid))];
  const asked: AssistantMessage = {
    id: randomUUID(),
    role: "user",
    text,
    at: now,
    woke: true,
    internal: true,
    ...(savedImages.length ? { images: savedImages } : {}),
    ...(pasted.length ? { pasted: pasted.map((p) => p.name) } : {}),
  };
  const reply: AssistantMessage = { id: randomUUID(), role: "assistant", text: "", at: now + 1, status: "thinking" };
  chat.messages.push(asked, reply);
  const previous = chatContextOf(chat);
  const editPath = "/editor/" + encodeURIComponent(edit.id);
  const context = opts?.variant
    ? { ...previous, path: editPath + "/" + encodeURIComponent(opts.variant), title: edit.name }
    : previous ?? { path: editPath, title: edit.name };
  (conv.held ??= {})[reply.id] = {
    ask: asked.id,
    files: fileIds,
    pasted,
    context,
    url,
    admin,
    at: now,
    fit: `This chat is about the AI Editor edit ${JSON.stringify(edit.name)} (edit id ${edit.id}): a message here means that edit unless it names another.`,
    ...(chat.ai ? { ai: chat.ai } : {}),
  };
  save(username);
  tell(username, reply.id);
  void pump(username);
  return id;
}

/** What the usage tally counts a chat's name as. */
const TITLE_LABEL = "Chat names";

// tests take the Mac's requests in order: a name's request is only made in one that asks for it
const namesOn = () => process.env.NODE_ENV !== "test" || !!process.env.CHAT_NAMES;
/** Names asked for per chat since the server started: the first message's, then again after an answer or on opening. */
const nameAsks = new Map<string, { asks: number; at: number }>();
const MAX_NAME_ASKS = 3;
const NAME_ASKS_MS = 24 * 3_600_000; // the cap counts a day's asks; older entries are dropped
const naming = new Set<string>();

/** A chat still under its first words is asked a name again (its first ask failed: the Mac was busy; or it's from before names). */
function nameIfUnnamed(username: string, chat: Chat | null | undefined): void {
  if (!chat?.id || chat.title !== undefined || !namesOn()) return;
  const source = sourceOf(chat.messages);
  if (source) void nameChat(username, chat.id, source, chat.ai);
}

/** A chat's name, written by its AI (lib/chat-title.ts). A name given by hand meanwhile wins; a failure keeps its first words and is logged. */
async function nameChat(username: string, id: string, source: TitleSource, ai?: Selection): Promise<void> {
  const now = Date.now();
  for (const [k, v] of nameAsks) if (now - v.at >= NAME_ASKS_MS) nameAsks.delete(k);
  const asks = nameAsks.get(id)?.asks ?? 0;
  if (naming.has(id) || asks >= MAX_NAME_ASKS) return;
  const route = aiFor(username, JOB, TITLE_LABEL, ai);
  if (route.off) return;
  nameAsks.set(id, { asks: asks + 1, at: now });
  naming.add(id);
  try {
    // a name needs no long thinking, whatever effort the chat itself runs at, and waits behind the person's own turns
    if (route.mac?.provider) route.mac.provider.effort = "low";
    if (route.mac) route.mac.background = true;
    const title = await completeWithFallback(TITLE_SYSTEM, titlePrompt(source), undefined, cleanTitle, route).catch((e) => {
      console.warn(`[assistant] chat name failed (${id}): ${e instanceof Error ? e.message : String(e)}`);
      return "";
    });
    const chat = chatOf(load(username), id);
    if (!title || !chat || chat.title !== undefined) return;
    chat.title = title;
    save(username);
    tell(username);
  } finally {
    naming.delete(id);
  }
}

// GET /action/:id → { action }: a card's Retry (D14). The server asks again (the computer it could not find, the setup,
// the folder) and the message gets the card as it stands now, or none once its goal is reached; the change stream says so
assistantApp.get("/action/:id", async (c) => {
  const { username } = c.get("user");
  const id = c.req.param("id");
  const was = messageOf(username, id)?.action;
  if (!was) return c.json({ error: "Not found" }, 404);
  // loaded here: the library's modules load the assistant's, so a top-level import would close a loop
  const { recheckAction } = await import("./library/action-check");
  const now = await recheckAction(username, was);
  const m = messageOf(username, id);
  if (!m?.action) return c.json({ action: null });
  if (now) m.action = stepped(id, now);
  else delete m.action;
  save(username);
  tell(username);
  return c.json({ action: m.action ?? null });
});

/* ---- every chat by its id, none of them made the open one (the phone; the dock keeps the open chat) ---- */

assistantApp.get("/chats", async (c) => c.json({ chats: await chatsOf(c.get("user")) }));

/** A new empty chat among the earlier ones (the open chat stays open): its id. */
assistantApp.post("/chats", (c) => {
  const u = c.get("user");
  const conv = load(u.username);
  const chat: Chat = { id: randomUUID(), messages: [], made: Date.now() };
  keepPast(u.username, conv, [chat, ...(conv.past ?? [])]);
  save(u.username);
  return c.json({ id: chat.id }, 201);
});

/**
 * Chats that have every word of ?q=: in the title first, then in what was said (a chat's newest message that has
 * them), newest first in each. { matches: [{ id, title, at, in: "title" | "user" | "assistant", snippet }] }.
 * Registered before /chats/:id, which would read "search" as an id.
 */
assistantApp.get("/chats/search", (c) => {
  const u = c.get("user");
  const words = (c.req.query("q") ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.join("").length) return c.json({ error: "Say q: the words to find" }, 400);
  const conv = load(u.username);
  const has = (text: string) => words.every((w) => text.toLowerCase().includes(w));
  const all: Chat[] = [{ id: conv.id!, ...kept(conv), messages: conv.messages }, ...(conv.past ?? [])].filter((x) => x.messages.length);
  const row = (x: Chat, where: "title" | "user" | "assistant", text: string, at: number) => {
    const line = text.replace(/\s+/g, " ").trim();
    const hit = Math.max(0, line.toLowerCase().indexOf(words[0]!) - 60);
    return { id: x.id, title: x.title ?? titleOf(x.messages), at, in: where, snippet: `${hit ? "…" : ""}${line.slice(hit, hit + 240)}${line.length > hit + 240 ? "…" : ""}` };
  };
  const newest = (x: Chat) => x.messages.at(-1)?.at ?? 0;
  const byTitle = all.filter((x) => has(x.title ?? titleOf(x.messages))).sort((a, b) => newest(b) - newest(a));
  const bySaid = all
    .filter((x) => !byTitle.includes(x))
    .flatMap((x) => {
      const m = [...x.messages].reverse().find((m) => (m.role === "user" || m.role === "assistant") && has(m.text));
      return m ? [row(x, m.role as "user" | "assistant", m.text, m.at)] : [];
    })
    .sort((a, b) => b.at - a.at);
  return c.json({ matches: [...byTitle.map((x) => row(x, "title", x.title ?? titleOf(x.messages), newest(x))), ...bySaid].slice(0, 50) });
});

assistantApp.get("/chats/:id", (c) => {
  const u = c.get("user");
  const chat = chatOf(load(u.username), c.req.param("id"));
  return chat ? c.json(view(u.username, u.role === "admin", chat)) : c.json({ error: "Chat not found" }, 404);
});

assistantApp.post("/chats/:id/turn", (c) => sendTurn(c, c.req.param("id")));

/** Settle a chat (done with it, kept) or bring it back: { settled: boolean }. Every device's list folds it the same way. */
assistantApp.post("/chats/:id/settle", async (c) => {
  const u = c.get("user");
  const b = (await c.req.json().catch(() => null)) as { settled?: unknown } | null;
  if (typeof b?.settled !== "boolean") return c.json({ error: "Say settled: true or false" }, 400);
  const conv = load(u.username);
  const chat = chatOf(conv, c.req.param("id"));
  if (!chat) return c.json({ error: "Chat not found" }, 404);
  chat.settled = b.settled ? (chat.messages.at(-1)?.at ?? Date.now()) : undefined;
  // done with it: it is no longer pinned nor put away till later
  if (b.settled) chat.pinned = chat.snooze = undefined;
  save(u.username);
  tell(u.username);
  return c.json({ chats: await chatsOf(u) });
});

/** A chat's own change from its menu in the list: what `change` does to it, then every device's list is told. */
async function changeChat(c: Context<{ Variables: AuthVars }>, change: (chat: Chat, body: Record<string, unknown>) => string | void) {
  const u = c.get("user");
  const body = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  const chat = chatOf(load(u.username), c.req.param("id"));
  if (!chat) return c.json({ error: "Chat not found" }, 404);
  const refused = change(chat, body);
  if (refused) return c.json({ error: refused }, 400);
  save(u.username);
  tell(u.username);
  return c.json({ chats: await chatsOf(u) });
}

/** Pin a chat to the top of the list, or let it go: { pinned: boolean, at?: ms }. */
assistantApp.post("/chats/:id/pin", (c) =>
  changeChat(c, (chat, b) => {
    if (typeof b.pinned !== "boolean") return "Say pinned: true or false";
    // `at`: the place it had among the pinned (an undo puts it back there); else the newest pin, which is first
    chat.pinned = b.pinned ? (typeof b.at === "number" && b.at > 0 ? b.at : Date.now()) : undefined;
    // a pinned chat is one in use: it is neither settled nor put away
    if (b.pinned) chat.settled = chat.snooze = undefined;
  }),
);

/** Put a chat away until a time: { until: ms }, or bring it back now: { until: null }. Something new in it brings it back sooner. */
assistantApp.post("/chats/:id/snooze", (c) =>
  changeChat(c, (chat, b) => {
    if (b.until === null) return void (chat.snooze = undefined);
    if (typeof b.until !== "number" || !(b.until > Date.now())) return "Say until: a time to come (ms), or null";
    chat.snooze = { until: b.until, at: Date.now() };
  }),
);

/**
 * A reply a usage limit stopped, the chat's newest: { resume: true } carries on when the limit resets, false doesn't.
 * Its banner's "Resume at reset" and "Cancel auto-resume".
 */
assistantApp.post("/chats/:id/limit", async (c) => {
  const u = c.get("user");
  const b = (await c.req.json().catch(() => null)) as { resume?: unknown } | null;
  if (typeof b?.resume !== "boolean") return c.json({ error: "Say resume: true or false" }, 400);
  const found = () => {
    const chat = chatOf(load(u.username), c.req.param("id"));
    const m = chat && lastWorkMessage(chat.messages);
    return m?.limit?.until ? m : null;
  };
  if (!found()) return c.json({ error: "No reply in that chat is stopped by a usage limit" }, 404);
  // a reply taken up after a restart kept nothing for this: it is made from this request, as a message's own would be
  // (what the reply knows of its workspace is read when it carries on, turnKnows)
  const r: Resume | null = b.resume && !load(u.username).resume?.[found()!.id] ? { url: `${publicOrigin(c)}/api/mcp`, admin: u.role === "admin", ai: chatOf(load(u.username), c.req.param("id"))?.ai } : null;
  const m = found();
  if (!m) return c.json({ error: "No reply in that chat is stopped by a usage limit" }, 404);
  if (r) (load(u.username).resume ??= {})[m.id] = r;
  m.limit!.resume = b.resume ? true : undefined;
  save(u.username);
  tell(u.username);
  void pump(u.username);
  return c.json({ chats: await chatsOf(u) });
});

/** Name a chat: { title }. */
assistantApp.post("/chats/:id/title", (c) =>
  changeChat(c, (chat, b) => {
    const title = typeof b.title === "string" ? b.title.replace(/\s+/g, " ").trim().slice(0, 120) : "";
    if (!title) return "A chat's name cannot be empty";
    chat.title = title;
  }),
);

/** Mark a chat as not looked at: its newest finished reply counts as new again (looking at the chat clears it). */
assistantApp.post("/chats/:id/unread", (c) =>
  changeChat(c, (chat) => {
    const m = [...chat.messages].reverse().find((x) => x.role === "assistant" && x.status !== "thinking");
    if (!m) return "No replies in that chat";
    chat.seen = (m.started ?? m.at) + (m.took ?? 0) - 1;
  }),
);

/** The person is looking at this chat now: what ended in it up to here is no longer unread (a quiet write, nobody is told). */
assistantApp.post("/chats/:id/seen", (c) => {
  const u = c.get("user");
  const conv = load(u.username);
  const chat = chatOf(conv, c.req.param("id"));
  if (!chat) return c.json({ error: "Chat not found" }, 404);
  chat.seen = Date.now();
  // one that came back from being put away has now been looked at: its "Woke" mark goes (every list is told)
  const woke = !!chat.snooze && !isSnoozed(conv, chat);
  if (woke) chat.snooze = undefined;
  save(u.username);
  if (woke) tell(u.username);
  // on screen on the desktop or the phone: one still under its first words (an older one too) is asked a name
  nameIfUnnamed(u.username, chat);
  return c.json({ ok: true });
});

/**
 * A new chat that carries on from one message: { from: message id } → { id, chats }. It holds the chat up to and with
 * that message (its pictures copied, so deleting one chat leaves the other's), first among the earlier chats; the one it
 * came from stays as it is. What waited for an answer there (a Yes / No, an Allow / Deny, an upload, a resume at a
 * limit's reset, a running work card's completion or resume) stays there alone.
 */
assistantApp.post("/chats/:id/branch", async (c) => {
  const u = c.get("user");
  const b = (await c.req.json().catch(() => null)) as { from?: unknown } | null;
  const conv = load(u.username);
  const chat = chatOf(conv, c.req.param("id"));
  if (!chat) return c.json({ error: "Chat not found" }, 404);
  const end = chat.messages.findIndex((m) => m.id === b?.from);
  if (end < 0) return c.json({ error: "Message not found" }, 404);
  const upTo = chat.messages.slice(0, end + 1);
  if (upTo.some((m) => m.status === "thinking")) return c.json({ error: "That reply is still being written" }, 400);
  const id = randomUUID();
  const answered = <T extends { status: string }>(xs?: T[]) => (xs?.some((x) => x.status !== "waiting") ? xs.filter((x) => x.status !== "waiting") : undefined);
  const messages = upTo.map((from) => {
    const m: AssistantMessage = { ...structuredClone(from), id: randomUUID() };
    m.approvals = answered(m.approvals);
    m.confirms = answered(m.confirms);
    m.send = undefined;
    m.wait = undefined;
    if (m.limit) m.limit = m.limit.until ? { until: m.limit.until } : {};
    if (m.work) {
      m.work = m.work.map(({ resume: _resume, ...w }) =>
        w.status === "running" ? { ...w, status: "done" as const } : w,
      );
    }
    if (m.images) m.images = m.images.map((im) => copyImage(u.username, im));
    if (from.pasted?.length && UUID.test(from.id) && existsSync(pasteFile(u.username, from.id)))
      copyFileSync(pasteFile(u.username, from.id), pasteFile(u.username, m.id));
    return m;
  });
  // the branch reopens the chat's session as a new one where its CLI can, and when the session holds no more than the branch
  const kept = chat.session;
  const seenAt = kept && FORK_DRIVERS.has(kept.driver) ? upTo.findIndex((m) => m.id === kept.seen) : -1;
  const session = kept && seenAt >= 0 ? { ...kept, seen: messages[seenAt]!.id, fork: true as const } : undefined;
  keepPast(u.username, conv, [{ id, messages, title: chat.title, seen: Date.now(), workspace: chat.workspace, ai: chat.ai, ...(session ? { session } : {}) }, ...(conv.past ?? [])]);
  save(u.username);
  tell(u.username);
  return c.json({ id, chats: await chatsOf(u) });
});

/** Live Editor edits created in this chat, with disk sizes and safety flags for the Delete chat dialog. */
assistantApp.get("/chats/:id/cleanup", async (c) => {
  const u = c.get("user");
  const conv = load(u.username);
  const chat = chatOf(conv, c.req.param("id"));
  if (!chat) return c.json({ error: "Chat not found" }, 404);
  const createdIds = [
    ...new Set(
      chat.messages.flatMap((m) =>
        (m.work ?? []).flatMap((w) => {
          const hit = /^edit:([^:]+):new$/.exec(w.id);
          return hit ? [hit[1]!] : [];
        }),
      ),
    ),
  ];
  if (!createdIds.length) return c.json({ edits: [] } satisfies ChatCleanupView);
  const otherEdits = new Set<string>();
  const others: Array<{ id?: string; edit?: string | null; messages: AssistantMessage[] }> = [
    ...(conv.id !== chat.id ? [conv] : []),
    ...(conv.past ?? []).filter((p) => p.id !== chat.id),
  ];
  for (const other of others) {
    if (other.edit) otherEdits.add(other.edit);
    for (const m of other.messages) {
      for (const w of m.work ?? []) {
        const hit = /^(?:edit|cut):([^:]+)(?::|$)/.exec(w.id);
        if (hit) otherEdits.add(hit[1]!);
      }
    }
  }
  const { inspectEditsForCleanup } = await import("./editor/cleanup");
  const inspected = await inspectEditsForCleanup(u, createdIds);
  const view: ChatCleanupView = {
    edits: inspected.map((item) => (otherEdits.has(item.id) ? { ...item, inOtherChat: true } : item)),
  };
  return c.json(view);
});

export function steerText(username: string, messages: AssistantMessage[], asked: AssistantMessage, pasted: AssistantPaste[]) {
  const comments = asked.notes?.length ? openNotes(username, messages, new Set(asked.notes)) : "";
  return [promptWords(username, asked, false), asked.quote, ...pasted.map((p, i) =>
    (asked.inline?.some((a) => a.kind === "pasted" && a.index === i) ? `[File ${i + 1}: ${p.name}]` : p.name) + "\n" + p.text), comments].filter(Boolean).join("\n\n");
}

// A steer is addressed to both messages. If either has moved on, never redirect
// it to whatever is now running. Keep the queued reply until the worker accepts.
async function steerHeld(username: string, target: string, queued: string) {
  const conv = load(username);
  const list = chatWith(conv, target)?.messages;
  const h = conv.held?.[queued];
  const active = runsOf(username).get(target);
  const asked = h && list?.find((m) => m.id === h.ask);
  const waiting = list?.find((m) => m.id === queued);
  if (!active || !list || !h || !asked || !waiting || waiting.wait?.for !== "reply" ||
      list.findIndex((m) => m.id === target) >= list.indexOf(asked) || list[list.indexOf(asked) + 1] !== waiting) return false;
  // Keep uploads and context that need a fresh folder intact in the ordinary queue.
  if (h.send || h.fromTurn || h.files.length || asked.images?.length || asked.adds?.length || asked.refs?.length ||
      asked.folders?.length || asked.clips?.length || asked.localFiles?.length || asked.resumeOf || asked.task || asked.internal) return false;
  const input = [steerText(username, list, asked, h.pasted), h.designEdits].filter(Boolean).join("\n\n");
  if (h.pasted.length) keepPastes(username, asked.id, h.pasted);
  if (h.steering?.target === target) return false;
  const id = randomUUID();
  h.steering = { target, id };
  save(username);
  const accepted = await steerReply(active.signal, input, () => acceptHeld(username, target, queued, h), id);
  if (!accepted && h.steering?.id === id) {
    delete h.steering;
    save(username);
  }
  return accepted;
}

function acceptHeld(username: string, target: string, queued: string, h: Held) {
  const current = chatWith(load(username), target)?.messages;
  const asked = current?.find((m) => m.id === h.ask);
  const waiting = current?.find((m) => m.id === queued);
  if (!current || !asked || !waiting || waiting.wait?.for !== "reply" ||
      load(username).held?.[queued] !== h || !current.some((m) => m.id === target && m.status === "thinking")) return;
  delete load(username).held![queued];
  asked.steerOf = target;
  current.splice(current.indexOf(waiting), 1);
  current.splice(current.indexOf(asked), 1);
  current.splice(current.findIndex((m) => m.id === target), 0, asked);
  save(username);
}

assistantApp.post("/steer", async (c) => {
  const { username } = c.get("user");
  const b = await c.req.json().catch(() => null);
  if (typeof b?.target !== "string" || typeof b?.queued !== "string") return c.json({ error: "Message not found" }, 400);
  return c.json({ accepted: await steerHeld(username, b.target, b.queued) });
});

/**
 * Stop a reply. { reply: id } stops that one: being written,
 * or waiting (for its videos, or its turn); without it, the one being written, else the first that waits. A waiting one
 * ends at once as stopped; the next waiting message carries on.
 */
assistantApp.post("/stop", async (c) => {
  const u = c.get("user");
  const b = (await c.req.json().catch(() => null)) as { reply?: unknown } | null;
  const conv = load(u.username);
  // a reply kept over a restart that its computer hasn't posted about yet is taken up now, so it can be stopped
  adoptKept((o) => o.keep.kind === "assistant" && o.keep.username === u.username);
  const runs = runsOf(u.username);
  // without a reply id: the open chat's own (a reply in any other chat is stopped by its id)
  const want = typeof b?.reply === "string" ? b.reply : (conv.messages.find((m) => runs.has(m.id)) ?? conv.messages.find((m) => m.status === "thinking" && conv.held?.[m.id]))?.id;
  const m = want && conv.held?.[want] ? messageOf(u.username, want) : undefined;
  if (m) {
    endHeld(u.username, m, "stopped");
    await pump(u.username);
    return c.json(view(u.username, u.role === "admin"));
  }
  const run = want ? runs.get(want) : undefined;
  if (!run) return c.json({ error: "Nothing is running" }, 404);
  run.abort();
  // the turn ends on the next tick (the Mac call rejects): answer with the view after it
  await new Promise((r) => setTimeout(r, 0));
  return c.json(view(u.username, u.role === "admin"));
});

/** The dock recorded a key the user saved in its secure box: a note with its last four digits, and the box closes. */
assistantApp.post("/saved", async (c) => {
  const u = c.get("user");
  const b = (await c.req.json().catch(() => null)) as { env?: unknown } | null;
  const conv = load(u.username);
  const spec = MY_KEYS.find((k) => k.env === b?.env);
  const key = spec ? myKeys(u.username)[spec.env] : undefined;
  if (!spec || !conv.pending || conv.pending.env !== spec.env || !key) return c.json({ error: "No saved key to record" }, 400);
  const asker = conv.pending.turn ? chatOfTurn(u.username, conv.pending.turn) : null;
  conv.pending = undefined;
  ((asker && chatOf(conv, asker)) || conv).messages.push({ id: randomUUID(), role: "note", text: `${spec.name} key saved (…${key.slice(-4)})`, at: Date.now() });
  save(u.username);
  return c.json(view(u.username, u.role === "admin"));
});

/**
 * The dock's answer to a reply's send (askSend): { id } is the upload it started for that file (the reply carries on once it
 * is in), { gone: true } says the file isn't in that window any more (it was reloaded), { error } says adding on the Mac
 * failed (e.g. disconnected drive or no Media folder), with fixable: true when the AI can put it right (the file is outside
 * the folders the Mac reads, or not where the AI said), and { added: assetId } says a send to the Media Library was added
 * directly on that Mac without uploading from the chat.
 */
assistantApp.post("/sends/:reply", async (c) => {
  const u = c.get("user");
  const b = (await c.req.json().catch(() => null)) as { id?: unknown; gone?: unknown; added?: unknown; error?: unknown; fixable?: unknown } | null;
  const conv = load(u.username);
  const reply = c.req.param("reply");
  const h = conv.held?.[reply];
  const m = messageOf(u.username, reply);
  if (!h?.send || !m?.send) return c.json({ error: "No message is waiting for that file" }, 404);
  if (typeof b?.error === "string" && b.error.trim()) {
    for (const id of h.files) void removeFile(u.username, id).catch(() => {});
    if (b.fixable === true) h.fixable = true;
    endHeld(u.username, m, "failed", [], b.error.trim().slice(0, 500));
  } else if (m.send.id) return c.json({ error: "No message is waiting for that file" }, 404);
  else if (b?.gone === true) endHeld(u.username, m, "gone");
  else if (typeof b?.added === "string") {
    const d = libraryDb();
    const a = d.prepare("SELECT library_id AS l, current_version_id AS v FROM assets WHERE id = ?").get(b.added) as { l: string; v: string | null } | undefined;
    if (h.send !== "library" || !a?.v || !libraryRole(u.username, a.l)) return c.json({ error: "Clip not found" }, 400);
    let touched = false;
    if (h.sendName) {
      d.prepare("UPDATE assets SET title = ? WHERE id = ?").run(h.sendName, b.added);
      touched = true;
    }
    if (h.sound) {
      const want = SOUNDS[h.sound];
      const other = h.sound === "music" ? SOUNDS.effect : SOUNDS.music;
      d.prepare("DELETE FROM asset_tags WHERE asset_id = ? AND tag = ?").run(b.added, other.tag);
      d.prepare(
        `DELETE FROM collection_items WHERE asset_id = ? AND collection_id IN (
           SELECT id FROM collections WHERE library_id = ? AND parent_id IS NULL AND kind = 'manual' AND name = ?
         )`,
      ).run(b.added, a.l, other.folder);
      const found = d
        .prepare("SELECT id FROM collections WHERE library_id = ? AND parent_id IS NULL AND kind = 'manual' AND name = ? ORDER BY created_at, id LIMIT 1")
        .get(a.l, want.folder) as { id: string } | undefined;
      const colId = found?.id ?? `col_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
      if (!found) {
        d.prepare("INSERT INTO collections (id, library_id, parent_id, name, kind, created_at, created_by) VALUES (?, ?, NULL, ?, 'manual', ?, ?)").run(colId, a.l, want.folder, Date.now(), u.username);
      }
      d.prepare(
        `INSERT OR IGNORE INTO collection_items (collection_id, asset_id, position, added_by)
         SELECT ?, ?, COALESCE(MAX(position), 0) + 1, ? FROM collection_items WHERE collection_id = ?`,
      ).run(colId, b.added, u.username, colId);
      d.prepare("INSERT OR IGNORE INTO asset_tags (asset_id, tag, source) VALUES (?, ?, 'ai')").run(b.added, want.tag);
      touched = true;
    }
    if (touched) {
      indexAsset(d, b.added);
      libraryChanged(a.l);
    }
    h.added = a.v;
    m.send.id = a.v;
    save(u.username);
  } else {
    const id = typeof b?.id === "string" ? b.id : "";
    if (!(await uploadOf(u.username, id))) return c.json({ error: "Upload not found" }, 400);
    h.files = [id];
    m.send.id = id;
    save(u.username);
  }
  await pump(u.username);
  return c.json(view(u.username, u.role === "admin"));
});

/** Re-binds waiting messages and held turns from a lost upload id to its restarted replacement id. */
assistantApp.post("/rebind", async (c) => {
  const u = c.get("user");
  const b = (await c.req.json().catch(() => null)) as { from?: unknown; to?: unknown } | null;
  const from = typeof b?.from === "string" ? b.from.trim() : "";
  const to = typeof b?.to === "string" ? b.to.trim() : "";
  if (!from || !to || from === to) return c.json({ error: "from and to upload ids are required" }, 400);
  const target = await uploadOf(u.username, to);
  if (!target) return c.json({ error: "Upload not found" }, 400);
  const conv = load(u.username);
  let changed = false;
  for (const h of Object.values(conv.held ?? {})) {
    if (h.files.includes(from)) {
      h.files = [...new Set(h.files.map((id) => (id === from ? to : id)))];
      changed = true;
    }
  }
  const done = "file" in target;
  for (const m of everyChat(conv).flat()) {
    for (const f of m.files ?? []) {
      if (f.id === from) {
        f.id = to;
        if (done) delete f.uploading;
        else f.uploading = true;
        changed = true;
      }
    }
    if (m.send?.id === from) {
      m.send.id = to;
      changed = true;
    }
  }
  if (changed) {
    save(u.username);
    tell(u.username);
    await pump(u.username);
  }
  return c.json({ ok: true, rebound: changed });
});

/** The user closed the secure box without saving. */
assistantApp.post("/cancel", (c) => {
  const u = c.get("user");
  const conv = load(u.username);
  conv.pending = undefined;
  save(u.username);
  return c.json(view(u.username, u.role === "admin"));
});

/** New chat: the conversation goes into the history and a fresh one starts. A reply still running or waiting there keeps writing into it. */
assistantApp.delete("/", (c) => {
  const u = c.get("user");
  const conv = load(u.username);
  archive(u.username, conv);
  save(u.username);
  return c.json(view(u.username, u.role === "admin"));
});

/** Back to an earlier conversation: the one on screen goes into the history, and this one carries on. */
assistantApp.post("/past/:id/open", (c) => {
  const u = c.get("user");
  const conv = load(u.username);
  const found = conv.past?.find((p) => p.id === c.req.param("id"));
  if (!found) return c.json({ error: "Chat not found" }, 404);
  conv.past = conv.past!.filter((p) => p !== found);
  archive(u.username, conv);
  Object.assign(conv, { id: found.id, ...kept(found), messages: found.messages });
  save(u.username);
  return c.json(view(u.username, u.role === "admin"));
});

/** Delete a conversation for good (past or currently open). */
assistantApp.delete("/past/:id", (c) => {
  const u = c.get("user");
  const conv = load(u.username);
  const found = chatOf(conv, c.req.param("id"));
  if (!found) return c.json({ error: "Chat not found" }, 404);
  dropChats(u.username, new Set([found.id]));
  return c.json(view(u.username, u.role === "admin"));
});

/** Deletes these chats for good, with their pictures and unreferenced uploads; the open one among them is emptied and a new one starts. */
function dropChats(username: string, ids: ReadonlySet<string>): void {
  const conv = load(username);
  const gone = [{ id: conv.id!, messages: conv.messages }, ...(conv.past ?? [])].filter((c) => ids.has(c.id));
  conv.past = conv.past?.filter((p) => !ids.has(p.id));
  if (ids.has(conv.id!)) {
    conv.messages = [];
    archive(username, conv); // with no messages it only starts a new chat
  }
  const keptFiles = new Set(everyChat(conv).flatMap((l) => l.flatMap((m) => (m.files ?? []).map((f) => f.id))));
  const dropFiles = new Set<string>();
  for (const c of gone) {
    dropAttachments(username, c.messages);
    for (const m of c.messages) {
      for (const f of m.files ?? []) if (!keptFiles.has(f.id)) dropFiles.add(f.id);
      // a reply being written there stops; one waiting there is dropped by pump, and the next in line carries on
      runsOf(username).get(m.id)?.abort();
    }
  }
  for (const fid of dropFiles) void finishReferences(username, "file:" + fid).then(() => removeFile(username, fid)).catch(() => {});
  save(username);
  void pump(username);
}

/** Read the creator's words directly from retained messages. A remark doesn't become a permanent rule. */
export function retainedObservations(scope: ReferenceScope, belongs: (id?: string) => boolean): ContextItem[] {
  const conv = load(scope.username);
  const found = new Map<string, ContextItem>();
  for (const chat of [conv, ...(conv.past ?? [])]) {
    if (!chat.id || !belongs(chat.workspace)) continue;
    for (const m of chat.messages) {
      if (found.has(m.id) || m.pasted?.length || m.role !== "user" || m.internal || m.task || m.woke || m.resumeOf) continue;
      const [observation] = chatReferences(m, [], chat.edit);
      if (observation?.kind !== "observation") continue;
      found.set(m.id, { ...observation, id: "observation:" + m.id, revision: 1, origin: "chat", updated: m.at,
        capture: { chat: chat.id, message: m.id } });
    }
  }
  return [...found.values()];
}

/** Recover links and attachments supplied before indexing was available.
 * A branch or an archived chat can still point to an existing message. */
export function importChatReferences(scope: ReferenceScope, belongs: (id?: string) => boolean) {
  const { username } = scope;
  const conv = load(username);
  let added = 0, missing = 0;
  for (const chat of [conv, ...(conv.past ?? [])]) {
    if (!chat.id || !belongs(chat.workspace)) continue;
    for (const m of chat.messages) {
      if (m.role !== "user" || m.task || m.internal || m.woke || m.resumeOf) continue;
      let pasted: AssistantPaste[] = [];
      if (m.pasted?.length && UUID.test(m.id)) {
        try { pasted = JSON.parse(readFileSync(pasteFile(username, m.id), "utf8")); }
        catch { missing += m.pasted.length; }
      }
      const refs = chatReferences(m, pasted, chat.edit).filter(r => r.kind !== "observation");
      if (!refs.length) continue;
      const pictures = new Map<string, { type: string; bytes: Buffer }>();
      for (const im of m.images ?? []) {
        const found = imageFile(username, im.id);
        if (found) pictures.set("image:" + im.id, { type: found.type, bytes: readFileSync(found.file) });
        else missing++;
      }
      const saved = keepReferences(scope, refs, undefined, { chat: chat.id, message: m.id }, pictures);
      for (const [i, item] of saved.entries()) {
        if (item.receipt === "created") added++;
        if (item.source === refs[i].source) void preserveAttachment(scope, item);
      }
    }
  }
  return { added, missing };
}

/** The account's chats in a workspace being deleted (lib/workspace-delete.ts). A chat with none is the first brand's (chatsOf). */
export function workspaceChats(username: string, has: (ws?: string) => boolean): { n: number; drop: () => Promise<void> } {
  const conv = load(username);
  const ids = new Set([{ ...conv, id: conv.id! }, ...(conv.past ?? [])].filter((c) => c.messages.length && has(c.workspace)).map((c) => c.id));
  return {
    n: ids.size,
    drop: async () => {
      dropChats(username, ids);
      tell(username);
    },
  };
}

/** Allow or deny something the reply asked to do on the Mac (only the caller's own replies; anyone else's is not found). */
assistantApp.post("/approvals/:id", async (c) => {
  const u = c.get("user");
  const b = (await c.req.json().catch(() => null)) as { allow?: unknown } | null;
  if (typeof b?.allow !== "boolean") return c.json({ error: "Say allow: true or false" }, 400);
  const a = answerApproval(u.username, c.req.param("id"), b.allow);
  if (!a) return c.json({ error: "Not found" }, 404);
  if (a.status !== (b.allow ? "allowed" : "denied")) return c.json({ error: a.status === "expired" ? "Expired after 10 minutes" : "Already answered" }, 409);
  return c.json(view(u.username, u.role === "admin"));
});

/**
 * Yes or No to a question a tool asked before deleting, publishing or sending (only the caller's own; anyone else's
 * is not found). Yes runs the call it stands for as the caller, and the card says how it went.
 */
assistantApp.post("/confirms/:id", async (c) => {
  const u = c.get("user");
  const b = (await c.req.json().catch(() => null)) as { yes?: unknown; undo?: boolean; skill?: Pick<SkillDraft, "when" | "body"> } | null;
  if (b?.undo !== true && typeof b?.yes !== "boolean") return c.json({ error: "Say yes: true or false" }, 400);
  const id = c.req.param("id");
  const conv = load(u.username);
  const q = everyChat(conv).flat().flatMap((m) => m.confirms ?? []).find((x) => x.id === id);
  if (!q) return c.json({ error: "Not found" }, 404);
  if (q.skill && (u.role === "visitor" || innerCall.getStore() || (c.req.header("authorization") && !c.get("clientSession"))))
    return c.json({ error: "Review this skill in Assistant." }, 403);
  if (answering.has(id)) return c.json({ error: "Already answering" }, 409);
  if (b.undo === true) {
    const saved = q.skill?.saved;
    if (!q.skill || !saved || q.status !== "done") return c.json({ error: "No skill save to undo." }, 409);
    answering.add(id);
    try {
      const restored = q.skill.before
        ? await restoreSkill(u.username, saved.id, q.skill.before.updatedAt, saved.updatedAt)
        : await removeSkill(u.username, saved.id, saved.updatedAt);
      if (!restored) return c.json({ error: "The skill is no longer available." }, 409);
      delete q.skill.saved;
      q.result = "Skill save undone";
      save(u.username);
      tell(u.username);
      announce(u.username, "skills");
      return c.json(view(u.username, u.role === "admin"));
    } catch (e) {
      if (e instanceof SkillError) return c.json({ error: e.message }, e.status);
      throw e;
    } finally {
      answering.delete(id);
    }
  }
  if (q.status !== "waiting") return c.json({ error: "Already answered" }, 409);
  const call = conv.calls?.[id];
  const findChat = () => {
    const v = load(u.username);
    return [v as Chat, ...(v.past ?? [])].find((x) => x.messages.some((m) => m.confirms?.some((y) => y.id === id)));
  };
  let succeeded = false;
  if (!b.yes) {
    q.status = "no";
    if (call) recordLedgerTool(findChat(), call.tool, "confirmed (no)");
  } else if (q.skill) {
    // A reviewed draft is saved directly, never by replaying the tool that proposed it.
    if (typeof b.skill?.when !== "string" || typeof b.skill.body !== "string")
      return c.json({ error: "Open the draft in an updated app to review the text before saving." }, 400);
    answering.add(id);
    try {
      const { workspace } = q.skill;
      if (workspace && !(await explicitWorkspaceId(u, workspace.id))) return c.json({ error: "This workspace is no longer available." }, 409);
      const { id: skillId, updatedAt, name, when, body, on } = await saveSkillProposal(u.username, q.skill, b.skill);
      q.skill.draft = { name, when, body };
      q.skill.saved = { id: skillId, updatedAt };
      q.status = "done";
      q.result = on ? "Saved in Settings → Skills" : "Saved and switched off because the active skill limit is full";
      announce(u.username, "skills");
      if (call) recordLedgerTool(findChat(), call.tool, "Saved personal skill");
      succeeded = true;
    } catch (e) {
      if (e instanceof SkillError) return c.json({ error: e.message }, e.status);
      throw e;
    } finally {
      answering.delete(id);
    }
  } else if (!call || !confirmRunner) {
    Object.assign(q, { status: "failed", result: "Expired: ask again" });
  } else {
    answering.add(id);
    try {
      // in the workspace and AI of the chat it was asked in, as the reply's own calls were, while the account can still open it
      const ws = await workspaceNow(u.username, findChat);
      const chatAi = findChat()?.ai;
      const run = () => confirmRunner!(u, c.req.raw.headers, publicOrigin(c), call.tool, call.args);
      const inAi = () => (chatAi ? aiScope.run(chatAi, run) : run());
      const r = await (ws ? workspaceScope.run({ id: ws }, inAi) : inAi());
      Object.assign(q, { status: r.ok ? "done" : "failed", result: r.text.replace(/\s+/g, " ").trim().slice(0, 300) });
      succeeded = r.ok;
      recordLedgerTool(findChat(), call.tool, `confirmed (${q.status})${q.result ? `: ${q.result}` : ""}`);
    } finally {
      answering.delete(id);
    }
  }
  if (conv.calls) delete conv.calls[id];
  let woke = false;
  // a No leaves out that one step only: the rest of the work goes on, as it does after a Yes
  if ((succeeded || !b.yes) && call) {
    const chat = findChat();
    const msg = chat?.messages.find((m) => m.confirms?.some((y) => y.id === id));
    const hasWaiting = !!msg?.confirms?.some((y) => y.status === "waiting");
    const isThinking = !!chat?.messages.some((m) => m.status === "thinking");
    const hasPendingMultiStep = !!(chat?.ledger?.activeChecklists?.length || chat?.pendingResume);
    if (chat && msg && !hasWaiting && !isThinking && hasPendingMultiStep && !unattended(u.username, msg.id)) {
      const pending = chat.pendingResume;
      const did = b.yes ? `Confirmed and completed: ${call.tool}${q.result ? ` → ${q.result}` : ""}. Continue with the remaining steps.` : `The user said no to: "${q.question}" Do not ask it again. Continue with the remaining steps without it.`;
      const note = `${did}${pending ? `\n\n${pending}` : ""}`;
      if (resumeChat(u.username, load(u.username), chat.messages, note)) {
        chat.pendingResume = undefined;
        woke = true;
      }
    }
  }
  save(u.username);
  tell(u.username);
  if (woke) void pump(u.username);
  return c.json(view(u.username, u.role === "admin"));
});

/** Stop work the chat's AI left running on the user's computer: its card ends, and the Mac that keeps the run for it stops it when it next asks. */
assistantApp.post("/background/:id/stop", (c) => {
  const u = c.get("user");
  if (!workEnded(u.username, backgroundCard(c.req.param("id")), { status: "stopped", detail: "Stopped" })) return c.json({ error: "Not found" }, 404);
  return c.json(view(u.username, u.role === "admin"));
});

/** The dock opened the page navigate asked for. */
assistantApp.post("/navigated", (c) => {
  const u = c.get("user");
  const conv = load(u.username);
  conv.navigate = conv.navigateChat = undefined;
  save(u.username);
  return c.json(view(u.username, u.role === "admin"));
});

/** One of the caller's own pictures (a message's attachment); anyone else's, or a bad id, is not found. */
assistantApp.get("/images/:id", (c) => {
  const found = imageFile(c.get("user").username, c.req.param("id"));
  if (!found) return c.json({ error: "Not found" }, 404);
  return c.body(readFileSync(found.file), 200, { "content-type": found.type, "cache-control": "private, max-age=86400", "x-content-type-options": "nosniff" });
});
