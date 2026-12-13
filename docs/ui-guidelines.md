# UI, Settings, and Wording Guidelines

Design, layout, control, and copy rules for Creator Toolset (`apps/captions/`).

Automated checks enforce the mechanical rules:
- `apps/captions/src/components/settings/section-titles.test.ts`
- `apps/captions/src/components/settings/settings-wording.test.ts`
- `apps/captions/src/app-wording.test.ts`

## Where things live

One consistent system across the app — put new work in the matching place:

- **Home** = the tools you use. Groups live in `TOOL_GROUPS` (`contracts/tools.ts`); `src/lib/tools.ts` powers the top bar's tool menu and plug-in tiles.
- **Settings** = how the app is set up, grouped by whose setting it is (`src/components/settings/nav.ts`, UI kit in `src/components/settings/ui.tsx`):
  - **You**: General, Appearance, Tools, Dictation, Computers, Servers, Providers, Headless access (the same in every workspace).
  - **Workspace**: Details, Social accounts, Folders, Scheduled tasks, Memory (what belongs to one workspace; Folders also holds Folder access — what this Mac may read — which is the same in every workspace).
  - **Server**: Video work, Team, Storage, API keys (what this server does and keeps, and who is on it; admins see everyone's, members see their own).
  - **Tool settings**: a page per tool (such as Media Library with its sound effects, and Voice).
  - No group of one page: a page joins the group it belongs to, and a thing with one or two rows is a section of the page it belongs to, never a page of its own.
  - There is no Admin page: the server's accounts live in Team, its projects in Storage, and its keys in API keys.
- **The account button** = you.
- **Inside a tool** = that tool's own choices (its page and its Defaults dialog).

### Settings covers every workspace

Settings never follows the workspace the window is in without saying so:

- A page whose content belongs to a workspace draws the workspace selector in its header (`WorkspacePick`, `src/components/settings/workspace-pick.tsx`):
  - A list page (`mode="list"`) starts on All workspaces and each row carries its `WorkspaceTag`.
  - A single-value page (`mode="one"`) shows the chosen workspace's values.
- Moving an item between workspaces lives in its row's menu (`moveItems`: `"Move to …"`, `"Use in every workspace"`).
- The selector never switches the window's workspace; a request for the shown workspace passes it explicitly (`inWorkspace`).
- A page with no selector applies across every workspace. A plug-in's or tool's per-workspace page follows the same pattern.

### Tools, plug-ins, packs, skills, and Community

A tool is what you use; plug-ins, packs, and skills are what you add to it; Community is where you find more.

- **Settings → Tools** lists every tile with its Home switch and nothing else: a row never opens a page.
- A tool with settings or add-ons (packs that reach it, a plug-in step or section that names it, Screen Recorder settings in the Mac app) gets a page in the sidebar's Tool settings block (`/settings/tools/<tile>`) with every section open: plug-in sections naming it, its plug-ins (e.g. an AI Editor step with its switch for new edits), installed packs reaching it, its skills by place, and `"Browse Community"`.
- Map pack slots to tools in `SLOT_TOOL` (`contracts/packs.ts`) and Community kinds in `KIND_TOOL` (`packs-helpers.ts`); add new slots or kinds there, never as a standalone page.
- **Community** sorts the same way: one section per tool (`/community/tool/<tile>`: team plug-ins for it, then packs reaching it, each row labelled with its kind), Home layouts, and Other (plug-ins naming no tool).
  - **Installed** shows **Plug-ins** (built into this server, or on the Mac app's own server the folders in the user's plug-ins folder, each with its switch) and then **Packs**.
  - **Skills** lists available packs containing skills, with a link to manage them in Settings.
- **Settings → Skills** manages personal, built-in and installed skills across tools. Built-in video skills start on and can be edited or reset individually or together. Tool pages show the relevant subset.
- A plug-in's pieces appear where built-in ones do: steps and skills on its tool's page, Settings section in the matching group (no group, or a server-wide `adminTab`: the Plug-ins block), tiles on Home, replacement pages in place of built-in ones. **Community → Installed** is the one place that names the whole plug-in.
- Plug-in authors must give `name` and `about` (one line) in both `plugin.ts` and `web.tsx` (see `apps/captions/plugin-examples/hello`); `GET /api/plugins` and Community read these.

### One setting, one section

- Before adding a section, check the whole page it lands on: when a section for that thing already exists, add rows to its card with no sub-heading of their own.
- A switch that turns rows on or off is the first row of their card, never a section of its own.
- `section-titles.test.ts` fails when two files create a section with the same name.

## Settings wording

Use standard, plain language (not whimsical). `settings-wording.test.ts` enforces the banned forms.

- **Titles** (page, section, row): a noun of one to three words. Never a sentence, question, `"How …"`, `"Who …"`, or a verb. The row title names the setting; the control shows the value.
- **Descriptions**: optional, one sentence saying what the setting changes. Omit when the title and control already make it clear. No second sentence, no steps, no examples.
- **Voice**: nobody is speaking — no `"I"`, `"me"`, `"my"`. Use `"Your"` only to distinguish the person's thing from the server's (`"Your keys"`); never `"your AI"`.
- **No anthropomorphism**: things do not act like people — avoid `"answers"`, `"shows up"`, `"finds it by itself"`, `"comes back"`, `"is gone"`, `"no longer here"`. State the state: `"Offline"`, `"Not found"`, `"Added"`.
- **Punctuation**: a full stop ends a description. Never put one on a title, button, menu item, status, badge, or option.
- **Confirms**: state what is removed in one sentence, and what is kept only when the person might fear losing it. Make no promises about what is read, collected, or sent.
- **Empty, missing, and OK states**:
  - Empty list: `"No <things>"` and its single action button.
  - Missing requirement: `"Needs <the thing as Settings names it>"`.
  - Healthy state: show nothing, or the green mark (`InUse`).
- **Canonical names**:
  - `computer` (`"This Mac"` and `"Mac app"` only as the names of those two; never `device`, `machine`, `worker`, `helper`, `pairing`)
  - `workspace` (never `project`, `team`, or `brand` for it)
  - `team` (the people on a server, nothing else)
  - `server` (never `site` or `cloud`, except the name `Creator Toolset Cloud`)
  - `AI provider` (never `your AI`, `own AI`, `connected AI`)
  - `key` (an outside service's) and `access key` (Headless access)
  - `Media Library`
  - `social account` (Instagram …) and `sign-in` (Google, Apple)
- **Canonical verbs**: `Add` (bring in something existing), `New …` then `Create` (make one), `Save` (an edit), `Change` (replace one value), `Remove` (take off a list; the thing still exists), `Delete` (destroy it), `Disconnect` (end an external sign-in), `Turn on` / `Turn off`, `Test`, `Retry`, `Clear` (a cache), `Empty` (the trash).
- **Jargon**: a trade term (`MCP`, `Bearer`, `PATH`, `.env`) needs its meaning beside it or a plain word instead.
- **Search index**: a search row's title (`search.ts`) must match the on-page title word for word.

## Settings controls and saving

`settings-wording.test.ts` checks the mechanical rules here too.

- **Switch titles**: name what is active while the switch is on (`"<title> on"` reads naturally). No negatives (`"Don't show …"`). Never `"Enable"` / `"Disable"` — in a sentence use `"Turn on"` / `"Turn off"`.
- **No repeated titles**: a row title must not repeat its section or page name (inside `"Notifications"`, the row is `"Email"`). A page with a single section does not repeat the page name: a `Section` with the same title as its page renders no heading (`PageTitleContext` gives the page title) while keeping its action on the right.
- **Subtitles**: the line under a title never restates the title. Where the control does not show the current value (e.g. a button opening a dialog), that line shows the value (`"Every Monday at 9:00"`, a folder path).
- **Switch vs. checkbox**: a switch is only for changes that apply immediately. In a form with Save or Create, an on/off choice is a checkbox.
- **Save model**: a page, card, or dialog either saves each change immediately, or is a form with a single `Save` button. Never mix both in one card, and never put a `Save` per section. Never hide or disable `Save` while its form is visible — if submitted with missing fields, mark what is missing at the field (`required`). A busy submit may show its busy state.
- **Immediate-save feedback**: any control that saves immediately (switch, select, committing input — including saves kept in the browser or sent to the Mac app) wraps the save in `markSave` (`page-action.tsx`), showing `"Saving"` then `"Saved"` in the header. Adding or removing a row needs none. Beyond that, confirm a save only when the change is not visible on screen. A failed save must preserve what the person typed.
- **Master switch**: a top-of-section switch turns off everything beneath it, and the rows beneath it appear only while it is on.
- **Density**: split a page with more than about a dozen rows. A folded `"Advanced"` block needs three or more rows.
- **Errors**: say what happened and what to do next (`"Could not load folders"` with `Retry`; `"Needs an AI provider"`).

## App wording

Every screen, toast, tooltip, and user-facing server message follows Settings wording above. `apps/captions/src/app-wording.test.ts` enforces the mechanical rules and lists intentional exceptions.

- **AI is the default — do not label features as AI**: no `"AI"`, `"by AI"`, `"AI-made"`, or `"smart"` on an option, button, badge, or section. Say what it does (`"Automatic"`, `"Descriptions"`, `"Suggested"`). No wand or sparkle icon: use `CtMark` for generated items, otherwise the icon of the action. Allowed: the proper names `AI Editor`, `AI provider`, `AI apps`, `Smart folder` (a folder that adds matching clips itself), and a sentence that must mention AI to be true.
- **Labels and fields**: a label is a noun of one to three words, or for an action a specific verb with its object (`"Delete video"`, `"Add folder"`); never `"OK"`, `"Yes"`, `"Got it"`. No full stop on any one-line label, badge, tab, status, or option. A field's label says what goes in it; with a label, omit example placeholders.
- **Running text and empty states**: running text is optional and one sentence. An empty list is `"No <things>"` plus its single button; an empty tool screen is a drop zone for raw material plus its single button. Never add copy that merely announces a feature exists.
- **States and errors**:
  - Healthy state shows nothing; missing requirement is `"Needs <thing>"`.
  - Work in progress names what is running, with a count where applicable (`"Transcribing"`, `"Uploading 3 of 12"`, `"Queued"`).
  - Error: `"Could not <verb> <thing>"` with `Retry` beside it — never raw server errors, status codes, or blame.
  - Missing entity: `"<Thing> not found"`.
  - Toast: only when the change cannot be seen on screen, in a few words.
- **Names**:
  - Use full Home names for tools (`HOME_TILE_NAMES`: `Content Analyzer`, `Content Workshop`, `Media Library` …; never `"the Analyzer"`, `"Workshop"`, or `"the library"`).
  - `Captions` = lines on a video; `post description` = text under a post.
  - Video Notes holds `recordings`, Media Library holds `clips`, Designer holds `designs`; a Content Analyzer post group is a `topic`; Content Workshop panels are `Writing`, `Chat`, and `Browse`.
  - Use `This computer` / `Server` (never `"this device"` or `"cloud"`).
  - Spelling: `colour`.
- **Additional verbs** (beyond the Settings list): `Edit` (open to change), `Rename`, `Export` (create a file; never `"render"` on a button), `Download`, `Upload`, `Copy`, `Share`, `Send to <tool>`, `Analyze` (Content Analyzer run). `Cancel` stops what has not started; `Stop` stops what is running. In prose, keep `"try again later"`.
- **Preserve unique facts**: a tooltip may keep a how-to that appears nowhere else, and credit or licence lines stay. Cut visible paragraphs, never the only place a fact lives.
- **Intentional questions and fixed labels**:
  - Screens that ask by design keep their question: first-run setup titles (`"What do you want to do first?"`, `"Where are your videos?"`, `"How do you work best?"`), the new chat screen (`"What should we make?"`), and the chat list's `"Needs you"`.
  - Fixed labels kept as-is: `"Write it for me"`, `"My words only"`, `"New edit defaults"`, `"Headless access"`, `"Sign-in code"`, Media Library's `"Standard"` / `"Automatic"` / `"None"`, `A-roll` and `B-roll`, and the grade panel's control names.
- **Out of scope**: what the AI writes, prompts, and tool definitions an AI reads (`api/mcp.ts`, `api/mcp-tools/`; changes there require the store check first).
