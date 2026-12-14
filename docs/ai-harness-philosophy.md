# AI Harness Philosophy: Give Models Wings, Never Cage Them

Design principles for Creator Toolset's AI tools, MCP surface, prompts, and editor pipelines (`apps/captions/api/editor/`, `apps/captions/api/mcp-tools/`, `apps/captions/contracts/`).

Every worker touching AI features, tool schemas, or editing pipelines must follow this philosophy.

## The Goal

Creator Toolset is **model-agnostic**. Users connect whatever AI provider or model they want, and models evolve rapidly with very different strengths, reasoning styles, and preferred workflows.

Our harness exists to **give models wings — extra tools, sharper senses, cleaner access, and lower friction — never to tie them down.**

If a change makes today's weaker model slightly safer by forcing every model down a narrow rail, it is the wrong abstraction. As models get stronger, a caging harness becomes the bottleneck; an empowering toolset automatically scales with every new model.

## Core Principles

### 1. Capabilities over Orchestration

Invest in **what a model can do**, not in **dictating how it must think**.

- **Build (wings):**
  - Expressive, atomic primitives across tracks, transforms, keyframes, audio, graphics, and exports (`timeline_compose`, `editor_patch`, `card_make`, `sfx_add`, `timeline_audio_mix`).
  - Full access to underlying project assets: raw uncropped sources, separated stems, word-level transcripts, and existing multi-track timelines (`editor_pack`, `editor_view`).
  - Unconstrained creative escape hatches (`render_sandbox`, `timeline_map_emit`) so no creative request hits a wall.
  - Exposing everything the underlying engine already supports rather than hiding capabilities behind simplified presets.
- **Avoid (cages):**
  - Hardcoded multi-stage pipelines that force Step A → Step B → Step C regardless of what the user or model wants.
  - Mandatory producer–critic state machines or subjective AI-score gates that block delivery until an internal rubric passes.
  - Rigid templates or wizards that prevent custom structure, hook reordering, or bespoke visual design.
  - Prompt-engineered workflow rails tuned to one specific model's quirks.

### 2. Zero Forced Workflows

- Every tool must be **independently callable and skippable**.
- High-level helpers (such as `moments`, `editor_critique`, `editor_evaluate`, or auto-reframe) are **opt-in tools**, never mandatory gates in the default path.
- Never force a model to pass through an opinionated pipeline when it can solve the task better directly with lower-level primitives or code.
- Never silently rewrite, reject, or hold back a model's cut on subjective taste — reserve hard refusals for genuine broken output (corrupt files, missing media, out-of-bounds source trims, security/permission violations).

### 3. Sharp Eyes and Objective Instruments, Not Babysitters

Every model — regardless of provider — improves dramatically when given fast, ground-truth feedback instead of lecturing prompts:

- **Eyes:** fast contact sheets (`editor_look`), targeted source/output frame inspection at exact timestamps, and clear visual diffs.
- **Ears & instruments:** fast deterministic QC (`render_check`: LUFS, true peak, clipping, silence, black/frozen frames, exact resolution/fps/duration, unintentional replay detection).
- Return **raw facts, numbers, and frames** and let the model decide whether and how to iterate (1 pass, 2 passes, spawning its own check, or shipping as-is).

### 4. Keep Escape Hatches First-Class

Different models naturally prefer different modes of work:
- Some excel at structured declarative edits (`timeline_compose`, `editor_patch`, `card_make`).
- Some excel at inspecting raw files and transcripts (`editor_pack`) and running bespoke compositions (`render_sandbox` or local renders filed back with `timeline_map_emit`).

Both paths are **first-class**. Never starve the structured tools of power (forcing everyone into raw scripts), and never lock down the raw/sandbox path (forcing everyone into rigid JSON).

### 5. Remove Artificial Ceilings

When a model fails at a creative task, first ask **"what capability or visibility was missing?"** — not **"what guardrail or retry loop should we bolt on?"**

Examples of removing ceilings instead of adding cages:
- Exposing keyframed transforms already supported by the timeline format (`EDJ v2`) rather than limiting tools to static crops.
- Letting models read and branch from an existing multi-track edit's raw clips and stems rather than slicing only a single flattened export.
- Offering optional multi-deliverable export flags (e.g. captioned + clean + `.srt`) rather than forcing multi-tool choreography.

## Mac vs. Team-Server Harness Parity

Creator Toolset runs in two deployments: **This Mac** (local single-user / desktop server with direct filesystem access) and **Team Server** (`CT_SERVER=server`, multi-user hosted server with paired Mac devices).

- **Same creative capabilities everywhere:** Every editing, framing, audio-mixing, branching, inspection, and delivery capability (`timeline_compose`, `editor_patch`, `timeline_branch`, `editor_look`, `editor_pack`, `render_check({ edit, version })`, `editor_delivery`, `captions_export`) works identically on both Mac and Team Server.
- **No silent degradation on Team Server:** When raw host paths are disallowed on a multi-user server (`CT_SERVER=server`), tools must still provide full server-side equivalents operating on edit IDs / draft versions (`editor_pack` returns inline JSON/transcripts, `render_check({ edit, version })` inspects the server-rendered draft preview, `editor_look` returns rendered frames and contact sheets).
- **Preserve the multi-tenant boundary:** Only raw host filesystem paths (`path` arguments outside the edit/library store) are restricted to `This Mac`; never gate edit-scoped or library-scoped instruments behind `serverKind() === "mac"`.
- **Equal wings across all Mac/server provider relays:** Every runnable provider driver in `apps/mac/Sources/CreatorToolsetMac/ClaudeRequest.swift` (Claude, Codex, Gemini, Grok, and ACP drivers including Antigravity, Cursor, OpenCode, and Pi) connects to the same Creator Toolset MCP surface without provider-specific tool ceilings or forced workflow prompts.

## Pre-Ship Checklist for AI & Harness Changes

Before adding or changing an AI tool, prompt, or pipeline step, check all five:

1. **Wings or cage?** Does this add a new capability / remove friction, or does it add a mandatory rail?
2. **Skippable?** Can any model ignore this helper and still accomplish the task cleanly with atomic tools?
3. **Model-agnostic?** Does this work naturally across different providers, reasoning styles, and future stronger models without assuming one model's habits?
4. **Facts over opinions?** Does it return concrete data, measurements, or frames rather than forcing a subjective judge loop?
5. **No hidden engine ceilings?** Are we exposing the underlying engine's real power cleanly instead of hiding it behind rigid presets?
