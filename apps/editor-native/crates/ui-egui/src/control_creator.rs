//! Creator Toolset (`ct.*`) control protocol handlers.
//!
//! Bridges `NativeEditorBridge.swift` over FilmCraft's authenticated localhost JSON-lines
//! control socket to [`crate::creator::CreatorState`] and [`filmcraft_creator_toolset`].

use std::collections::{BTreeMap, BTreeSet};
#[cfg(not(target_arch = "wasm32"))]
use std::sync::atomic::{AtomicUsize, Ordering};

use filmcraft_creator_toolset::{
    CreatorSessionMeta, DraftTimeline, EdjSource, EdjTimeline, LibraryClipMeta, LineTakes, META_SRC_KEY, MediaBinding, NleAudioContext, NleRunCommand,
    PlaceClipSpec, PlaceMode, Renders, StateViewOptions, TakeLineMeta, TakeTryState, VersionInfo, VersionPlan, active_video_clip_refs_at, clip_for,
    clip_of_ref, draft_to_edj, frame_to_tick, gated_lufs, line_of, line_span, local_sources_summary, place_clip_on_timeline, relink_timeline_source,
    remove_unused_sources, round3, run_commands_with_context, sequence_id, source_kind_label, state_view_with_options,
};
use serde_json::{Value, json};

use crate::FilmcraftApp;
use crate::control::{ControlRequest, Outcome};
use crate::creator::{
    CachedLoudness, CommitOptions, FiledReview, bind_source_binding, cached_local_source_count, commit_edj_undo_step, current_marks_frames,
    current_playhead_frame, drop_try_preview, export_edj_from_session, install_try_preview, keep_try_preview, load_edj_into_session, selected_edj_keys,
};
use crate::state::Mode;

const TRY_GUARD_ERR: &str = "Enter keeps the take you're trying, Esc drops it";
const READ_ONLY_ERR: &str = "this draft is read-only";

fn ok(v: Value) -> Outcome {
    Outcome::Done(json!({ "ok": true, "result": v }))
}

fn err(e: impl std::fmt::Display) -> Outcome {
    Outcome::Done(json!({ "ok": false, "error": e.to_string() }))
}

/// Dispatch all `ct.*` control requests.
pub fn handle(app: &mut FilmcraftApp, _ctx: &egui::Context, req: &ControlRequest) -> Outcome {
    let p = &req.params;
    match req.method.as_str() {
        "ct.session.open" => handle_session_open(app, p),
        "ct.session.close" => handle_session_close(app),
        "ct.session.export_edj" => handle_session_export_edj(app, p),
        "ct.session.mark_saved" => handle_session_mark_saved(app, p),
        "ct.session.status" => handle_session_status(app),
        "ct.takes.set" => handle_takes_set(app, p),
        "ct.takes.try" => handle_takes_try(app, p),
        "ct.takes.keep" => handle_takes_keep(app),
        "ct.takes.drop" => handle_takes_drop(app),
        "ct.nle.state" => handle_nle_state(app, p),
        "ct.nle.look" => handle_nle_look(app, req),
        "ct.nle.run" => handle_nle_run(app, p),
        "ct.library.set" => handle_library_set(app, p),
        "ct.library.insert" => handle_library_insert(app, p),
        "ct.library.thumbs" => handle_library_thumbs(app, p),
        "ct.sources.prune_unused" => handle_sources_prune_unused(app),
        "ct.relink" => handle_relink(app, p),
        "ct.events.poll" => handle_events_poll(app),
        m => err(format!("unknown method `{m}`")),
    }
}

// -------------------------------------------------------------------------------------------------
// Session lifecycle: open / close / export_edj / mark_saved / status
// -------------------------------------------------------------------------------------------------

fn handle_session_open(app: &mut FilmcraftApp, p: &Value) -> Outcome {
    let Some(edit_id) = str_field(p, "editId").or_else(|| str_field(p, "edit")) else {
        return err("missing `editId`");
    };
    let Some(draft_name) = str_field(p, "draftName").or_else(|| str_field(p, "draft")) else {
        return err("missing `draftName`");
    };
    let mut edj = match extract_open_edj(p) {
        Ok(edj) => edj,
        Err(e) => return err(e),
    };

    let edit_name = str_field(p, "editName").map(str::to_string);
    let title =
        str_field(p, "title").map(str::to_string).or_else(|| edit_name.clone()).or_else(|| edj.timeline.name.clone()).unwrap_or_else(|| draft_name.to_string());
    let read_only = p.get("readOnly").and_then(Value::as_bool).unwrap_or(false);
    let filed = p.get("filed").or_else(|| p.get("draft").and_then(|d| d.get("filed"))).and_then(parse_filed_review);

    let media_map = parse_media_map(p, &edj.sources);
    for src in edj.sources.values_mut() {
        src.strip_local_disk_paths();
    }
    let versions = parse_vec::<VersionInfo>(p.get("versions"));
    let takes_index = parse_takes_index(p);
    let plans = parse_vec::<VersionPlan>(p.get("plans"));
    let library_items = parse_library_items(p);
    let renders = p.get("renders").or_else(|| p.get("draft").and_then(|d| d.get("renders"))).and_then(|v| serde_json::from_value::<Renders>(v.clone()).ok());

    let mut extra = BTreeMap::new();
    if let Some(chat_id) = p.get("chatId").filter(|v| !v.is_null()) {
        extra.insert("chatId".to_string(), chat_id.clone());
    }
    if let Some(libs) = p.get("libraries").filter(|v| v.is_array()) {
        extra.insert("libraries".to_string(), libs.clone());
    }

    let meta = CreatorSessionMeta {
        edit_id: edit_id.to_string(),
        draft_name: draft_name.to_string(),
        edit_name,
        project_id: str_field(p, "projectId").map(str::to_string),
        workspace_id: str_field(p, "workspaceId").map(str::to_string),
        server_url: str_field(p, "serverUrl").map(str::to_string),
        versions,
        lines: takes_index.clone(),
        plans: plans.clone(),
        library_clips: library_items.clone(),
        renders,
        extra,
    };

    let seq_id = match load_edj_into_session(&mut app.session, &mut app.creator, edj, media_map, &title) {
        Ok(id) => id,
        Err(e) => return err(e),
    };

    app.creator.enabled = true;
    app.creator.read_only = read_only;
    app.creator.title = title;
    app.creator.filed = filed;
    app.creator.session = Some(meta);
    app.creator.takes_index = takes_index;
    app.creator.plans = plans;
    app.creator.library_initialized = !library_items.is_empty();
    app.creator.library_query.clear();
    app.creator.library_search_pending_since = None;
    app.creator.library_last_dispatched.clear();
    app.creator.library_items = library_items;
    app.creator.library_next = None;
    app.creator.library_loading = false;
    app.creator.library_error = None;
    app.creator.library_thumbs.clear();
    app.creator.takes_cache.clear();
    app.creator.takes_loading.clear();
    app.creator.takes_errors.clear();
    app.creator.loudness_cache.clear();

    if let Some(ws) = crate::dock::find(&app.workspaces, "Creator Toolset") {
        app.set_workspace(&ws);
    }
    app.ui.mode = Mode::Edit;

    let local_count = cached_local_source_count(&app.session, &mut app.creator);
    app.creator.last_reported_dirty = Some((app.session.is_dirty(), local_count));

    ok(json!({
        "ok": true,
        "editId": edit_id,
        "draftName": draft_name,
        "sequenceId": seq_id.0,
        "localCount": local_count,
    }))
}

fn handle_session_close(app: &mut FilmcraftApp) -> Outcome {
    app.stop();
    app.stop_source();
    let _ = drop_try_preview(&mut app.session, &mut app.creator);
    app.creator.session = None;
    app.creator.base_edj = None;
    app.creator.cached_edj = None;
    app.creator.loudness_cache.clear();
    app.creator.media_map.clear();
    app.creator.takes_index.clear();
    app.creator.takes_cache.clear();
    app.creator.takes_loading.clear();
    app.creator.takes_errors.clear();
    app.creator.plans.clear();
    app.creator.library_query.clear();
    app.creator.library_search_pending_since = None;
    app.creator.library_last_dispatched.clear();
    app.creator.library_items.clear();
    app.creator.library_initialized = false;
    app.creator.library_loading = false;
    app.creator.library_error = None;
    app.creator.library_thumbs.clear();
    app.creator.filed = None;
    app.creator.read_only = false;
    app.creator.last_reported_dirty = None;
    app.creator.library_next = None;
    // the closed draft's timeline, frames, open files, waveforms and pictures go too, so a hidden editor holds no draft
    let _ = app.session.execute("file.closeProject", json!({ "force": true }));
    app.frames.clear_cache();
    app.frames.pool.clear();
    app.textures.clear();
    app.thumb_used.clear();
    app.tl.reset_media_caches();
    app.clear_gpu_texture();
    app.quit_confirmed = true;
    ok(json!({ "closed": true }))
}

fn handle_session_export_edj(app: &mut FilmcraftApp, p: &Value) -> Outcome {
    if app.creator.is_trying() {
        return err(TRY_GUARD_ERR);
    }
    let edj = match export_edj_from_session(&app.session, &app.creator) {
        Ok(edj) => edj,
        Err(e) => return err(e),
    };
    if p.get("markSaved").and_then(Value::as_bool) == Some(true) {
        app.session.mark_saved();
    }
    let saved = edj.to_saved();
    let local_count = local_sources_summary(&saved).all.len();
    ok(json!({
        "edj": saved,
        "dirty": app.session.is_dirty(),
        "localCount": local_count,
    }))
}

fn handle_session_mark_saved(app: &mut FilmcraftApp, p: &Value) -> Outcome {
    app.session.mark_saved();
    if let Some(filed_val) = p.get("filed") {
        app.creator.filed = if filed_val.is_null() { None } else { parse_filed_review(filed_val) };
    }
    let local_count = cached_local_source_count(&app.session, &mut app.creator);
    app.creator.last_reported_dirty = Some((app.session.is_dirty(), local_count));
    ok(json!({
        "dirty": app.session.is_dirty(),
        "localCount": local_count,
    }))
}

fn handle_session_status(app: &mut FilmcraftApp) -> Outcome {
    let mut edj_opt = export_edj_from_session(&app.session, &app.creator).ok();
    if let Some(edj) = edj_opt.as_mut() {
        edj.ensure_keys();
    }
    let fps = edj_opt.as_ref().map(EdjTimeline::fps).unwrap_or(30.0);
    let playhead_frame = current_playhead_frame(&app.session, fps);
    let selected_clip_keys = edj_opt.as_ref().map(|e| selected_edj_keys(&app.session, e)).unwrap_or_default();
    let line_ids = app.creator.line_ids();
    let selected_line_id = edj_opt.as_ref().and_then(|edj| clip_for(edj, &selected_clip_keys).and_then(|hit| line_of(edj, &hit.item, &line_ids)));
    let local_count = edj_opt.as_ref().map(|e| local_sources_summary(e).all.len()).unwrap_or(0);

    let edit_id = app.creator.session.as_ref().map(|s| s.edit_id.as_str());
    let draft_name = app.creator.session.as_ref().map(|s| s.draft_name.as_str());
    let title = if !app.creator.title.is_empty() { app.creator.title.as_str() } else { app.session.project.name.as_str() };
    let try_line_id = app.creator.try_state.as_ref().map(|t| t.line_id.as_str());

    ok(json!({
        "enabled": app.creator.enabled,
        "editId": edit_id,
        "draftName": draft_name,
        "title": title,
        "dirty": app.session.is_dirty(),
        "tryingTake": app.creator.is_trying(),
        "tryLineId": try_line_id,
        "playheadFrame": playhead_frame,
        "selectedClipKeys": selected_clip_keys,
        "selectedLineId": selected_line_id,
        "localCount": local_count,
        "pendingEvents": app.creator.events.len(),
    }))
}

// -------------------------------------------------------------------------------------------------
// Takes: set / try / keep / drop
// -------------------------------------------------------------------------------------------------

fn handle_takes_set(app: &mut FilmcraftApp, p: &Value) -> Outcome {
    let req_line =
        str_field(p, "lineId").or_else(|| str_field(p, "line")).or_else(|| p.get("lineTakes").and_then(|lt| str_field(lt, "line"))).map(str::to_string);
    if let Some(ref line) = req_line {
        app.creator.takes_loading.retain(|l| l != line);
    }

    if let Some(msg) = str_field(p, "error") {
        if let Some(ref line) = req_line {
            app.creator.takes_errors.insert(line.clone(), msg.to_string());
        }
        app.creator.take_notice = Some(msg.to_string());
        return ok(json!({ "line": req_line, "error": msg }));
    }

    let takes_val = p.get("lineTakes").unwrap_or(p);
    let mut line_takes: LineTakes = match serde_json::from_value(takes_val.clone()) {
        Ok(lt) => lt,
        Err(e) => {
            let msg = format!("invalid `lineTakes`: {e}");
            if let Some(ref line) = req_line {
                app.creator.takes_errors.insert(line.clone(), msg.clone());
            }
            return err(msg);
        }
    };
    let bindings = parse_media_map(p, &line_takes.sources);
    for (key, binding) in bindings {
        let src = line_takes.sources.get(&key);
        bind_source_binding(&mut app.creator, key, binding, src);
    }
    for src in line_takes.sources.values_mut() {
        src.strip_local_disk_paths();
    }
    let line_id = line_takes.line.clone();
    let count = line_takes.takes.len();
    app.creator.takes_cache.insert(line_id.clone(), line_takes);
    app.creator.takes_loading.retain(|l| l != &line_id);
    app.creator.takes_errors.remove(&line_id);
    ok(json!({ "line": line_id, "count": count }))
}

fn handle_takes_try(app: &mut FilmcraftApp, p: &Value) -> Outcome {
    if app.creator.read_only {
        return err(READ_ONLY_ERR);
    }
    let Some(line_id) = str_field(p, "lineId").or_else(|| str_field(p, "line")).map(str::to_string) else {
        return err("missing `lineId`");
    };
    let Some(take_num) = p.get("take").and_then(Value::as_u64).and_then(|n| usize::try_from(n).ok()) else {
        return err("missing `take` (1-based take number)");
    };
    if take_num == 0 {
        return err("`take` is 1-based and must be >= 1");
    }

    let (to, source) = {
        let Some(lt) = app.creator.takes_cache.get(&line_id) else {
            return err(format!("takes for line `{line_id}` are not loaded"));
        };
        let Some(take_cut) = lt.takes.get(take_num - 1).cloned() else {
            return err(format!("take {take_num} out of range for line `{line_id}`"));
        };
        let src = lt.sources.get(&take_cut.src).cloned();
        (take_cut, src)
    };

    let mut lines = app.creator.line_ids();
    if !lines.iter().any(|l| l == &line_id) {
        lines.push(line_id.clone());
    }

    let next_try = if let Some(current) = &app.creator.try_state {
        if current.line_id == line_id {
            current.try_another(&lines, take_num, &to, source.as_ref())
        } else {
            TakeTryState::try_take(&current.base_edj, &line_id, &lines, take_num, &to, source.as_ref())
        }
    } else {
        let edj = match export_edj_from_session(&app.session, &app.creator) {
            Ok(e) => e,
            Err(e) => return err(e),
        };
        TakeTryState::try_take(&edj, &line_id, &lines, take_num, &to, source.as_ref())
    };

    let next_try = match next_try {
        Ok(state) => state,
        Err(e) => {
            let msg = e.to_string();
            app.creator.take_notice = Some(msg.clone());
            return err(msg);
        }
    };

    let playhead = line_span(&next_try.preview_edj, &line_id, &lines).map(|(start, _)| start);
    let label = next_try.label.clone();
    if let Err(e) = install_try_preview(&mut app.session, &mut app.creator, next_try, playhead, None) {
        return err(e);
    }
    app.creator.take_notice = None;
    ok(json!({
        "trying": true,
        "lineId": line_id,
        "take": take_num,
        "label": label,
    }))
}

fn handle_takes_keep(app: &mut FilmcraftApp) -> Outcome {
    match keep_try_preview(&mut app.session, &mut app.creator) {
        Ok(Some(label)) => ok(json!({ "kept": true, "label": label })),
        Ok(None) => ok(json!({ "kept": false, "label": Value::Null })),
        Err(e) => err(e),
    }
}

fn handle_takes_drop(app: &mut FilmcraftApp) -> Outcome {
    let dropped = drop_try_preview(&mut app.session, &mut app.creator);
    ok(json!({ "dropped": dropped }))
}

// -------------------------------------------------------------------------------------------------
// AI Chat NLE bridge: ct.nle.state / ct.nle.look / ct.nle.run
// -------------------------------------------------------------------------------------------------

fn handle_nle_state(app: &mut FilmcraftApp, p: &Value) -> Outcome {
    let opts = StateViewOptions::from_json_params(p);
    if let Err(e) = opts.validate() {
        return err(e);
    }
    let mut edj = match export_edj_from_session(&app.session, &app.creator) {
        Ok(e) => e,
        Err(e) => return err(e),
    };
    edj.ensure_keys();
    let fps = edj.fps();
    let playhead = current_playhead_frame(&app.session, fps);
    let (in_frame, out_frame) = current_marks_frames(&app.session, fps);
    let selected = selected_edj_keys(&app.session, &edj);
    ok(state_view_with_options(&edj, playhead, in_frame, out_frame, &selected, &opts))
}

const MAX_LOOK_FRAMES: usize = 6;
const MAX_LOOK_TOTAL_B64_BYTES: usize = 1_800_000;
const TARGET_LOOK_FRAME_BYTES: usize = 250_000;
#[cfg(not(target_arch = "wasm32"))]
const MAX_CONCURRENT_LOOK_WORKERS: usize = 2;
#[cfg(not(target_arch = "wasm32"))]
static ACTIVE_LOOK_WORKERS: AtomicUsize = AtomicUsize::new(0);

#[cfg(not(target_arch = "wasm32"))]
struct LookWorkerGuard;

#[cfg(not(target_arch = "wasm32"))]
impl LookWorkerGuard {
    fn try_acquire() -> Option<Self> {
        let mut cur = ACTIVE_LOOK_WORKERS.load(Ordering::Acquire);
        loop {
            if cur >= MAX_CONCURRENT_LOOK_WORKERS {
                return None;
            }
            match ACTIVE_LOOK_WORKERS.compare_exchange_weak(cur, cur + 1, Ordering::AcqRel, Ordering::Acquire) {
                Ok(_) => return Some(Self),
                Err(next) => cur = next,
            }
        }
    }
}

#[cfg(not(target_arch = "wasm32"))]
impl Drop for LookWorkerGuard {
    fn drop(&mut self) {
        ACTIVE_LOOK_WORKERS.fetch_sub(1, Ordering::Release);
    }
}

fn handle_nle_look(app: &mut FilmcraftApp, req: &ControlRequest) -> Outcome {
    let p = &req.params;
    let mut edj = match export_edj_from_session(&app.session, &app.creator) {
        Ok(e) => e,
        Err(e) => return err(e),
    };
    edj.ensure_keys();
    let fps = edj.fps();
    let length_frames = edj.length_frames().max(0);
    let length_s = length_frames as f64 / fps;
    let playhead = current_playhead_frame(&app.session, fps).max(0);
    let playhead_s = round3(playhead as f64 / fps);

    let seq_id = match app.session.state.active_sequence.or_else(|| sequence_id(&app.session.project)) {
        Some(id) => id,
        None => return err("no active sequence"),
    };
    let (seq_w, seq_h) = match app.session.project.sequence(seq_id) {
        Some(q) => (q.settings.width.max(1), q.settings.height.max(1)),
        None => (edj.timeline.width.unwrap_or(1920).max(1), edj.timeline.height.unwrap_or(1080).max(1)),
    };

    let raw_times: Vec<f64> = match p.get("times") {
        None | Some(Value::Null) => vec![playhead as f64 / fps],
        Some(Value::Array(arr)) => {
            if arr.is_empty() {
                vec![playhead as f64 / fps]
            } else if arr.len() > MAX_LOOK_FRAMES {
                return err(format!("nle_look accepts at most {MAX_LOOK_FRAMES} timestamps"));
            } else {
                let mut out = Vec::with_capacity(arr.len());
                for v in arr {
                    let Some(t) = v.as_f64().filter(|n| n.is_finite()) else {
                        return err("times must be finite numbers in seconds");
                    };
                    out.push(t.clamp(0.0, length_s));
                }
                out
            }
        }
        Some(_) => return err("times must be an array of numbers in seconds"),
    };

    let max_width: u32 = p
        .get("max_width")
        .or_else(|| p.get("maxWidth"))
        .and_then(Value::as_f64)
        .filter(|n| n.is_finite())
        .map(|v| v.round().clamp(320.0, 1280.0) as u32)
        .unwrap_or(768);
    let long_edge = seq_w.max(seq_h).max(1);
    let scale = (max_width as f32 / long_edge as f32).min(1.0);
    let max_frame = if length_frames > 0 { length_frames - 1 } else { 0 };

    let targets: Vec<(f64, i64, Vec<String>)> = raw_times
        .into_iter()
        .map(|t_s| {
            let frame = ((t_s * fps).round().max(0.0) as i64).min(max_frame);
            let clips = active_video_clip_refs_at(&edj, frame);
            (round3(frame as f64 / fps), frame, clips)
        })
        .collect();

    let project = app.session.project.clone();
    let services = app.session.services.clone();
    let pool = app.frames.pool.clone();
    let reply = req.reply.clone();

    let render_all = move || -> Value {
        let deadline = web_time::Instant::now() + std::time::Duration::from_secs(12);
        let provider = pool.provider(project.clone(), services.clone());
        let mut frames_meta = Vec::with_capacity(targets.len());
        let mut images = Vec::with_capacity(targets.len());
        let mut total_b64 = 0usize;

        for (t_s, frame, clips) in targets {
            if web_time::Instant::now() > deadline && !images.is_empty() {
                break;
            }
            let tick = frame_to_tick(frame, fps);
            let opts = filmcraft_render::RenderOptions { scale, captions: true, ..Default::default() };
            let (w, h, rgba) = filmcraft_render::render_sequence_rgba8(&project, seq_id, tick, opts, &provider);
            let jpeg_bytes = match encode_rgba_jpeg(w as u32, h as u32, &rgba) {
                Ok(b) => b,
                Err(e) => return json!({ "ok": false, "error": e }),
            };
            let b64 = crate::control::base64(&jpeg_bytes);
            if total_b64 + b64.len() > MAX_LOOK_TOTAL_B64_BYTES && !images.is_empty() {
                break;
            }
            total_b64 += b64.len();
            frames_meta.push(json!({
                "t": t_s,
                "frame": frame,
                "width": w,
                "height": h,
                "clips": clips,
            }));
            images.push(json!({
                "t": t_s,
                "frame": frame,
                "width": w,
                "height": h,
                "clips": clips,
                "jpeg": b64,
            }));
        }

        json!({
            "ok": true,
            "result": {
                "fps": fps,
                "playhead": playhead_s,
                "frames": frames_meta,
                "images": images,
            }
        })
    };

    #[cfg(not(target_arch = "wasm32"))]
    {
        let Some(guard) = LookWorkerGuard::try_acquire() else {
            return err("frame capture busy; try again shortly");
        };
        match std::thread::Builder::new().name("filmcraft-nle-look".into()).spawn(move || {
            let _guard = guard;
            let res = match std::panic::catch_unwind(std::panic::AssertUnwindSafe(render_all)) {
                Ok(v) => v,
                Err(_) => json!({ "ok": false, "error": "frame capture panicked" }),
            };
            let _ = reply.send(res);
        }) {
            Ok(_) => Outcome::Pending,
            Err(e) => err(format!("failed to start frame capture worker: {e}")),
        }
    }
    #[cfg(target_arch = "wasm32")]
    {
        let _ = reply;
        Outcome::Done(render_all())
    }
}

fn encode_rgba_jpeg(width: u32, height: u32, rgba: &[u8]) -> Result<Vec<u8>, String> {
    if width == 0 || height == 0 {
        return Err("rendered empty frame (0x0)".to_string());
    }
    let pixel_count = (width as usize).saturating_mul(height as usize);
    let mut rgb = Vec::with_capacity(pixel_count.saturating_mul(3));
    for chunk in rgba.as_chunks::<4>().0.iter().take(pixel_count) {
        rgb.push(chunk[0]);
        rgb.push(chunk[1]);
        rgb.push(chunk[2]);
    }
    while rgb.len() < pixel_count.saturating_mul(3) {
        rgb.push(0);
    }

    let encode_q = |q: u8| -> Result<Vec<u8>, String> {
        let mut out = Vec::new();
        let mut enc = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, q);
        enc.encode(&rgb, width, height, image::ExtendedColorType::Rgb8).map_err(|e| format!("jpeg encode failed: {e}"))?;
        Ok(out)
    };

    let bytes = encode_q(82)?;
    if bytes.len() > TARGET_LOOK_FRAME_BYTES {
        let smaller = encode_q(62)?;
        if smaller.len() < bytes.len() {
            return Ok(smaller);
        }
    }
    Ok(bytes)
}

fn handle_nle_run(app: &mut FilmcraftApp, p: &Value) -> Outcome {
    if app.creator.read_only {
        return err(READ_ONLY_ERR);
    }
    if app.creator.is_trying() {
        return err(TRY_GUARD_ERR);
    }
    let Some(cmds_val) = p.get("commands") else {
        return err("missing `commands`");
    };
    let commands: Vec<NleRunCommand> = match serde_json::from_value(cmds_val.clone()) {
        Ok(c) => c,
        Err(e) => return err(format!("invalid `commands`: {e}")),
    };

    let mut edj = match export_edj_from_session(&app.session, &app.creator) {
        Ok(e) => e,
        Err(e) => return err(e),
    };
    edj.ensure_keys();

    // Register any pre-resolved external sources (for placeClip / swapTake) before running commands.
    let mut pending_bindings: Vec<(String, MediaBinding, EdjSource)> = Vec::new();
    if let Some(sb_obj) = p.get("sourceBindings").and_then(Value::as_object) {
        for (src_key, entry) in sb_obj {
            let mut source: EdjSource = match entry.get("source") {
                Some(sv) => match serde_json::from_value(sv.clone()) {
                    Ok(s) => s,
                    Err(e) => return err(format!("invalid sourceBinding `{src_key}`: {e}")),
                },
                None => EdjSource::default(),
            };
            if source.version_id.is_none() {
                source.version_id = Some(src_key.clone());
            }
            let binding = extract_source_binding(entry, &source);
            let has_audio = binding
                .as_ref()
                .and_then(|b| b.has_audio)
                .or_else(|| entry.get("hasAudio").and_then(Value::as_bool))
                .or_else(|| entry.get("has_audio").and_then(Value::as_bool));
            if let Some(ha) = has_audio {
                source.extra.insert("sound".to_string(), Value::Bool(ha));
            }
            source.strip_local_disk_paths();
            edj.sources.insert(src_key.clone(), source.clone());
            if let Some(b) = binding {
                pending_bindings.push((src_key.clone(), b, source));
            }
        }
    }

    let fps = edj.fps();
    let playhead = current_playhead_frame(&app.session, fps);
    let (in_frame, out_frame) = current_marks_frames(&app.session, fps);
    let selected = selected_edj_keys(&app.session, &edj);

    // Build NleAudioContext from payload (speechSpans + fallback sourceLufs) and Rust-side BS.1770-4 loudness measurement.
    let mut audio_ctx = parse_audio_context(p, fps);
    if commands.iter().any(|c| c.id == "normalize") {
        populate_native_loudness(app, &edj, &commands, &selected, &mut audio_ctx);
    }

    let outcome = match run_commands_with_context(&edj, playhead, in_frame, out_frame, &selected, &commands, &audio_ctx) {
        Ok(o) => o,
        Err(e) => return err(e),
    };

    // Only apply source bindings after the entire batch succeeds (atomic rollback guarantee).
    let prev_media_map = (!pending_bindings.is_empty()).then(|| app.creator.media_map.clone());
    for (src_key, binding, source) in pending_bindings {
        bind_source_binding(&mut app.creator, src_key, binding, Some(&source));
    }

    if let Err(e) = commit_edj_undo_step(
        &mut app.session,
        &mut app.creator,
        &outcome.edj,
        &outcome.label,
        CommitOptions {
            playhead_frame: Some(outcome.playhead_frame),
            selected_keys: Some(&outcome.selected_keys),
            marks: Some((outcome.in_frame, outcome.out_frame)),
        },
    ) {
        if let Some(prev) = prev_media_map {
            app.creator.media_map = prev;
        }
        return err(e);
    }
    ok(outcome.state)
}

fn parse_audio_context(p: &Value, fps: f64) -> NleAudioContext {
    let mut ctx = NleAudioContext::default();
    let Some(ac) = p.get("audioContext").and_then(Value::as_object) else {
        return ctx;
    };
    if let Some(spans) = ac.get("speechSpans").and_then(Value::as_array) {
        for sp in spans {
            if let Some(pair) = sp.as_array()
                && pair.len() == 2
                && let (Some(a), Some(b)) = (pair[0].as_f64(), pair[1].as_f64())
                && a.is_finite()
                && b.is_finite()
                && b > a
            {
                ctx.speech_spans.push((a, b));
            }
        }
    }
    if ctx.speech_spans.is_empty()
        && let Some(spans_s) = ac.get("speechSpansS").and_then(Value::as_array)
    {
        for sp in spans_s {
            if let Some(pair) = sp.as_array()
                && pair.len() == 2
                && let (Some(a), Some(b)) = (pair[0].as_f64(), pair[1].as_f64())
                && a.is_finite()
                && b.is_finite()
                && b > a
            {
                ctx.speech_spans.push((a * fps, b * fps));
            }
        }
    }
    if let Some(lufs_map) = ac.get("sourceLufs").and_then(Value::as_object) {
        for (k, v) in lufs_map {
            if let Some(l) = v.as_f64().filter(|n| n.is_finite()) {
                ctx.source_lufs.insert(k.clone(), l);
            }
        }
    }
    ctx
}

const MAX_LOUDNESS_CACHE_ENTRIES: usize = 64;
const MAX_LOUDNESS_SCAN_SECONDS: usize = 20 * 60;

fn target_audio_sources_for_normalize(edj: &EdjTimeline, commands: &[NleRunCommand], initial_sel: &[String]) -> Vec<String> {
    let mut needed: BTreeSet<String> = BTreeSet::new();
    let mut cur_sel: Vec<String> = initial_sel.to_vec();
    let mut need_all = false;

    for cmd in commands {
        if let Some(ref_spec) = &cmd.clip_ref {
            cur_sel = ref_spec.as_vec().iter().filter_map(|r| clip_of_ref(edj, r)).collect();
        }
        match cmd.id.as_str() {
            "normalize" => {
                if cur_sel.is_empty() {
                    need_all = true;
                    break;
                }
                for k in &cur_sel {
                    if let Some((tid, it)) = edj.find_by_key(k)
                        && tid.starts_with('A')
                    {
                        needed.insert(it.src.clone());
                    }
                }
            }
            "selectAll" | "selectForward" | "selectBack" | "placeClip" | "addGraphic" | "swapTake" | "paste" | "duplicate" => {
                cur_sel.clear();
            }
            _ => {}
        }
    }

    if need_all {
        for (tid, tr) in &edj.tracks {
            if tid.starts_with('A') {
                for it in &tr.items {
                    needed.insert(it.src.clone());
                }
            }
        }
    }
    needed.into_iter().collect()
}

fn populate_native_loudness(
    app: &mut FilmcraftApp,
    edj: &EdjTimeline,
    commands: &[NleRunCommand],
    initial_sel: &[String],
    audio_ctx: &mut NleAudioContext,
) {
    let audio_src_keys = target_audio_sources_for_normalize(edj, commands, initial_sel);
    if audio_src_keys.is_empty() {
        return;
    }

    // Build lookup from EDJ source key -> FilmCraft project ItemId.
    let mut key_to_item: BTreeMap<String, filmcraft_project::ItemId> = BTreeMap::new();
    for (&item_id, item) in &app.session.project.items {
        if let Some(sk) = item.metadata.get(META_SRC_KEY) {
            key_to_item.insert(sk.clone(), item_id);
        }
    }

    for src_key in audio_src_keys {
        if audio_ctx.measured_blocks.contains_key(&src_key) {
            continue;
        }
        let path_tag = app.creator.media_map.get(&src_key).map(|b| b.file_path.as_str()).unwrap_or("");
        let cache_key = format!("{src_key}:{path_tag}");

        if let Some(cached) = app.creator.loudness_cache.get(&cache_key) {
            if cached.integrated_lufs.is_some() && !cached.blocks.is_empty() {
                audio_ctx.measured_blocks.insert(src_key.clone(), cached.blocks.clone());
            }
            if let Some(lufs) = cached.integrated_lufs {
                audio_ctx.source_lufs.entry(src_key.clone()).or_insert(lufs);
            }
            continue;
        }

        let Some(&item_id) = key_to_item.get(&src_key) else {
            continue;
        };
        let Some(media_src) = app.session.source(item_id) else {
            continue;
        };
        if !media_src.info().has_audio() {
            continue;
        }
        let Some(measured) = measure_source_loudness_blocks(&*media_src) else {
            continue;
        };
        if measured.integrated_lufs.is_some() && !measured.blocks.is_empty() {
            audio_ctx.measured_blocks.insert(src_key.clone(), measured.blocks.clone());
            if let Some(lufs) = measured.integrated_lufs {
                audio_ctx.source_lufs.insert(src_key.clone(), lufs);
            }
        }
        if app.creator.loudness_cache.len() >= MAX_LOUDNESS_CACHE_ENTRIES {
            app.creator.loudness_cache.clear();
        }
        app.creator.loudness_cache.insert(cache_key, measured);
    }
}

/// Measure BS.1770-4 400 ms block energies (10 blocks/sec, dual-mono for mono, BS.1770 channel
/// weights for stereo/5.1/7.1) from a `MediaSource`. Returns `None` on audio decode error so
/// partial failures are never cached.
fn measure_source_loudness_blocks(src: &dyn filmcraft_media::MediaSource) -> Option<CachedLoudness> {
    let sr: u32 = 48_000;
    let total_samples = src.info().duration.to_units_floor(sr as i64).max(0).min((MAX_LOUDNESS_SCAN_SECONDS * sr as usize) as i64) as usize;
    if total_samples == 0 {
        return Some(CachedLoudness { blocks: Vec::new(), integrated_lufs: None });
    }

    let sr_f = f64::from(sr);
    let pre = filmcraft_audio_dsp::loudness::k_prefilter(sr_f);
    let rlb = filmcraft_audio_dsp::loudness::k_rlb(sr_f);

    let sub_len = (sr as usize) / 10; // 100 ms = 4800 samples at 48 kHz
    let chunk_len = sr as usize * 4;
    let mut z: Vec<[f64; 4]> = Vec::new();
    let mut acc: Vec<f64> = Vec::new();
    let mut ring = [0.0_f64; 4];
    let mut ring_pos = 0usize;
    let mut sub_pos = 0usize;
    let mut seen = 0usize;
    let mut blocks = Vec::new();

    let mut pos = 0usize;
    while pos < total_samples {
        let take = chunk_len.min(total_samples - pos);
        let buf = src.audio(pos as i64, take, sr).ok()?;
        let n_ch = buf.channels.len();
        if n_ch == 0 {
            break;
        }
        let frames = buf.channels.iter().map(Vec::len).min().unwrap_or(0);
        if frames == 0 {
            break;
        }
        if z.len() < n_ch {
            z.resize(n_ch, [0.0; 4]);
            acc.resize(n_ch, 0.0);
        }
        let weights = if n_ch == 1 { vec![2.0] } else { filmcraft_audio_dsp::loudness::default_channel_weights(n_ch) };
        let mut i = 0usize;
        while i < frames {
            let step = (frames - i).min(sub_len - sub_pos);
            for (c, ch_samples) in buf.channels.iter().take(n_ch).enumerate() {
                let mut z0 = z[c][0];
                let mut z1 = z[c][1];
                let mut z2 = z[c][2];
                let mut z3 = z[c][3];
                let mut a = acc[c];
                for &sample in ch_samples.iter().skip(i).take(step) {
                    let s = f64::from(sample);
                    let y = pre.b0 * s + z0;
                    z0 = pre.b1 * s - pre.a1 * y + z1;
                    z1 = pre.b2 * s - pre.a2 * y;
                    let w = rlb.b0 * y + z2;
                    z2 = rlb.b1 * y - rlb.a1 * w + z3;
                    z3 = rlb.b2 * y - rlb.a2 * w;
                    a += w * w;
                }
                z[c] = [z0, z1, z2, z3];
                acc[c] = a;
            }
            i += step;
            sub_pos += step;
            if sub_pos == sub_len {
                let mut e = 0.0;
                for (c, a) in acc.iter_mut().enumerate() {
                    let w = weights.get(c).copied().unwrap_or(1.0);
                    e += *a * w;
                    *a = 0.0;
                }
                ring[ring_pos] = e;
                ring_pos = (ring_pos + 1) % 4;
                sub_pos = 0;
                seen += 1;
                if seen >= 4 {
                    let mean_e = (ring[0] + ring[1] + ring[2] + ring[3]) / (4.0 * sub_len as f64);
                    blocks.push(mean_e);
                }
            }
        }
        pos += frames;
    }

    let integrated_lufs = gated_lufs(&blocks);
    Some(CachedLoudness { blocks, integrated_lufs })
}

// -------------------------------------------------------------------------------------------------
// Library, Sources Prune, Relink & Event Poll
// -------------------------------------------------------------------------------------------------

fn handle_library_set(app: &mut FilmcraftApp, p: &Value) -> Outcome {
    app.creator.library_loading = false;
    let is_append = p.get("append").and_then(Value::as_bool) == Some(true);
    if let Some(msg) = str_field(p, "error") {
        app.creator.library_error = Some(msg.to_string());
        app.ui.status = format!("Media Library: {msg}");
        if is_append || p.get("items").is_none() {
            return ok(json!({ "count": app.creator.library_items.len(), "error": msg }));
        }
        if let Some(items_val) = p.get("items")
            && let Ok(items) = serde_json::from_value::<Vec<LibraryClipMeta>>(items_val.clone())
        {
            app.creator.library_items = items;
            app.creator.library_next = None;
        }
        return ok(json!({ "count": app.creator.library_items.len(), "error": msg }));
    }
    let Some(items_val) = p.get("items") else {
        app.creator.library_error = Some("missing `items`".to_string());
        return err("missing `items`");
    };
    let items: Vec<LibraryClipMeta> = match serde_json::from_value(items_val.clone()) {
        Ok(i) => i,
        Err(e) => {
            let msg = format!("invalid `items`: {e}");
            app.creator.library_error = Some(msg.clone());
            return err(msg);
        }
    };
    // a next page (`append`) adds to the list; a new search replaces it
    if is_append {
        let seen: std::collections::HashSet<String> = app.creator.library_items.iter().map(|i| i.version_id.clone()).collect();
        app.creator.library_items.extend(items.into_iter().filter(|i| !seen.contains(&i.version_id)));
    } else {
        app.creator.library_items = items;
    }
    app.creator.library_next = str_field(p, "next").map(str::to_string);
    app.creator.library_error = None;
    ok(json!({ "count": app.creator.library_items.len() }))
}

/// `{ thumbs: { versionId: localJpegPath } }`: thumbnails the host has downloaded for listed Media Library clips.
fn handle_library_thumbs(app: &mut FilmcraftApp, p: &Value) -> Outcome {
    let Some(thumbs) = p.get("thumbs").and_then(Value::as_object) else {
        return err("missing `thumbs`");
    };
    let mut count = 0;
    for item in &mut app.creator.library_items {
        if let Some(path) = thumbs.get(&item.version_id).and_then(Value::as_str) {
            item.extra.insert("thumbPath".to_string(), json!(path));
            count += 1;
        }
    }
    ok(json!({ "count": count }))
}

fn handle_library_insert(app: &mut FilmcraftApp, p: &Value) -> Outcome {
    if app.creator.read_only {
        return err(READ_ONLY_ERR);
    }
    if app.creator.is_trying() {
        return err(TRY_GUARD_ERR);
    }
    let Some(src_val) = p.get("source") else {
        return err("missing `source`");
    };
    let mut source: EdjSource = match serde_json::from_value(src_val.clone()) {
        Ok(s) => s,
        Err(e) => return err(format!("invalid `source`: {e}")),
    };
    let Some(version_id) = str_field(p, "versionId").or_else(|| str_field(p, "sourceKey")).map(str::to_string).or_else(|| source.version_id.clone()) else {
        return err("missing `versionId`");
    };
    if source.version_id.is_none() {
        source.version_id = Some(version_id.clone());
    }

    let binding = extract_source_binding(p, &source);
    source.strip_local_disk_paths();
    let has_audio = binding.as_ref().and_then(|b| b.has_audio).or_else(|| p.get("hasAudio").and_then(Value::as_bool));

    let mut edj = match export_edj_from_session(&app.session, &app.creator) {
        Ok(e) => e,
        Err(e) => return err(e),
    };
    edj.ensure_keys();
    let tl_fps = edj.fps();
    let playhead = current_playhead_frame(&app.session, tl_fps).max(0);
    let rec = p.get("rec").and_then(Value::as_i64).map(|f| f.max(0)).unwrap_or(playhead);
    let in_frame = p.get("in").and_then(Value::as_f64).filter(|n| n.is_finite() && *n >= 0.0).unwrap_or(0.0);
    let clip_len = p.get("len").and_then(Value::as_i64).filter(|&l| l >= 1).unwrap_or_else(|| library_clip_length_frames(&source, tl_fps));
    let include_audio_opt = p.get("includeAudio").and_then(Value::as_bool);
    let gain_db = p.get("gainDb").and_then(Value::as_f64).filter(|n| n.is_finite());
    let default_track = if source_kind_label(&source) == "audio" { "A1" } else { "V1" };
    let track = str_field(p, "track").unwrap_or(default_track).to_string();

    edj.sources.insert(version_id.clone(), source.clone());

    let spec = PlaceClipSpec {
        src: version_id.clone(),
        track: Some(track),
        rec,
        in_frame,
        len: clip_len,
        mode: PlaceMode::Overwrite,
        with_audio: include_audio_opt,
        has_audio,
        gain_db,
        cover_zoom: false,
    };
    let keys = match place_clip_on_timeline(&mut edj, &spec) {
        Ok(k) => k,
        Err(e) => return err(e),
    };
    let prev_media_map = binding.is_some().then(|| app.creator.media_map.clone());
    if let Some(b) = binding {
        bind_source_binding(&mut app.creator, version_id.clone(), b, Some(&source));
    }
    let clip_name = source.name.as_deref().or(source.path.as_deref()).unwrap_or(&version_id);
    let label = format!("Add {clip_name}");

    if let Err(e) = commit_edj_undo_step(
        &mut app.session,
        &mut app.creator,
        &edj,
        &label,
        CommitOptions { playhead_frame: Some(rec), selected_keys: Some(&keys), marks: None },
    ) {
        if let Some(prev) = prev_media_map {
            app.creator.media_map = prev;
        }
        return err(e);
    }
    ok(json!({ "ok": true, "versionId": version_id, "keys": keys, "playhead": rec }))
}

fn library_clip_length_frames(source: &EdjSource, tl_fps: f64) -> i64 {
    let default_len = (5.0 * tl_fps).round().max(1.0) as i64;
    if source.is_still() {
        return default_len;
    }
    let Some(src_dur) = source.dur.filter(|&d| d > 0) else {
        return default_len;
    };
    let sfps = source.fps.filter(|f| f.is_finite() && *f > 0.0).unwrap_or(tl_fps);
    ((src_dur as f64 / sfps) * tl_fps).round().max(1.0) as i64
}

fn handle_sources_prune_unused(app: &mut FilmcraftApp) -> Outcome {
    if app.creator.read_only {
        return err(READ_ONLY_ERR);
    }
    if app.creator.is_trying() {
        return err(TRY_GUARD_ERR);
    }
    let edj = match export_edj_from_session(&app.session, &app.creator) {
        Ok(e) => e,
        Err(e) => return err(e),
    };
    let summary = local_sources_summary(&edj);
    let removed: Vec<String> = summary.unused.iter().map(|u| u.key.clone()).collect();
    if removed.is_empty() {
        return ok(json!({ "removed": [], "localCount": summary.all.len() }));
    }
    let next_edj = remove_unused_sources(&edj, &removed);
    let playhead = current_playhead_frame(&app.session, next_edj.fps());
    if let Err(e) = commit_edj_undo_step(
        &mut app.session,
        &mut app.creator,
        &next_edj,
        "Prune unused local sources",
        CommitOptions { playhead_frame: Some(playhead), ..CommitOptions::default() },
    ) {
        return err(e);
    }
    let local_count = local_sources_summary(&next_edj).all.len();
    ok(json!({ "removed": removed, "localCount": local_count }))
}

fn handle_relink(app: &mut FilmcraftApp, p: &Value) -> Outcome {
    if app.creator.read_only {
        return err(READ_ONLY_ERR);
    }
    if app.creator.is_trying() {
        return err(TRY_GUARD_ERR);
    }
    let Some(local_key) = str_field(p, "localKey").map(str::to_string) else {
        return err("missing `localKey`");
    };
    let Some(version_id) = str_field(p, "versionId").map(str::to_string) else {
        return err("missing `versionId`");
    };
    let Some(src_val) = p.get("source") else {
        return err("missing `source`");
    };
    let mut source: EdjSource = match serde_json::from_value(src_val.clone()) {
        Ok(s) => s,
        Err(e) => return err(format!("invalid `source`: {e}")),
    };

    let binding = extract_source_binding(p, &source);
    source.strip_local_disk_paths();

    let edj = match export_edj_from_session(&app.session, &app.creator) {
        Ok(e) => e,
        Err(e) => return err(e),
    };
    let next_edj = relink_timeline_source(&edj, &local_key, &version_id, &source);
    let playhead = current_playhead_frame(&app.session, next_edj.fps());
    let prev_media_map = binding.is_some().then(|| app.creator.media_map.clone());
    if let Some(b) = binding {
        bind_source_binding(&mut app.creator, version_id.clone(), b, Some(&source));
    }
    if let Err(e) = commit_edj_undo_step(
        &mut app.session,
        &mut app.creator,
        &next_edj,
        "Relink local clip",
        CommitOptions { playhead_frame: Some(playhead), ..CommitOptions::default() },
    ) {
        if let Some(prev) = prev_media_map {
            app.creator.media_map = prev;
        }
        return err(e);
    }
    app.creator.loudness_cache.clear();
    let local_count = local_sources_summary(&next_edj).all.len();
    ok(json!({ "relinked": true, "localCount": local_count }))
}

fn extract_source_binding(p: &Value, source: &EdjSource) -> Option<MediaBinding> {
    let file_path = str_field(p, "file_path")
        .or_else(|| str_field(p, "filePath"))
        .or_else(|| source.extra.get("file_path").and_then(Value::as_str))
        .or_else(|| source.extra.get("filePath").and_then(Value::as_str))?
        .to_string();
    let proxy_path = str_field(p, "proxy_path")
        .or_else(|| str_field(p, "proxyPath"))
        .or_else(|| source.extra.get("proxy_path").and_then(Value::as_str))
        .or_else(|| source.extra.get("proxyPath").and_then(Value::as_str))
        .map(str::to_string);
    let has_audio = p.get("hasAudio").or_else(|| p.get("has_audio")).and_then(Value::as_bool);
    Some(MediaBinding { file_path, proxy_path, has_audio, ..MediaBinding::default() })
}

fn handle_events_poll(app: &mut FilmcraftApp) -> Outcome {
    if app.creator.enabled || app.creator.session.is_some() {
        let dirty = app.session.is_dirty();
        let local_count = cached_local_source_count(&app.session, &mut app.creator);
        if app.creator.last_reported_dirty != Some((dirty, local_count)) {
            app.creator.last_reported_dirty = Some((dirty, local_count));
            app.creator.push_raw_event("dirty", json!({ "dirty": dirty, "localCount": local_count }));
        }
    }
    let events = app.creator.drain_events();
    ok(json!({ "events": events }))
}

// -------------------------------------------------------------------------------------------------
// Parsing helpers
// -------------------------------------------------------------------------------------------------

fn str_field<'a>(p: &'a Value, key: &str) -> Option<&'a str> {
    p.get(key).and_then(Value::as_str).filter(|s| !s.is_empty())
}

fn extract_open_edj(p: &Value) -> Result<EdjTimeline, String> {
    let raw = p
        .get("edj")
        .or_else(|| p.get("draft").and_then(|d| d.get("timeline")))
        .or_else(|| p.get("timeline"))
        .ok_or_else(|| "missing `edj` or `draft.timeline`".to_string())?;
    parse_edj_value(raw)
}

fn parse_edj_value(raw: &Value) -> Result<EdjTimeline, String> {
    match serde_json::from_value::<EdjTimeline>(raw.clone()) {
        Ok(edj) => Ok(edj),
        Err(edj_err) => {
            serde_json::from_value::<DraftTimeline>(raw.clone()).map(|draft| draft_to_edj(&draft)).map_err(|_| format!("invalid `edj` timeline: {edj_err}"))
        }
    }
}

fn parse_media_map(p: &Value, sources: &BTreeMap<String, EdjSource>) -> BTreeMap<String, MediaBinding> {
    let mut map: BTreeMap<String, MediaBinding> = BTreeMap::new();

    for (key, src) in sources {
        if let Some(fp) = src.extra.get("file_path").or_else(|| src.extra.get("filePath")).and_then(Value::as_str) {
            let proxy = src.extra.get("proxy_path").or_else(|| src.extra.get("proxyPath")).and_then(Value::as_str).map(str::to_string);
            map.insert(key.clone(), MediaBinding { file_path: fp.to_string(), proxy_path: proxy, ..MediaBinding::default() });
        }
    }

    if let Some(paths) = p.get("media_paths").and_then(Value::as_object) {
        for (key, val) in paths {
            if let Some(fp) = val.as_str() {
                map.entry(key.clone())
                    .and_modify(|b| b.file_path = fp.to_string())
                    .or_insert_with(|| MediaBinding { file_path: fp.to_string(), ..MediaBinding::default() });
            }
        }
    }

    if let Some(mm) = p.get("mediaMap").and_then(Value::as_object) {
        for (key, val) in mm {
            if let Some(binding) = parse_media_binding(val) {
                map.insert(key.clone(), binding);
            }
        }
    }

    map
}

fn parse_media_binding(val: &Value) -> Option<MediaBinding> {
    if let Ok(binding) = serde_json::from_value::<MediaBinding>(val.clone()) {
        return Some(binding);
    }
    let obj = val.as_object()?;
    let file_path = obj.get("file_path").or_else(|| obj.get("filePath")).and_then(Value::as_str)?.to_string();
    let proxy_path = obj.get("proxy_path").or_else(|| obj.get("proxyPath")).and_then(Value::as_str).map(str::to_string);
    let has_audio = obj.get("has_audio").or_else(|| obj.get("hasAudio")).and_then(Value::as_bool);
    Some(MediaBinding { file_path, proxy_path, has_audio, ..MediaBinding::default() })
}

fn parse_vec<T: serde::de::DeserializeOwned>(value: Option<&Value>) -> Vec<T> {
    value.and_then(|v| serde_json::from_value::<Vec<T>>(v.clone()).ok()).unwrap_or_default()
}

fn parse_library_items(p: &Value) -> Vec<LibraryClipMeta> {
    for key in ["libraryClips", "library"] {
        if let Some(v) = p.get(key)
            && let Ok(items) = serde_json::from_value::<Vec<LibraryClipMeta>>(v.clone())
        {
            return items;
        }
    }
    Vec::new()
}

fn parse_takes_index(p: &Value) -> Vec<TakeLineMeta> {
    let Some(arr) = p.get("takesIndex").or_else(|| p.get("lines")).and_then(Value::as_array) else {
        return Vec::new();
    };
    arr.iter().filter_map(parse_take_line_meta).collect()
}

fn parse_take_line_meta(v: &Value) -> Option<TakeLineMeta> {
    if let Ok(meta) = serde_json::from_value::<TakeLineMeta>(v.clone()) {
        return Some(meta);
    }
    let obj = v.as_object()?;
    let id = obj.get("lineId").or_else(|| obj.get("id")).and_then(Value::as_str)?.to_string();
    let text = obj.get("text").and_then(Value::as_str).unwrap_or_default().to_string();
    let mut extra = BTreeMap::new();
    for (k, val) in obj {
        if !matches!(k.as_str(), "lineId" | "id" | "text" | "takes") {
            extra.insert(k.clone(), val.clone());
        }
    }
    Some(TakeLineMeta { id, text, takes: Vec::new(), extra })
}

fn parse_filed_review(value: &Value) -> Option<FiledReview> {
    let obj = value.as_object()?;
    let asset_id = obj.get("assetId").or_else(|| obj.get("asset_id")).and_then(Value::as_str)?.to_string();
    let version = obj.get("version").or_else(|| obj.get("n")).and_then(Value::as_i64).unwrap_or(0);
    Some(FiledReview { asset_id, version })
}

// -------------------------------------------------------------------------------------------------
// Unit tests
// -------------------------------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use filmcraft_engine::Session;
    use serde_json::{Value, json};

    use crate::FilmcraftApp;
    use crate::control::{ControlRequest, Outcome, handle as dispatch};
    use crate::creator::CreatorUiEvent;

    fn test_app() -> FilmcraftApp {
        FilmcraftApp::new(Session::default())
    }

    fn call(app: &mut FilmcraftApp, method: &str, params: Value) -> Value {
        let (req, rx) = ControlRequest::new(method, params);
        match dispatch(app, &egui::Context::default(), &req) {
            Outcome::Done(v) => v,
            Outcome::Pending => rx.recv_timeout(std::time::Duration::from_secs(15)).expect("pending ct.* request timed out"),
            _ => panic!("ct.* method `{method}` must return Outcome::Done or Outcome::Pending"),
        }
    }

    fn sample_edj() -> Value {
        json!({
            "edj_version": 2,
            "timeline": { "fps": 30.0, "width": 1920, "height": 1080, "name": "Version A" },
            "sources": {
                "src_a": { "path": "take1.mp4", "versionId": "ver_a", "fps": 30.0, "dur": 300, "w": 1920, "h": 1080 },
                "local_1": {
                    "path": "broll.mp4",
                    "name": "broll.mp4",
                    "fps": 30.0,
                    "dur": 120,
                    "w": 1920,
                    "h": 1080,
                    "local": true,
                    "localPath": "/tmp/broll.mp4",
                    "localSize": 1024
                }
            },
            "tracks": {
                "V1": {
                    "items": [
                        { "src": "src_a", "in": 0, "len": 60, "rec": 0, "link": 1 },
                        { "src": "local_1", "in": 0, "len": 30, "rec": 60 }
                    ]
                },
                "A1": {
                    "items": [
                        { "src": "src_a", "in": 0, "len": 60, "rec": 0, "link": 1 }
                    ]
                }
            },
            "markers": [
                { "frame": 0, "name": "L1", "color": "Blue" },
                { "frame": 60, "name": "L2", "color": "Blue" }
            ]
        })
    }

    fn open_sample(app: &mut FilmcraftApp) -> Value {
        call(
            app,
            "ct.session.open",
            json!({
                "editId": "edit_1",
                "draftName": "v1",
                "editName": "My Edit",
                "title": "Version A",
                "workspaceId": "ws_1",
                "edj": sample_edj(),
                "mediaMap": {
                    "src_a": { "file_path": "/tmp/take1.mp4", "proxy_path": "/tmp/take1_proxy.mp4" }
                },
                "media_paths": {
                    "local_1": "/tmp/broll.mp4"
                },
                "takesIndex": [
                    { "lineId": "L1", "text": "Hello world", "takeCount": 2 },
                    { "lineId": "L2", "text": "Second line", "takeCount": 1 }
                ],
                "versions": [
                    { "name": "v1", "title": "Version A", "active": true }
                ],
                "filed": { "assetId": "asset_9", "n": 3 }
            }),
        )
    }

    #[test]
    fn session_open_export_and_status_roundtrip() {
        let mut app = test_app();
        let opened = open_sample(&mut app);
        assert_eq!(opened["ok"], true, "{opened}");
        assert_eq!(opened["result"]["editId"], "edit_1");
        assert_eq!(opened["result"]["draftName"], "v1");
        assert_eq!(opened["result"]["localCount"], 1);
        assert!(app.creator.enabled);
        assert_eq!(app.creator.takes_index.len(), 2);
        assert_eq!(app.creator.takes_index[0].id, "L1");
        assert_eq!(app.creator.media_map.get("src_a").map(|m| m.file_path.as_str()), Some("/tmp/take1.mp4"));
        assert_eq!(app.creator.media_map.get("src_a").and_then(|m| m.proxy_path.as_deref()), Some("/tmp/take1_proxy.mp4"));
        assert_eq!(app.creator.media_map.get("local_1").map(|m| m.file_path.as_str()), Some("/tmp/broll.mp4"));
        assert_eq!(app.creator.filed.as_ref().map(|f| (f.asset_id.as_str(), f.version)), Some(("asset_9", 3)));

        let status = call(&mut app, "ct.session.status", json!({}));
        assert_eq!(status["ok"], true);
        assert_eq!(status["result"]["enabled"], true);
        assert_eq!(status["result"]["editId"], "edit_1");
        assert_eq!(status["result"]["draftName"], "v1");
        assert_eq!(status["result"]["title"], "Version A");
        assert_eq!(status["result"]["dirty"], false);
        assert_eq!(status["result"]["tryingTake"], false);
        assert_eq!(status["result"]["localCount"], 1);

        let exported = call(&mut app, "ct.session.export_edj", json!({}));
        assert_eq!(exported["ok"], true, "{exported}");
        assert_eq!(exported["result"]["dirty"], false);
        assert_eq!(exported["result"]["localCount"], 1);
        assert_eq!(exported["result"]["edj"]["tracks"]["V1"]["items"].as_array().map(Vec::len), Some(2));
    }

    #[test]
    fn session_open_accepts_raw_native_bundle_draft_timeline() {
        let mut app = test_app();
        let opened = call(
            &mut app,
            "ct.session.open",
            json!({
                "editId": "edit_bundle",
                "draftName": "main",
                "title": "Main Cut",
                "draft": {
                    "timeline": {
                        "name": "Main Cut",
                        "fps": 30.0,
                        "width": 1920,
                        "height": 1080,
                        "sources": {
                            "s1": { "path": "clip.mp4", "fps": 30.0, "dur": 90, "w": 1920, "h": 1080 }
                        },
                        "tracks": {
                            "V1": { "items": [{ "src": "s1", "in": 0, "len": 45, "rec": 0 }] }
                        },
                        "markers": []
                    }
                }
            }),
        );
        assert_eq!(opened["ok"], true, "{opened}");
        assert_eq!(opened["result"]["editId"], "edit_bundle");
        assert_eq!(opened["result"]["localCount"], 0);
    }

    #[test]
    fn takes_set_try_drop_and_keep_flow() {
        let mut app = test_app();
        open_sample(&mut app);

        let set_res = call(
            &mut app,
            "ct.takes.set",
            json!({
                "line": "L1",
                "text": "Hello world",
                "takes": [
                    { "first": 0, "last": 2, "score": 0.95, "src": "src_a", "s": 0.0, "e": 2.0, "cut": [[0.0, 60.0]] },
                    { "first": 3, "last": 5, "score": 0.90, "src": "src_b", "s": 0.0, "e": 3.0, "cut": [[10.0, 100.0]] }
                ],
                "sources": {
                    "src_b": { "path": "take2.mp4", "versionId": "ver_b", "fps": 30.0, "dur": 300, "w": 1920, "h": 1080 }
                },
                "media_paths": {
                    "src_b": "/tmp/take2.mp4"
                }
            }),
        );
        assert_eq!(set_res["ok"], true, "{set_res}");
        assert_eq!(set_res["result"]["line"], "L1");
        assert_eq!(set_res["result"]["count"], 2);
        assert_eq!(app.creator.media_map.get("src_b").map(|m| m.file_path.as_str()), Some("/tmp/take2.mp4"));

        // Try take 2
        let try_res = call(&mut app, "ct.takes.try", json!({ "lineId": "L1", "take": 2 }));
        assert_eq!(try_res["ok"], true, "{try_res}");
        assert_eq!(try_res["result"]["trying"], true);
        assert_eq!(try_res["result"]["lineId"], "L1");
        assert_eq!(try_res["result"]["take"], 2);
        assert!(app.creator.is_trying());

        // Export and nle.run must be refused while trying
        let blocked_export = call(&mut app, "ct.session.export_edj", json!({}));
        assert_eq!(blocked_export["ok"], false);
        assert!(blocked_export["error"].as_str().unwrap().contains("Enter keeps"));

        let blocked_run = call(&mut app, "ct.nle.run", json!({ "commands": [] }));
        assert_eq!(blocked_run["ok"], false);
        assert!(blocked_run["error"].as_str().unwrap().contains("Enter keeps"));

        // Drop restores exact original timeline without adding undo entries
        let drop_res = call(&mut app, "ct.takes.drop", json!({}));
        assert_eq!(drop_res["ok"], true);
        assert_eq!(drop_res["result"]["dropped"], true);
        assert!(!app.creator.is_trying());
        assert!(app.session.history.undo.is_empty());

        let after_drop = call(&mut app, "ct.session.export_edj", json!({}));
        assert_eq!(after_drop["result"]["edj"]["tracks"]["V1"]["items"][0]["src"], "src_a");

        // Try take 2 again and Keep -> commits 1 undo step
        let try_again = call(&mut app, "ct.takes.try", json!({ "lineId": "L1", "take": 2 }));
        assert_eq!(try_again["ok"], true, "{try_again}");
        let keep_res = call(&mut app, "ct.takes.keep", json!({}));
        assert_eq!(keep_res["ok"], true, "{keep_res}");
        assert_eq!(keep_res["result"]["kept"], true);
        assert!(!app.creator.is_trying());
        assert_eq!(app.session.history.undo.len(), 1);

        let after_keep = call(&mut app, "ct.session.export_edj", json!({}));
        assert_eq!(after_keep["ok"], true, "{after_keep}");
        assert_eq!(after_keep["result"]["edj"]["tracks"]["V1"]["items"][0]["src"], "src_b");
    }

    #[test]
    fn nle_state_and_nle_run_commit_single_undo_step() {
        let mut app = test_app();
        open_sample(&mut app);

        let st = call(&mut app, "ct.nle.state", json!({}));
        assert_eq!(st["ok"], true, "{st}");
        assert_eq!(st["result"]["fps"], 30.0);
        assert_eq!(st["result"]["tracks"]["V1"]["clips"][0]["ref"], "V1:1");
        assert_eq!(st["result"]["tracks"]["V1"]["clips"][1]["ref"], "V1:2");

        let run = call(
            &mut app,
            "ct.nle.run",
            json!({
                "commands": [
                    { "id": "enable", "ref": "V1:2" },
                    { "id": "seek", "params": { "seconds": 1.0 } }
                ]
            }),
        );
        assert_eq!(run["ok"], true, "{run}");
        assert_eq!(run["result"]["playhead"], 1.0);
        assert_eq!(run["result"]["tracks"]["V1"]["clips"][1]["off"], true);
        assert_eq!(app.session.history.undo.len(), 1);
        assert!(app.session.is_dirty());

        // Read-only blocks nle.run
        app.creator.read_only = true;
        let blocked = call(&mut app, "ct.nle.run", json!({ "commands": [] }));
        assert_eq!(blocked["ok"], false);
        assert!(blocked["error"].as_str().unwrap().contains("read-only"));
    }

    #[test]
    fn relink_replaces_local_source_and_binds_media() {
        let mut app = test_app();
        open_sample(&mut app);

        let res = call(
            &mut app,
            "ct.relink",
            json!({
                "localKey": "local_1",
                "versionId": "ver_ingested",
                "file_path": "/tmp/ingested_broll.mp4",
                "source": {
                    "versionId": "ver_ingested",
                    "name": "broll.mp4",
                    "fps": 30.0,
                    "dur": 120,
                    "w": 1920,
                    "h": 1080
                }
            }),
        );
        assert_eq!(res["ok"], true, "{res}");
        assert_eq!(res["result"]["relinked"], true);
        assert_eq!(res["result"]["localCount"], 0);
        assert_eq!(app.creator.media_map.get("ver_ingested").map(|m| m.file_path.as_str()), Some("/tmp/ingested_broll.mp4"));

        let exported = call(&mut app, "ct.session.export_edj", json!({}));
        assert_eq!(exported["result"]["localCount"], 0);
        assert_eq!(exported["result"]["edj"]["tracks"]["V1"]["items"][1]["src"], "ver_ingested");
    }

    #[test]
    fn library_set_mark_saved_and_events_poll_dirty_tracking() {
        let mut app = test_app();
        open_sample(&mut app);

        let lib = call(
            &mut app,
            "ct.library.set",
            json!({
                "items": [
                    { "versionId": "v_clip_1", "name": "Intro.mp4", "mediaKind": "video" }
                ]
            }),
        );
        assert_eq!(lib["ok"], true, "{lib}");
        assert_eq!(lib["result"]["count"], 1);
        assert_eq!(app.creator.library_items.len(), 1);
        assert!(!app.creator.library_loading);

        // Freshly opened session has no dirty change yet
        let poll0 = call(&mut app, "ct.events.poll", json!({}));
        assert_eq!(poll0["ok"], true);
        assert_eq!(poll0["result"]["events"].as_array().map(Vec::len), Some(0));

        // Mutate timeline + push a UI event -> poll returns both UI event and dirty transition
        app.creator.push_event(CreatorUiEvent::Save);
        let run = call(&mut app, "ct.nle.run", json!({ "commands": [{ "id": "enable", "ref": "V1:1" }] }));
        assert_eq!(run["ok"], true, "{run}");
        let poll1 = call(&mut app, "ct.events.poll", json!({}));
        let events = poll1["result"]["events"].as_array().unwrap();
        assert_eq!(events.len(), 2, "{poll1}");
        assert_eq!(events[0]["type"], "save");
        assert_eq!(events[1]["type"], "dirty");
        assert_eq!(events[1]["dirty"], true);
        assert_eq!(events[1]["localCount"], 1);

        // mark_saved resets dirty flag and updates filed review
        let saved = call(&mut app, "ct.session.mark_saved", json!({ "filed": { "assetId": "asset_10", "version": 4 } }));
        assert_eq!(saved["ok"], true);
        assert_eq!(saved["result"]["dirty"], false);
        assert_eq!(app.creator.filed.as_ref().map(|f| (f.asset_id.as_str(), f.version)), Some(("asset_10", 4)));

        // mark_saved with filed: null clears filed review
        let cleared = call(&mut app, "ct.session.mark_saved", json!({ "filed": null }));
        assert_eq!(cleared["ok"], true);
        assert!(app.creator.filed.is_none());
    }

    #[test]
    fn session_close_lets_go_of_the_draft() {
        let mut app = test_app();
        open_sample(&mut app);
        let epoch = app.session.document_epoch;
        let seq = app.session.state.active_sequence.expect("active sequence");
        let project = app.session.project.clone();
        // Populate both the CPU frame cache (`done`) and the GPU plan cache (`plans`) so the test
        // actually proves `ct.session.close` frees both.
        let cpu_key =
            crate::frames::FrameKey { target: crate::frames::Target::Sequence(seq), frame: 0, size: 100, revision: app.session.revision, draft: false };
        let gpu_key = crate::frames::FrameKey {
            target: crate::frames::Target::SequencePlan(seq, filmcraft_render::plan::DeviceCaps::NONE),
            frame: 0,
            size: 100,
            revision: app.session.revision,
            draft: false,
        };
        app.frames.request(cpu_key, filmcraft_time::Tick(0), 0.1, &project, 0);
        app.frames.request(gpu_key, filmcraft_time::Tick(0), 0.1, &project, 0);
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while (app.frames.cache_usage().0 == 0 || app.frames.plan_cache_count() == 0) && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        assert!(app.frames.cache_usage().0 > 0, "precondition: CPU frame cache must be non-empty before close");
        assert!(app.frames.plan_cache_count() > 0, "precondition: GPU plan cache must be non-empty before close");

        app.creator.library_initialized = true;
        app.creator.library_query = "b-roll".to_string();
        app.creator.library_search_pending_since = Some(1.5);
        app.creator.library_last_dispatched = "b-roll".to_string();
        let res = call(&mut app, "ct.session.close", json!({}));
        assert_eq!(res["ok"], true, "{res}");
        assert_ne!(app.session.document_epoch, epoch, "the draft's timeline is closed, not kept");
        assert!(app.session.state.active_sequence.is_none());
        assert_eq!(app.frames.cache_usage().0, 0);
        assert_eq!(app.frames.plan_cache_count(), 0);
        assert!(!app.creator.library_initialized, "reopening a draft must re-trigger the initial library search");
        assert!(app.creator.library_query.is_empty());
        assert!(app.creator.library_search_pending_since.is_none());
        assert!(app.creator.library_last_dispatched.is_empty());
        assert!(!app.session.is_dirty());
    }

    #[test]
    fn library_set_appends_next_page_and_takes_thumbs() {
        let mut app = test_app();
        open_sample(&mut app);
        assert!(!app.creator.library_initialized, "fresh open without preloaded clips triggers initial search");
        call(&mut app, "ct.library.set", json!({ "items": [{ "versionId": "v1", "name": "a" }], "next": "c1" }));
        assert_eq!(app.creator.library_next.as_deref(), Some("c1"));
        // a failed next-page fetch keeps already-loaded items and the retry cursor
        call(&mut app, "ct.library.set", json!({ "append": true, "items": [], "error": "timeout" }));
        assert_eq!(app.creator.library_items.len(), 1);
        assert_eq!(app.creator.library_next.as_deref(), Some("c1"));
        assert_eq!(app.creator.library_error.as_deref(), Some("timeout"));
        call(&mut app, "ct.library.set", json!({ "append": true, "items": [{ "versionId": "v1", "name": "a" }, { "versionId": "v2", "name": "b" }] }));
        assert_eq!(app.creator.library_items.len(), 2);
        assert!(app.creator.library_next.is_none());
        assert!(app.creator.library_error.is_none());
        let res = call(&mut app, "ct.library.thumbs", json!({ "thumbs": { "v2": "/cache/v2.jpg" } }));
        assert_eq!(res["result"]["count"], 1);
        assert_eq!(app.creator.library_items[1].extra.get("thumbPath"), Some(&json!("/cache/v2.jpg")));
        // a new search replaces the list
        call(&mut app, "ct.library.set", json!({ "items": [{ "versionId": "v3", "name": "c" }] }));
        assert_eq!(app.creator.library_items.len(), 1);
        // a fresh search error clears items AND keeps the error message visible
        call(&mut app, "ct.library.set", json!({ "items": [], "error": "offline" }));
        assert!(app.creator.library_items.is_empty());
        assert_eq!(app.creator.library_error.as_deref(), Some("offline"));
    }

    #[test]
    fn library_set_accepts_asset_card_shape_and_clears_loading_on_error() {
        let mut app = test_app();
        open_sample(&mut app);

        app.creator.library_loading = true;
        let ok_res = call(
            &mut app,
            "ct.library.set",
            json!({
                "items": [
                    {
                        "versionId": "ver_card_1",
                        "assetId": "asset_1",
                        "title": "Hero Shot",
                        "kind": "video",
                        "durationS": 12.5,
                        "width": 3840,
                        "height": 2160
                    }
                ]
            }),
        );
        assert_eq!(ok_res["ok"], true, "{ok_res}");
        assert!(!app.creator.library_loading);
        assert!(app.creator.library_error.is_none());
        let item = &app.creator.library_items[0];
        assert_eq!(item.name, "Hero Shot");
        assert_eq!(item.media_kind.as_deref(), Some("video"));
        assert_eq!(item.w, Some(3840));
        assert_eq!(item.h, Some(2160));
        assert_eq!(item.extra.get("durationS"), Some(&json!(12.5)));

        // Host error clears loading and stores library_error
        app.creator.library_loading = true;
        let err_res = call(&mut app, "ct.library.set", json!({ "error": "offline" }));
        assert_eq!(err_res["ok"], true, "{err_res}");
        assert!(!app.creator.library_loading);
        assert_eq!(app.creator.library_error.as_deref(), Some("offline"));

        // Invalid payload also clears loading
        app.creator.library_loading = true;
        let bad_res = call(&mut app, "ct.library.set", json!({ "items": "not-an-array" }));
        assert_eq!(bad_res["ok"], false);
        assert!(!app.creator.library_loading);
        assert!(app.creator.library_error.is_some());
    }

    #[test]
    fn library_insert_adds_linked_video_audio_audio_only_and_strips_paths() {
        let mut app = test_app();
        open_sample(&mut app);

        // Move playhead to frame 90 (end of existing clips)
        let seek = call(&mut app, "ct.nle.run", json!({ "commands": [{ "id": "seek", "params": { "seconds": 3.0 } }] }));
        assert_eq!(seek["ok"], true, "{seek}");

        let ins = call(
            &mut app,
            "ct.library.insert",
            json!({
                "versionId": "ver_lib_1",
                "file_path": "/Users/dev/cache/ver_lib_1.mp4",
                "proxy_path": "/Users/dev/cache/ver_lib_1_proxy.mp4",
                "hasAudio": true,
                "source": {
                    "versionId": "ver_lib_1",
                    "name": "B-Roll.mp4",
                    "fps": 30.0,
                    "dur": 90,
                    "w": 1920,
                    "h": 1080,
                    "file_path": "/Users/dev/cache/ver_lib_1.mp4",
                    "proxy_path": "/Users/dev/cache/ver_lib_1_proxy.mp4"
                }
            }),
        );
        assert_eq!(ins["ok"], true, "{ins}");
        assert_eq!(ins["result"]["versionId"], "ver_lib_1");
        assert_eq!(ins["result"]["keys"].as_array().map(Vec::len), Some(2));
        assert_eq!(app.creator.media_map.get("ver_lib_1").map(|m| m.file_path.as_str()), Some("/Users/dev/cache/ver_lib_1.mp4"));
        assert_eq!(app.creator.media_map.get("ver_lib_1").and_then(|m| m.proxy_path.as_deref()), Some("/Users/dev/cache/ver_lib_1_proxy.mp4"));

        let exported = call(&mut app, "ct.session.export_edj", json!({}));
        let edj = &exported["result"]["edj"];
        assert!(edj["sources"]["ver_lib_1"].get("file_path").is_none());
        assert!(edj["sources"]["ver_lib_1"].get("proxy_path").is_none());
        let v1_last = edj["tracks"]["V1"]["items"].as_array().unwrap().last().unwrap();
        let a1_last = edj["tracks"]["A1"]["items"].as_array().unwrap().last().unwrap();
        assert_eq!(v1_last["src"], "ver_lib_1");
        assert_eq!(v1_last["rec"], 90);
        assert_eq!(v1_last["len"], 90);
        assert_eq!(a1_last["src"], "ver_lib_1");
        assert_eq!(v1_last["link"], a1_last["link"]);

        // Audio-only clip with missing dur -> defaults to 5s (150 frames @ 30fps) on A1 only
        let ins_audio = call(
            &mut app,
            "ct.library.insert",
            json!({
                "versionId": "ver_sfx_1",
                "file_path": "/Users/dev/cache/whoosh.wav",
                "source": {
                    "versionId": "ver_sfx_1",
                    "name": "Whoosh.wav",
                    "mediaKind": "audio"
                }
            }),
        );
        assert_eq!(ins_audio["ok"], true, "{ins_audio}");
        assert_eq!(ins_audio["result"]["keys"].as_array().map(Vec::len), Some(1));
        let exp2 = call(&mut app, "ct.session.export_edj", json!({}));
        let a1_items = exp2["result"]["edj"]["tracks"]["A1"]["items"].as_array().unwrap();
        assert!(a1_items.iter().any(|i| i["src"] == "ver_sfx_1" && i["len"] == 150));

        // Read-only blocks ct.library.insert
        app.creator.read_only = true;
        let blocked = call(&mut app, "ct.library.insert", json!({ "versionId": "v_x", "source": { "name": "x.mp4" } }));
        assert_eq!(blocked["ok"], false);
        assert!(blocked["error"].as_str().unwrap().contains("read-only"));
    }

    #[test]
    fn menu_file_save_intercept_and_export_strips_disk_paths() {
        let mut app = test_app();
        // Open EDJ whose source.extra contains local disk path keys
        let mut edj = sample_edj();
        edj["sources"]["src_a"]["file_path"] = json!("/Users/alice/take1.mp4");
        edj["sources"]["src_a"]["proxy_path"] = json!("/Users/alice/take1_proxy.mp4");
        edj["sources"]["src_a"]["thumb_path"] = json!("/Users/alice/take1.jpg");
        let opened = call(&mut app, "ct.session.open", json!({ "editId": "e1", "draftName": "v1", "edj": edj }));
        assert_eq!(opened["ok"], true, "{opened}");
        assert_eq!(app.creator.media_map.get("src_a").map(|m| m.file_path.as_str()), Some("/Users/alice/take1.mp4"));

        let exported = call(&mut app, "ct.session.export_edj", json!({}));
        let src_a = &exported["result"]["edj"]["sources"]["src_a"];
        assert!(src_a.get("file_path").is_none());
        assert!(src_a.get("proxy_path").is_none());
        assert!(src_a.get("thumb_path").is_none());

        // Invoking file.save menu/shortcut command in Creator mode queues CreatorUiEvent::Save
        let _ = crate::menus::invoke_command(&mut app, &egui::Context::default(), "file.save", json!({}));
        let poll = call(&mut app, "ct.events.poll", json!({}));
        let events = poll["result"]["events"].as_array().unwrap();
        assert!(events.iter().any(|e| e["type"] == "save"), "{poll}");
    }

    /// A draft is saved to its server: a project file opened, saved elsewhere or closed under it would lose the draft.
    #[test]
    fn a_draft_has_no_project_file_commands() {
        let mut app = FilmcraftApp::new(filmcraft_engine::Session::default());
        let has = |app: &FilmcraftApp, id: &str| crate::menus::menu_items(app).iter().any(|item| item.id == id);
        assert!(has(&app, "file.saveAs") && has(&app, "file.open"));
        let _ = app.session.execute("file.newBin", json!({"name": "unsaved"}));
        assert!(crate::panels::clip_dialogs::intercept_quit(&mut app), "the app's own project asks before it quits");
        app.ui.clip_dialog = None;
        app.creator.enabled = true;
        assert!(!has(&app, "file.saveAs") && !has(&app, "file.open") && !has(&app, "file.closeProject"));
        assert!(has(&app, "file.save") && has(&app, "file.import"), "what a draft uses stays");
        let ctx = egui::Context::default();
        assert!(crate::menus::invoke_command(&mut app, &ctx, "file.saveAs", json!({})).is_err());
        assert!(!crate::panels::clip_dialogs::intercept_quit(&mut app), "the Mac app asks about unsaved work");
    }

    #[test]
    fn takes_set_merges_media_map_and_error_clears_loading() {
        let mut app = test_app();
        open_sample(&mut app);

        app.creator.takes_loading.push("L1".to_string());
        let err_res = call(&mut app, "ct.takes.set", json!({ "lineId": "L1", "error": "server 500" }));
        assert_eq!(err_res["ok"], true, "{err_res}");
        assert!(app.creator.takes_loading.is_empty());
        assert_eq!(app.creator.takes_errors.get("L1").map(String::as_str), Some("server 500"));

        // Subsequent success clears takes_errors, merges top-level mediaMap, and strips extra paths
        app.creator.takes_loading.push("L1".to_string());
        let ok_res = call(
            &mut app,
            "ct.takes.set",
            json!({
                "line": "L1",
                "text": "Hello world",
                "takes": [
                    { "first": 0, "last": 2, "score": 0.9, "src": "src_b", "s": 0.0, "e": 2.0, "cut": [[0.0, 60.0]] }
                ],
                "sources": {
                    "src_b": { "path": "take2.mp4", "versionId": "ver_b", "fps": 30.0, "dur": 300, "file_path": "/Users/bob/take2.mp4" }
                },
                "mediaMap": {
                    "src_b": { "filePath": "/Users/bob/take2.mp4", "proxyPath": "/Users/bob/take2_proxy.mp4", "hasAudio": true }
                }
            }),
        );
        assert_eq!(ok_res["ok"], true, "{ok_res}");
        assert!(app.creator.takes_loading.is_empty());
        assert!(!app.creator.takes_errors.contains_key("L1"));
        let binding = app.creator.media_map.get("src_b").expect("src_b bound");
        assert_eq!(binding.file_path, "/Users/bob/take2.mp4");
        assert_eq!(binding.proxy_path.as_deref(), Some("/Users/bob/take2_proxy.mp4"));
        assert_eq!(binding.has_audio, Some(true));
        let cached_src = &app.creator.takes_cache["L1"].sources["src_b"];
        assert!(!cached_src.extra.contains_key("file_path"));
    }

    #[test]
    fn sparse_tracks_clip_ids_for_keys_and_selected_edj_keys_work_without_handles() {
        let mut app = test_app();
        let sparse_edj = json!({
            "edj_version": 2,
            "timeline": { "fps": 30.0, "width": 1920, "height": 1080, "name": "Sparse" },
            "sources": {
                "s1": { "path": "a.mp4", "fps": 30.0, "dur": 120, "w": 1920, "h": 1080 },
                "s2": { "path": "b.mp4", "fps": 30.0, "dur": 120, "w": 1920, "h": 1080 }
            },
            "tracks": {
                "V1": { "items": [{ "src": "s1", "in": 0, "len": 60, "rec": 0 }] },
                "V3": { "items": [{ "src": "s2", "in": 0, "len": 45, "rec": 15 }] },
                "A1": { "items": [{ "src": "s1", "in": 0, "len": 60, "rec": 0 }] },
                "A4": { "items": [{ "src": "s2", "in": 0, "len": 45, "rec": 15 }] }
            }
        });
        let opened = call(&mut app, "ct.session.open", json!({ "editId": "e_sp", "draftName": "v1", "edj": sparse_edj }));
        assert_eq!(opened["ok"], true, "{opened}");

        let seq_id = app.session.state.active_sequence.expect("active seq");
        // Base EDJ has no `_k` handles yet; clip_ids_for_keys must assign/resolve them and map V3/A4 via sidecar
        let mut keyed = app.creator.base_edj.clone().expect("base_edj");
        keyed.ensure_keys();
        let v3_key = keyed.tracks["V3"].items[0].handle.clone().expect("v3 key");
        let a4_key = keyed.tracks["A4"].items[0].handle.clone().expect("a4 key");

        let unkeyed = app.creator.base_edj.as_ref().expect("base_edj");
        let resolved_ids = crate::creator::clip_ids_for_keys(&app.session.project, seq_id, unkeyed, &[v3_key.clone(), a4_key.clone()]);
        assert_eq!(resolved_ids.len(), 2, "must resolve both V3 and A4 clips even when unkeyed");

        app.session.state.selection = resolved_ids;
        let roundtrip_keys = crate::creator::selected_edj_keys(&app.session, unkeyed);
        assert_eq!(roundtrip_keys, vec![v3_key, a4_key]);
    }

    #[test]
    fn try_drop_preserves_clean_draft_and_read_only_guards_try_and_relink() {
        let mut app = test_app();
        open_sample(&mut app);
        assert!(!app.session.is_dirty());

        let set_res = call(
            &mut app,
            "ct.takes.set",
            json!({
                "line": "L1",
                "text": "Hello world",
                "takes": [
                    { "first": 0, "last": 2, "score": 0.95, "src": "src_a", "s": 0.0, "e": 2.0, "cut": [[0.0, 60.0]] },
                    { "first": 3, "last": 5, "score": 0.90, "src": "src_b", "s": 0.0, "e": 3.0, "cut": [[10.0, 100.0]] }
                ],
                "sources": { "src_b": { "path": "take2.mp4", "fps": 30.0, "dur": 300, "w": 1920, "h": 1080 } }
            }),
        );
        assert_eq!(set_res["ok"], true);

        let epoch_before = app.session.document_epoch;
        let try_res = call(&mut app, "ct.takes.try", json!({ "lineId": "L1", "take": 2 }));
        assert_eq!(try_res["ok"], true);
        let drop_res = call(&mut app, "ct.takes.drop", json!({}));
        assert_eq!(drop_res["ok"], true);
        assert!(!app.session.is_dirty(), "Try -> Drop must NOT flip a clean draft dirty");
        assert_ne!(app.session.document_epoch, epoch_before, "Drop must bump document_epoch for renderer caches");

        // Read-only guards on ct.takes.try, ct.relink, and ct.sources.prune_unused
        app.creator.read_only = true;
        assert_eq!(call(&mut app, "ct.takes.try", json!({ "lineId": "L1", "take": 2 }))["ok"], false);
        assert_eq!(call(&mut app, "ct.relink", json!({ "localKey": "local_1", "versionId": "v2", "source": { "name": "broll.mp4" } }))["ok"], false);
        assert_eq!(call(&mut app, "ct.sources.prune_unused", json!({}))["ok"], false);
    }

    #[test]
    fn sources_prune_unused_and_nle_in_out_marks_roundtrip() {
        let mut app = test_app();
        // Open EDJ with one used local source (`local_1`) and one unused local source (`local_orphan`)
        let mut edj = sample_edj();
        edj["sources"]["local_orphan"] = json!({
            "path": "orphan.mp4",
            "local": true,
            "localPath": "/tmp/orphan.mp4"
        });
        let opened = call(&mut app, "ct.session.open", json!({ "editId": "e_p", "draftName": "v1", "edj": edj }));
        assert_eq!(opened["ok"], true, "{opened}");

        let pruned = call(&mut app, "ct.sources.prune_unused", json!({}));
        assert_eq!(pruned["ok"], true, "{pruned}");
        assert_eq!(pruned["result"]["removed"], json!(["local_orphan"]));
        assert_eq!(pruned["result"]["localCount"], 1);

        // NLE In/Out marks round-trip through sequence.mark_in / sequence.mark_out
        let mark_run = call(
            &mut app,
            "ct.nle.run",
            json!({
                "commands": [
                    { "id": "seek", "params": { "seconds": 0.5 } },
                    { "id": "markIn" },
                    { "id": "seek", "params": { "seconds": 2.0 } },
                    { "id": "markOut" }
                ]
            }),
        );
        assert_eq!(mark_run["ok"], true, "{mark_run}");
        assert_eq!(mark_run["result"]["in"], 0.5);
        assert_eq!(mark_run["result"]["out"], 2.0);

        let st = call(&mut app, "ct.nle.state", json!({}));
        assert_eq!(st["ok"], true, "{st}");
        assert_eq!(st["result"]["in"], 0.5);
        assert_eq!(st["result"]["out"], 2.0);

        // Clearing marks persists back to None
        let clear = call(&mut app, "ct.nle.run", json!({ "commands": [{ "id": "clearMarks" }] }));
        assert_eq!(clear["ok"], true, "{clear}");
        let st2 = call(&mut app, "ct.nle.state", json!({}));
        assert!(st2["result"]["in"].is_null());
        assert!(st2["result"]["out"].is_null());
    }

    #[test]
    fn nle_state_options_and_look_render_jpegs_without_moving_playhead() {
        let mut app = test_app();
        open_sample(&mut app);

        // Move playhead to 1.0s (frame 30)
        let seek = call(&mut app, "ct.nle.run", json!({ "commands": [{ "id": "seek", "params": { "seconds": 1.0 } }] }));
        assert_eq!(seek["ok"], true, "{seek}");

        // Windowed ct.nle.state with include: ["markers", "sources", "words", "details"]
        let st = call(&mut app, "ct.nle.state", json!({ "from_s": 2.0, "to_s": 3.0, "include": ["markers", "sources", "words", "details"] }));
        assert_eq!(st["ok"], true, "{st}");
        let v1_clips = st["result"]["tracks"]["V1"]["clips"].as_array().expect("V1 clips");
        assert_eq!(v1_clips.len(), 1);
        assert_eq!(v1_clips[0]["ref"], "V1:2");
        assert!(st["result"]["sources"]["ver_a"].is_object());
        assert!(st["result"]["speech_clips"].as_array().is_some());

        // ct.nle.look works even in read-only mode, returns valid JPEG base64, and leaves playhead at 1.0s
        app.creator.read_only = true;
        let look = call(&mut app, "ct.nle.look", json!({ "times": [0.5, 2.2], "max_width": 320 }));
        assert_eq!(look["ok"], true, "{look}");
        assert_eq!(look["result"]["playhead"], 1.0);
        let images = look["result"]["images"].as_array().expect("images");
        assert_eq!(images.len(), 2);
        let b64 = images[0]["jpeg"].as_str().expect("jpeg base64");
        assert!(b64.starts_with("/9j/"), "JPEG base64 must start with /9j/ (FF D8 FF), got prefix: {}", &b64[..b64.len().min(12)]);
        assert_eq!(look["result"]["frames"][0]["clips"], json!(["V1:1"]));
        assert_eq!(look["result"]["frames"][1]["clips"], json!(["V1:2"]));

        // Playhead unchanged after look
        let st_after = call(&mut app, "ct.nle.state", json!({}));
        assert_eq!(st_after["result"]["playhead"], 1.0);

        // Reject > 6 timestamps
        let too_many = call(&mut app, "ct.nle.look", json!({ "times": [0.0, 0.2, 0.4, 0.6, 0.8, 1.0, 1.2] }));
        assert_eq!(too_many["ok"], false);
    }

    #[test]
    fn nle_run_source_bindings_audio_context_and_library_insert_options() {
        let mut app = test_app();
        open_sample(&mut app);

        // Run placeClip using a brand-new external version via sourceBindings + normalize via audioContext
        let run = call(
            &mut app,
            "ct.nle.run",
            json!({
                "sourceBindings": {
                    "ver_broll": {
                        "source": {
                            "path": "broll.mp4",
                            "name": "broll.mp4",
                            "versionId": "ver_broll",
                            "fps": 30.0,
                            "dur": 120,
                            "w": 1920,
                            "h": 1080,
                            "file_path": "/Users/test/broll.mp4"
                        },
                        "file_path": "/Users/test/broll.mp4",
                        "proxy_path": "/Users/test/broll_proxy.mp4",
                        "has_audio": false
                    }
                },
                "audioContext": {
                    "speechSpans": [[0.0, 2.0]],
                    "sourceLufs": { "src_a": -21.0 }
                },
                "commands": [
                    { "id": "placeClip", "params": { "src": "ver_broll", "track": "V2", "at": 0.5, "len": 1.5, "withAudio": false } },
                    { "id": "normalize", "ref": "A1:1", "params": { "target": -16.0 } }
                ]
            }),
        );
        assert_eq!(run["ok"], true, "{run}");
        assert_eq!(app.creator.media_map["ver_broll"].file_path, "/Users/test/broll.mp4");
        assert_eq!(app.creator.media_map["ver_broll"].proxy_path.as_deref(), Some("/Users/test/broll_proxy.mp4"));

        // Exported EDJ must have V2 clip, A1 norm_db = +5.0, and NO local disk paths on ver_broll source
        let exported = call(&mut app, "ct.session.export_edj", json!({}));
        assert_eq!(exported["ok"], true, "{exported}");
        let edj = &exported["result"]["edj"];
        assert_eq!(edj["tracks"]["V2"]["items"][0]["src"], "ver_broll");
        assert!(edj["sources"]["ver_broll"].get("file_path").is_none());
        assert_eq!(edj["tracks"]["A1"]["items"][0]["norm_db"], 5.0);

        // Extended ct.library.insert placing onto V3 at explicit rec/len without audio
        let ins = call(
            &mut app,
            "ct.library.insert",
            json!({
                "versionId": "ver_lib_2",
                "track": "V3",
                "rec": 30,
                "in": 10,
                "len": 45,
                "includeAudio": false,
                "source": { "path": "overlay.mp4", "fps": 30.0, "dur": 150, "w": 1920, "h": 1080 },
                "file_path": "/Users/test/overlay.mp4"
            }),
        );
        assert_eq!(ins["ok"], true, "{ins}");
        let exported2 = call(&mut app, "ct.session.export_edj", json!({}));
        assert_eq!(exported2["result"]["edj"]["tracks"]["V3"]["items"][0]["src"], "ver_lib_2");
        assert_eq!(exported2["result"]["edj"]["tracks"]["V3"]["items"][0]["rec"], 30);
        assert_eq!(exported2["result"]["edj"]["tracks"]["V3"]["items"][0]["len"], 45);
    }

    #[test]
    fn audit_regressions_state_window_look_clamp_speech_spans_s_and_library_insert_cleanup() {
        let mut app = test_app();
        open_sample(&mut app);

        // 1. ct.nle.state rejects from_s > to_s
        let bad_win = call(&mut app, "ct.nle.state", json!({ "from_s": 3.0, "to_s": 1.0 }));
        assert_eq!(bad_win["ok"], false);

        // 2. ct.nle.look clamps timestamps past end-of-timeline, reports clamped t matching frame, and parses float max_width
        let look = call(&mut app, "ct.nle.look", json!({ "times": [99.0], "max_width": 480.0 }));
        assert_eq!(look["ok"], true, "{look}");
        let images = look["result"]["images"].as_array().expect("images");
        assert_eq!(images.len(), 1);
        let frame = images[0]["frame"].as_i64().unwrap_or(-1);
        assert!(frame < 90, "expected clamped frame < length 90, got {frame}");
        assert_eq!(images[0]["t"].as_f64().unwrap(), super::round3(frame as f64 / 30.0));

        // 3. parse_audio_context uses speechSpansS when speechSpans is empty []
        let run_duck = call(
            &mut app,
            "ct.nle.run",
            json!({
                "audioContext": {
                    "speechSpans": [],
                    "speechSpansS": [[0.0, 2.0]]
                },
                "commands": [
                    { "id": "placeClip", "params": { "src": "ver_a", "track": "A2", "at": 0.0, "len": 2.0 } },
                    { "id": "lowerUnderVoice", "params": { "track": 2, "amount": 8.0 } }
                ]
            }),
        );
        assert_eq!(run_duck["ok"], true, "{run_duck}");

        // 4. Failed ct.library.insert does not leak binding into app.creator.media_map
        let bad_ins = call(
            &mut app,
            "ct.library.insert",
            json!({
                "versionId": "ver_leaked_check",
                "track": "V99",
                "source": { "path": "bad.mp4", "fps": 30.0, "dur": 30, "w": 1920, "h": 1080 },
                "file_path": "/Users/test/bad.mp4"
            }),
        );
        assert_eq!(bad_ins["ok"], false);
        assert!(!app.creator.media_map.contains_key("ver_leaked_check"));

        // 5. encode_rgba_jpeg rejects 0x0 frames cleanly
        assert!(super::encode_rgba_jpeg(0, 10, &[]).is_err());
        assert!(super::encode_rgba_jpeg(10, 0, &[]).is_err());

        // 6. LookWorkerGuard enforces concurrency cap (race-safe under parallel tests)
        #[cfg(not(target_arch = "wasm32"))]
        {
            let mut guards = Vec::new();
            while let Some(g) = super::LookWorkerGuard::try_acquire() {
                guards.push(g);
                if guards.len() > super::MAX_CONCURRENT_LOOK_WORKERS {
                    panic!("LookWorkerGuard exceeded MAX_CONCURRENT_LOOK_WORKERS");
                }
            }
            assert!(super::LookWorkerGuard::try_acquire().is_none(), "must refuse once at concurrency cap");
            drop(guards);
            assert!(super::LookWorkerGuard::try_acquire().is_some(), "slot freed on drop");
        }
    }

    #[test]
    fn loudness_measure_handles_mono_surround_silent_and_decode_errors() {
        use std::sync::Arc;
        use filmcraft_frame::{AudioBuffer, VideoFrame};
        use filmcraft_media::{AudioStreamInfo, FrameRequest, MediaError, MediaInfo, MediaKind, MediaSource};
        use filmcraft_time::Tick;

        struct FakeAudio {
            info: MediaInfo,
            channels: usize,
            active_ch: Option<usize>,
            amp: f32,
            fail: bool,
        }
        impl MediaSource for FakeAudio {
            fn info(&self) -> &MediaInfo { &self.info }
            fn video_frame(&self, _req: FrameRequest) -> filmcraft_media::Result<Arc<VideoFrame>> {
                Err(MediaError::NoStream("video"))
            }
            fn audio(&self, start: i64, frames: usize, sample_rate: u32) -> filmcraft_media::Result<AudioBuffer> {
                if self.fail {
                    return Err(MediaError::Decode("decode error".to_string()));
                }
                let mut chans = Vec::with_capacity(self.channels);
                for ch in 0..self.channels {
                    let mut buf = vec![0.0_f32; frames];
                    if self.active_ch.is_none_or(|a| a == ch) && self.amp > 0.0 {
                        for (i, s) in buf.iter_mut().enumerate() {
                            let t = (start as f64 + i as f64) / f64::from(sample_rate);
                            *s = (std::f64::consts::TAU * 1000.0 * t).sin() as f32 * self.amp;
                        }
                    }
                    chans.push(buf);
                }
                Ok(AudioBuffer { sample_rate, channels: chans })
            }
        }

        let mk_info = |channels: u32| MediaInfo {
            name: "fake.wav".to_string(),
            kind: MediaKind::AudioOnly,
            duration: Tick::from_seconds_f64(1.0),
            video: None,
            audio_streams: vec![AudioStreamInfo {
                sample_rate: 48_000,
                channels,
                codec: "pcm_f32le".to_string(),
                bits_per_sample: Some(32),
            }],
            container: "wav".to_string(),
            start_timecode: None,
            file_size: None,
        };

        // Mono 1kHz sine should match stereo dual-mono loudness (within 0.1 LU)
        let mono = FakeAudio { info: mk_info(1), channels: 1, active_ch: None, amp: 0.1, fail: false };
        let stereo = FakeAudio { info: mk_info(2), channels: 2, active_ch: None, amp: 0.1, fail: false };
        let l_mono = super::measure_source_loudness_blocks(&mono).expect("mono ok").integrated_lufs.expect("mono lufs");
        let l_stereo = super::measure_source_loudness_blocks(&stereo).expect("stereo ok").integrated_lufs.expect("stereo lufs");
        assert!((l_mono - l_stereo).abs() < 0.1, "mono ({l_mono}) should match stereo ({l_stereo})");

        // 5.1 surround with dialogue only on Center (channel index 2) must be measured (not dropped as silence)
        let surround_c = FakeAudio { info: mk_info(6), channels: 6, active_ch: Some(2), amp: 0.2, fail: false };
        let l_center = super::measure_source_loudness_blocks(&surround_c).expect("5.1 ok").integrated_lufs;
        assert!(l_center.is_some(), "5.1 center channel must not be discarded");

        // Silent source returns Some with integrated_lufs: None (cacheable)
        let silent = FakeAudio { info: mk_info(2), channels: 2, active_ch: None, amp: 0.0, fail: false };
        let res_silent = super::measure_source_loudness_blocks(&silent).expect("silent returns Some");
        assert!(res_silent.integrated_lufs.is_none());

        // Decode error returns None (never cached)
        let broken = FakeAudio { info: mk_info(2), channels: 2, active_ch: None, amp: 0.1, fail: true };
        assert!(super::measure_source_loudness_blocks(&broken).is_none());
    }
}
