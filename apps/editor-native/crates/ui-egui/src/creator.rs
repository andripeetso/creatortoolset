//! Creator Toolset session state and bridge helpers inside the native editor frontend.
//!
//! Keeps Creator Toolset domain state (open edit/draft metadata, Shot/Take Picker cache and
//! non-destructive Try snapshot, Media Library browse state, media path bindings, and the outbound
//! event queue polled by `NativeEditorBridge.swift`) completely isolated from FilmCraft's core
//! document model.

use std::borrow::Cow;
use std::collections::{BTreeMap, VecDeque};
use std::sync::Arc;

use filmcraft_creator_toolset::{
    CreatorSessionMeta, EdjSource, EdjTimeline, LibraryClipMeta, LineTakes, MediaBinding, TakeLineMeta, TakeTryState, VersionInfo, VersionPlan,
    edj_to_project_with_seq, frame_to_tick, local_sources_summary, project_to_edj, sequence_id, sidecar_track_ids, tick_to_frame,
};
use filmcraft_engine::{EditorState, EngineError, Session};
use filmcraft_project::{ClipId, ItemId, Project, Sequence, Track, TrackId};
use serde_json::{Value, json};

/// UI-originated bridge intents queued for `NativeEditorBridge.swift` (`ct.events.poll`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CreatorUiEvent {
    Save,
    SwitchVersion { draft_name: String },
    FetchTakes { line_id: String },
    LibrarySearch { query: String, cursor: Option<String> },
    LibraryDrop { version_id: String },
    PointChat { prompt: String },
    SendBack { summary: String },
    Approve,
    OpenReview { asset_id: Option<String>, version: Option<i64> },
    IngestLocal { reason: String },
    OpenCaptions,
    DesignOnFrame { frame: i64 },
}

/// Outbound UI event queued for `NativeEditorBridge.swift` (`ct.events.poll`).
#[derive(Clone, Debug)]
pub struct QueuedCreatorEvent {
    pub event_type: String,
    pub payload: Value,
}

impl QueuedCreatorEvent {
    pub fn from_ui(event: CreatorUiEvent) -> Self {
        match event {
            CreatorUiEvent::Save => Self { event_type: "save".into(), payload: json!({}) },
            CreatorUiEvent::SwitchVersion { draft_name } => Self { event_type: "switch_version".into(), payload: json!({ "draftName": draft_name }) },
            CreatorUiEvent::FetchTakes { line_id } => Self { event_type: "fetch_takes".into(), payload: json!({ "lineId": line_id }) },
            CreatorUiEvent::LibrarySearch { query, cursor } => {
                let mut payload = json!({ "query": query });
                if let Some(cursor) = cursor {
                    payload["cursor"] = json!(cursor);
                }
                Self { event_type: "library_search".into(), payload }
            }
            CreatorUiEvent::LibraryDrop { version_id } => Self { event_type: "library_drop".into(), payload: json!({ "versionId": version_id }) },
            CreatorUiEvent::PointChat { prompt } => Self { event_type: "point_chat".into(), payload: json!({ "prompt": prompt }) },
            CreatorUiEvent::SendBack { summary } => Self { event_type: "send_back".into(), payload: json!({ "summary": summary }) },
            CreatorUiEvent::Approve => Self { event_type: "approve".into(), payload: json!({}) },
            CreatorUiEvent::OpenReview { asset_id, version } => {
                Self { event_type: "open_review".into(), payload: json!({ "assetId": asset_id, "version": version }) }
            }
            CreatorUiEvent::IngestLocal { reason } => Self { event_type: "ingest_local".into(), payload: json!({ "reason": reason }) },
            CreatorUiEvent::OpenCaptions => Self { event_type: "open_captions".into(), payload: json!({}) },
            CreatorUiEvent::DesignOnFrame { frame } => Self { event_type: "design_on_frame".into(), payload: json!({ "frame": frame }) },
        }
    }

    pub fn to_json(&self) -> Value {
        let mut obj = match &self.payload {
            Value::Object(map) => map.clone(),
            _ => serde_json::Map::new(),
        };
        obj.insert("type".into(), Value::String(self.event_type.clone()));
        Value::Object(obj)
    }
}

/// Filed Review metadata for the currently open draft.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct FiledReview {
    pub asset_id: String,
    pub version: i64,
}

/// Snapshot kept while a Take Picker "Try" preview is active so `Esc` / Drop restores the exact
/// untouched FilmCraft project and undo history without polluting Undo/Redo.
#[derive(Clone)]
pub struct PreTrySnapshot {
    pub project: Arc<Project>,
    pub state: EditorState,
    pub revision: u64,
}

/// All Creator Toolset state owned by `FilmcraftApp`.
#[derive(Default)]
pub struct CreatorState {
    /// True when launched with `--creator-toolset` or after `ct.session.open`.
    pub enabled: bool,
    /// True when the editor is drawn inside the Mac app's window, under its bars (apps/embed).
    pub embedded: bool,
    pub(crate) dock_theme: Option<Arc<craft_theme::ThemeDef>>,
    /// True when the open draft is read-only.
    pub read_only: bool,
    /// Active draft display title (e.g. "Version A").
    pub title: String,
    /// Filed Review target when the saved cut matches Review.
    pub filed: Option<FiledReview>,
    /// Metadata for the currently open Creator Toolset edit/draft.
    pub session: Option<CreatorSessionMeta>,
    /// Last loaded/saved canonical EDJ baseline (used for lossless round-tripping and unsaved diff).
    pub base_edj: Option<EdjTimeline>,
    /// Resolved local media/proxy file paths keyed by EDJ source key (or versionId).
    pub media_map: BTreeMap<String, MediaBinding>,
    /// Optional version plans used by Shot Picker to show which other versions (`A`, `B`, …) use each take.
    pub plans: Vec<VersionPlan>,
    /// Script line index for Shot Picker (`id`, `text`, `takes`).
    pub takes_index: Vec<TakeLineMeta>,
    /// Cached `LineTakes` responses keyed by `line_id`.
    pub takes_cache: BTreeMap<String, LineTakes>,
    /// Lines whose `fetch_takes` request is currently in flight.
    pub takes_loading: Vec<String>,
    /// Last `fetch_takes` error per `line_id` so the Take Picker can show an error + Retry.
    pub takes_errors: BTreeMap<String, String>,
    /// Active non-destructive Take Picker preview ("Try" mode).
    pub try_state: Option<TakeTryState>,
    /// Pre-Try FilmCraft project snapshot for zero-trace Drop.
    pub pre_try: Option<PreTrySnapshot>,
    /// Last Take Picker status or refusal message (e.g. locked track / J-L cut guard).
    pub take_notice: Option<String>,
    /// Media Library search query and items shown in the `Media Library` panel.
    pub library_query: String,
    pub library_items: Vec<LibraryClipMeta>,
    pub library_loading: bool,
    /// True once the current session has triggered (or seeded) its initial Media Library listing.
    pub library_initialized: bool,
    /// Timestamp when the user last edited `library_query` and a debounced search is pending.
    pub library_search_pending_since: Option<f64>,
    /// Last query dispatched to the host bridge in this session (suppresses duplicate debounced searches).
    pub library_last_dispatched: String,
    /// Last Media Library search error returned by the host bridge.
    pub library_error: Option<String>,
    /// Cursor of the Media Library's next page (none: every page is loaded).
    pub library_next: Option<String>,
    /// Media Library panel shows thumbnails in a grid instead of rows.
    pub library_grid: bool,
    /// Background JPEG decoder for Media Library thumbnails (Drop-safe, bounded, off the UI thread).
    pub library_thumbs: LibraryThumbDecoder,
    /// Revision-keyed cache `(document_epoch, revision) -> (keyed EdjTimeline, local_count)` so
    /// 60fps UI panels never re-export the whole project every frame.
    pub cached_edj: Option<((u64, u64), Arc<EdjTimeline>, usize)>,
    /// Bounded per-source BS.1770-4 loudness cache (`(src_key, path) -> CachedLoudness`), cleared on open/close/relink.
    pub loudness_cache: std::collections::HashMap<String, CachedLoudness>,
    /// Pending outbound events drained by `NativeEditorBridge.swift` via `ct.events.poll`.
    pub events: VecDeque<QueuedCreatorEvent>,
    /// Last `(dirty, local_count)` reported to Swift via dirty tracking.
    pub last_reported_dirty: Option<(bool, usize)>,
}

/// Cached BS.1770-4 400 ms block energies (10 blocks/s) and gated integrated loudness for one media source.
#[derive(Clone, Debug)]
pub struct CachedLoudness {
    pub blocks: Vec<f64>,
    pub integrated_lufs: Option<f64>,
}

/// Bounded, Drop-safe background image decoder for Media Library thumbnails.
///
/// Spawns a single worker thread lazily on the first [`Self::request`] so headless tests spawn none,
/// drops oldest queued paths when scrolling fast, and stops the worker cleanly on `Drop`.
pub struct LibraryThumbDecoder {
    shared: Arc<ThumbDecodeShared>,
    started: std::sync::atomic::AtomicBool,
}

struct ThumbDecodeShared {
    state: std::sync::Mutex<ThumbDecodeState>,
    cv: std::sync::Condvar,
    repaint: std::sync::Mutex<Option<egui::Context>>,
}

#[derive(Default)]
struct ThumbDecodeState {
    queue: VecDeque<String>,
    in_flight: std::collections::HashSet<String>,
    ready: VecDeque<(String, egui::ColorImage)>,
    failed_until: std::collections::HashMap<String, web_time::Instant>,
    stop: bool,
}

impl Default for LibraryThumbDecoder {
    fn default() -> Self {
        Self {
            shared: Arc::new(ThumbDecodeShared {
                state: std::sync::Mutex::new(ThumbDecodeState::default()),
                cv: std::sync::Condvar::new(),
                repaint: std::sync::Mutex::new(None),
            }),
            started: std::sync::atomic::AtomicBool::new(false),
        }
    }
}

impl LibraryThumbDecoder {
    const MAX_QUEUE: usize = 64;
    const MAX_READY: usize = 32;
    const RETRY_AFTER: std::time::Duration = std::time::Duration::from_secs(2);

    /// Queue `path` for off-UI-thread thumbnail decoding if not already queued, decoding, or cooling down.
    pub fn request(&self, ctx: &egui::Context, path: &str) {
        *self.shared.repaint.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = Some(ctx.clone());
        let mut st = self.shared.state.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if st.in_flight.contains(path) {
            return;
        }
        if let Some(&until) = st.failed_until.get(path)
            && web_time::Instant::now() < until
        {
            return;
        }
        st.failed_until.remove(path);
        while st.queue.len() >= Self::MAX_QUEUE {
            if let Some(evicted) = st.queue.pop_front() {
                st.in_flight.remove(&evicted);
            }
        }
        st.in_flight.insert(path.to_string());
        st.queue.push_back(path.to_string());
        drop(st);

        #[cfg(not(target_arch = "wasm32"))]
        if !self.started.swap(true, std::sync::atomic::Ordering::AcqRel) {
            let sh = Arc::clone(&self.shared);
            if std::thread::Builder::new().name("filmcraft-lib-thumbs".into()).spawn(move || thumb_decode_loop(sh)).is_err() {
                self.started.store(false, std::sync::atomic::Ordering::Release);
            }
        }
        self.shared.cv.notify_one();
    }

    /// Drain decoded thumbnails ready to upload to GPU textures on the UI thread.
    pub fn drain_ready(&self) -> Vec<(String, egui::ColorImage)> {
        let mut st = self.shared.state.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        st.ready.drain(..).collect()
    }

    /// Drop queued/decoded thumbnails and retry backoff (e.g. on session open/close).
    pub fn clear(&self) {
        let mut st = self.shared.state.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        st.queue.clear();
        st.in_flight.clear();
        st.ready.clear();
        st.failed_until.clear();
    }
}

impl Drop for LibraryThumbDecoder {
    fn drop(&mut self) {
        self.shared.state.lock().unwrap_or_else(std::sync::PoisonError::into_inner).stop = true;
        self.shared.cv.notify_all();
    }
}

#[cfg(not(target_arch = "wasm32"))]
fn thumb_decode_loop(sh: Arc<ThumbDecodeShared>) {
    loop {
        let path = {
            let mut st = sh.state.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            while st.queue.is_empty() && !st.stop {
                st = sh.cv.wait(st).unwrap_or_else(std::sync::PoisonError::into_inner);
            }
            if st.stop {
                return;
            }
            st.queue.pop_front()
        };
        let Some(path) = path else { continue };
        let decoded = image::open(&path).ok().map(|img| {
            let img = if img.width() > 320 || img.height() > 320 { img.thumbnail(320, 320) } else { img }.to_rgba8();
            let size = [img.width() as usize, img.height() as usize];
            egui::ColorImage::from_rgba_unmultiplied(size, img.as_raw())
        });
        let notify = {
            let mut st = sh.state.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            st.in_flight.remove(&path);
            if st.stop {
                return;
            }
            match decoded {
                Some(img) => {
                    while st.ready.len() >= LibraryThumbDecoder::MAX_READY {
                        st.ready.pop_front();
                    }
                    st.ready.push_back((path, img));
                    true
                }
                None => {
                    st.failed_until.insert(path, web_time::Instant::now() + LibraryThumbDecoder::RETRY_AFTER);
                    false
                }
            }
        };
        if notify && let Some(ctx) = sh.repaint.lock().unwrap_or_else(std::sync::PoisonError::into_inner).as_ref() {
            ctx.request_repaint();
        }
    }
}

/// Optional playhead, selection, and sequence In/Out marks applied when committing an EDJ step.
#[derive(Clone, Copy, Default)]
pub struct CommitOptions<'a> {
    pub playhead_frame: Option<i64>,
    pub selected_keys: Option<&'a [String]>,
    pub marks: Option<(Option<i64>, Option<i64>)>,
}

impl CreatorState {
    /// Push a typed `CreatorUiEvent` onto the outbound bridge queue.
    pub fn push_event(&mut self, event: CreatorUiEvent) {
        self.events.push_back(QueuedCreatorEvent::from_ui(event));
    }

    /// Push a raw typed event onto the outbound bridge queue.
    pub fn push_raw_event(&mut self, event_type: impl Into<String>, payload: Value) {
        self.events.push_back(QueuedCreatorEvent { event_type: event_type.into(), payload });
    }

    /// Drain all queued events as JSON values for `ct.events.poll`.
    pub fn drain_events(&mut self) -> Vec<Value> {
        self.events.drain(..).map(|e| e.to_json()).collect()
    }

    /// Ordered script line IDs from `takes_index`.
    pub fn line_ids(&self) -> Vec<String> {
        self.takes_index.iter().map(|l| l.id.clone()).collect()
    }

    /// Whether a Take Picker "Try" preview is currently active.
    pub fn is_trying(&self) -> bool {
        self.try_state.is_some()
    }

    /// Version list for the active session, if any.
    pub fn versions(&self) -> &[VersionInfo] {
        self.session.as_ref().map(|s| s.versions.as_slice()).unwrap_or(&[])
    }
}

/// Convert a Creator Toolset `EdjTimeline` into a FilmCraft `Project` and load it cleanly into
/// `session` as a fresh opened document (resetting undo history and `saved_revision`).
pub fn load_edj_into_session(
    session: &mut Session,
    creator: &mut CreatorState,
    edj: EdjTimeline,
    media_map: BTreeMap<String, MediaBinding>,
    title: &str,
) -> Result<ItemId, String> {
    let (project, seq_id) = edj_to_project_with_seq(&edj, &media_map, title).map_err(|e| e.to_string())?;
    creator.base_edj = Some(edj);
    creator.media_map = media_map;
    creator.try_state = None;
    creator.pre_try = None;
    creator.take_notice = None;
    creator.takes_errors.clear();
    creator.library_error = None;
    creator.cached_edj = None;

    session.project = Arc::new(project);
    session.project_instance = Arc::new(());
    session.document_epoch = session.document_epoch.wrapping_add(1);
    session.history.undo.clear();
    session.history.redo.clear();
    session.history.merge_key = None;
    session.path = None;
    session.state = EditorState::default();
    session.state.active_sequence = Some(seq_id);
    session.state.open_sequences = vec![seq_id];
    session.state.snapping = true;
    session.state.linked_selection = true;
    session.state.playheads.insert(seq_id, filmcraft_time::Tick(0));
    session.revision = session.revision.wrapping_add(1);
    session.saved_revision = session.revision;
    Ok(seq_id)
}

/// Export the active FilmCraft sequence back to a lossless Creator Toolset `EdjTimeline`.
pub fn export_edj_from_session(session: &Session, creator: &CreatorState) -> Result<EdjTimeline, String> {
    let seq_id = session.state.active_sequence.or_else(|| sequence_id(&session.project)).ok_or_else(|| "no active sequence".to_string())?;
    project_to_edj(&session.project, seq_id, creator.base_edj.as_ref()).map_err(|e| e.to_string())
}

/// Return a cached keyed `EdjTimeline` and its `local: true` source count for the current
/// `(document_epoch, revision)` pair, exporting at most once per document edit.
pub fn cached_edj_and_local_count(session: &Session, creator: &mut CreatorState) -> Option<(Arc<EdjTimeline>, usize)> {
    let key = (session.document_epoch, session.revision);
    if let Some((cached_key, edj, count)) = &creator.cached_edj
        && *cached_key == key
    {
        return Some((Arc::clone(edj), *count));
    }
    let mut edj = export_edj_from_session(session, creator).ok()?;
    edj.ensure_keys();
    let local_count = local_sources_summary(&edj).all.len();
    let arc = Arc::new(edj);
    creator.cached_edj = Some((key, Arc::clone(&arc), local_count));
    Some((arc, local_count))
}

/// Cached count of unsynced `local: true` sources in the current timeline.
pub fn cached_local_source_count(session: &Session, creator: &mut CreatorState) -> usize {
    cached_edj_and_local_count(session, creator).map(|(_, count)| count).unwrap_or(0)
}

/// Replace the active FilmCraft project with the converted `next_edj` as ONE undo step (`label`),
/// preserving or updating playhead, selection, and sequence In/Out marks.
pub fn commit_edj_undo_step(
    session: &mut Session,
    creator: &mut CreatorState,
    next_edj: &EdjTimeline,
    label: &str,
    opts: CommitOptions<'_>,
) -> Result<(), String> {
    let name = session.project.name.clone();
    let (mut next_project, next_seq_id) = edj_to_project_with_seq(next_edj, &creator.media_map, &name).map_err(|e| e.to_string())?;
    let fps = next_edj.fps();
    apply_sequence_marks(&mut next_project, next_seq_id, session, opts.marks, fps);
    let selected_ids = opts.selected_keys.map(|keys| clip_ids_for_keys(&next_project, next_seq_id, next_edj, keys));
    session
        .edit(label, |p, st| {
            *p = next_project;
            st.active_sequence = Some(next_seq_id);
            if !st.open_sequences.contains(&next_seq_id) {
                st.open_sequences = vec![next_seq_id];
            }
            if let Some(frame) = opts.playhead_frame {
                st.playheads.insert(next_seq_id, frame_to_tick(frame, fps));
            }
            if let Some(ids) = selected_ids {
                st.selection = ids;
            }
            Ok(())
        })
        .map_err(|e: EngineError| e.to_string())?;
    creator.base_edj = Some(next_edj.clone());
    creator.cached_edj = None;
    Ok(())
}

fn apply_sequence_marks(next_project: &mut Project, next_seq_id: ItemId, session: &Session, marks: Option<(Option<i64>, Option<i64>)>, fps: f64) {
    let Some(next_seq) = next_project.sequence_mut(next_seq_id) else {
        return;
    };
    if let Some((in_f, out_f)) = marks {
        next_seq.mark_in = in_f.map(|f| frame_to_tick(f, fps));
        next_seq.mark_out = out_f.map(|f| frame_to_tick(f, fps));
    } else if let Some(prev_seq) = session.state.active_sequence.and_then(|id| session.project.sequence(id)) {
        next_seq.mark_in = prev_seq.mark_in;
        next_seq.mark_out = prev_seq.mark_out;
    }
}

/// Install a non-destructive Take Picker preview into `session` without creating an undo entry.
pub fn install_try_preview(
    session: &mut Session,
    creator: &mut CreatorState,
    try_state: TakeTryState,
    playhead_frame: Option<i64>,
    selected_keys: Option<&[String]>,
) -> Result<(), String> {
    if creator.pre_try.is_none() {
        creator.pre_try = Some(PreTrySnapshot { project: session.project.clone(), state: session.state.clone(), revision: session.revision });
    }
    let name = session.project.name.clone();
    let (mut preview_project, seq_id) = edj_to_project_with_seq(&try_state.preview_edj, &creator.media_map, &name).map_err(|e| e.to_string())?;
    let fps = try_state.preview_edj.fps();
    apply_sequence_marks(&mut preview_project, seq_id, session, None, fps);
    let selected_ids = selected_keys.map(|keys| clip_ids_for_keys(&preview_project, seq_id, &try_state.preview_edj, keys));
    session.project = Arc::new(preview_project);
    session.state.active_sequence = Some(seq_id);
    if let Some(frame) = playhead_frame {
        session.state.playheads.insert(seq_id, frame_to_tick(frame, fps));
    }
    if let Some(ids) = selected_ids {
        session.state.selection = ids;
    }
    session.revision = session.revision.wrapping_add(1);
    creator.try_state = Some(try_state);
    creator.cached_edj = None;
    Ok(())
}

/// Commit the active Take Picker "Try" preview as a single undo step (`"Use take N"`).
pub fn keep_try_preview(session: &mut Session, creator: &mut CreatorState) -> Result<Option<String>, String> {
    let Some(try_state) = creator.try_state.take() else {
        return Ok(None);
    };
    let pre = creator.pre_try.take();
    if let Some(snap) = pre {
        session.project = snap.project;
        session.state = snap.state;
        session.revision = snap.revision;
    }
    let (kept_edj, label) = try_state.keep();
    let playhead = current_playhead_frame(session, kept_edj.fps());
    commit_edj_undo_step(session, creator, &kept_edj, &label, CommitOptions { playhead_frame: Some(playhead), ..CommitOptions::default() })?;
    Ok(Some(label))
}

/// Cancel the active Take Picker "Try" preview and restore the exact pre-Try project snapshot
/// without flipping a clean draft dirty.
pub fn drop_try_preview(session: &mut Session, creator: &mut CreatorState) -> bool {
    let Some(try_state) = creator.try_state.take() else {
        return false;
    };
    let _ = try_state.drop();
    if let Some(snap) = creator.pre_try.take() {
        session.project = snap.project;
        session.state = snap.state;
        session.revision = snap.revision;
        session.document_epoch = session.document_epoch.wrapping_add(1);
    }
    creator.cached_edj = None;
    true
}

/// Current playhead frame in the active sequence (rounded to nearest sequence frame).
pub fn current_playhead_frame(session: &Session, fps: f64) -> i64 {
    let tick = session.state.active_sequence.and_then(|id| session.state.playheads.get(&id).copied()).unwrap_or(filmcraft_time::Tick(0));
    tick_to_frame(tick, fps)
}

/// Current sequence In/Out marks in frames, if set on the active sequence.
pub fn current_marks_frames(session: &Session, fps: f64) -> (Option<i64>, Option<i64>) {
    let Some(seq) = session.state.active_sequence.and_then(|id| session.project.sequence(id)) else {
        return (None, None);
    };
    (seq.mark_in.map(|t| tick_to_frame(t, fps)), seq.mark_out.map(|t| tick_to_frame(t, fps)))
}

/// Map FilmCraft's currently selected `ClipId`s onto EDJ `_k` clip handles.
pub fn selected_edj_keys(session: &Session, edj: &EdjTimeline) -> Vec<String> {
    let Some(seq_id) = session.state.active_sequence else {
        return Vec::new();
    };
    let Some(seq) = session.project.sequence(seq_id) else {
        return Vec::new();
    };
    let edj_ref = ensure_keyed_edj(edj);
    let track_ids = sidecar_track_ids(&session.project, seq_id);
    let fps = edj_ref.fps();
    let mut keys = Vec::new();
    for sel in &session.state.selection {
        let found = find_key_in_tracks(&seq.video_tracks, "V", &track_ids, *sel, &edj_ref, fps)
            .or_else(|| find_key_in_tracks(&seq.audio_tracks, "A", &track_ids, *sel, &edj_ref, fps));
        if let Some(k) = found
            && !keys.contains(&k)
        {
            keys.push(k);
        }
    }
    keys
}

fn find_key_in_tracks(tracks: &[Track], prefix: &str, track_ids: &BTreeMap<TrackId, String>, sel: ClipId, edj: &EdjTimeline, fps: f64) -> Option<String> {
    for (idx, track) in tracks.iter().enumerate() {
        if let Some(item) = track.items.iter().find(|i| i.id == sel) {
            let tid = track_ids.get(&track.id).cloned().unwrap_or_else(|| format!("{prefix}{}", idx + 1));
            let rec = tick_to_frame(item.start, fps);
            let len = tick_to_frame(item.duration, fps);
            return find_matching_key(edj, &tid, rec, len);
        }
    }
    None
}

fn find_matching_key(edj: &EdjTimeline, track_id: &str, rec: i64, len: i64) -> Option<String> {
    let track = edj.tracks.get(track_id)?;
    track
        .items
        .iter()
        .find(|item| item.rec == rec && item.len == len)
        .or_else(|| track.items.iter().find(|item| (item.rec - rec).abs() <= 1 && (item.len - len).abs() <= 1))
        .and_then(|item| item.handle.clone())
}

fn ensure_keyed_edj(edj: &EdjTimeline) -> Cow<'_, EdjTimeline> {
    let needs_keys = edj.tracks.values().any(|tr| tr.items.iter().any(|it| it.handle.is_none()));
    if needs_keys {
        let mut cloned = edj.clone();
        cloned.ensure_keys();
        Cow::Owned(cloned)
    } else {
        Cow::Borrowed(edj)
    }
}

/// Resolve EDJ `_k` clip handles onto FilmCraft `ClipId`s in `project`'s `seq_id`, honoring
/// sidecar CT track IDs (including sparse tracks like `V3` / `A4`).
pub fn clip_ids_for_keys(project: &Project, seq_id: ItemId, edj: &EdjTimeline, keys: &[String]) -> Vec<ClipId> {
    let Some(seq) = project.sequence(seq_id) else {
        return Vec::new();
    };
    let edj_ref = ensure_keyed_edj(edj);
    let track_ids = sidecar_track_ids(project, seq_id);
    let id_to_track: BTreeMap<&str, TrackId> = track_ids.iter().map(|(tid, name)| (name.as_str(), *tid)).collect();
    let fps = edj_ref.fps();
    let mut out = Vec::new();
    for key in keys {
        let Some((track_id, edj_item)) = edj_ref.find_by_key(key) else {
            continue;
        };
        let Some(track) = resolve_sequence_track(seq, track_id, &id_to_track) else {
            continue;
        };
        let rec = frame_to_tick(edj_item.rec, fps);
        let len = frame_to_tick(edj_item.len, fps);
        let found = track
            .items
            .iter()
            .find(|i| i.start == rec && i.duration == len)
            .or_else(|| track.items.iter().find(|i| tick_to_frame(i.start, fps) == edj_item.rec && tick_to_frame(i.duration, fps) == edj_item.len));
        if let Some(item) = found
            && !out.contains(&item.id)
        {
            out.push(item.id);
        }
    }
    out
}

fn resolve_sequence_track<'a>(seq: &'a Sequence, track_id: &str, id_to_track: &BTreeMap<&str, TrackId>) -> Option<&'a Track> {
    let tracks = if track_id.starts_with('V') { &seq.video_tracks } else { &seq.audio_tracks };
    if let Some(tid) = id_to_track.get(track_id)
        && let Some(tr) = tracks.iter().find(|t| t.id == *tid)
    {
        return Some(tr);
    }
    let idx = track_id.get(1..).and_then(|s| s.parse::<usize>().ok()).and_then(|n| n.checked_sub(1))?;
    tracks.get(idx)
}

/// Register a full [`MediaBinding`] for a newly added or relinked source key (and its `versionId` if unbound).
pub fn bind_source_binding(creator: &mut CreatorState, key: String, binding: MediaBinding, source: Option<&EdjSource>) {
    creator.media_map.insert(key, binding.clone());
    if let Some(src) = source
        && let Some(ver) = &src.version_id
        && !creator.media_map.contains_key(ver)
    {
        creator.media_map.insert(ver.clone(), binding);
    }
}

/// Register a media path binding for a newly added or relinked source key.
pub fn bind_source_media(creator: &mut CreatorState, key: String, file_path: String, proxy_path: Option<String>, source: Option<&EdjSource>) {
    bind_source_binding(creator, key, MediaBinding { file_path, proxy_path, ..MediaBinding::default() }, source);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn thumb_decoder_decodes_png_off_thread_and_drops_cleanly() {
        let path = std::env::temp_dir().join(format!("filmcraft_thumb_test_{}.png", std::process::id()));
        let img = image::RgbaImage::from_pixel(4, 2, image::Rgba([12, 34, 56, 255]));
        img.save(&path).expect("write temp png");
        let path_str = path.to_string_lossy().into_owned();

        let decoder = LibraryThumbDecoder::default();
        let ctx = egui::Context::default();
        decoder.request(&ctx, &path_str);

        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        let mut ready = Vec::new();
        while ready.is_empty() && std::time::Instant::now() < deadline {
            ready = decoder.drain_ready();
            if ready.is_empty() {
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
        }
        let _ = std::fs::remove_file(&path);

        assert_eq!(ready.len(), 1, "expected decoded thumbnail");
        assert_eq!(ready[0].0, path_str);
        assert_eq!(ready[0].1.size, [4, 2]);
        drop(decoder);
    }

    #[test]
    fn thumb_decoder_cools_down_missing_file_and_clears() {
        let missing = std::env::temp_dir().join(format!("filmcraft_missing_thumb_{}.png", std::process::id())).to_string_lossy().into_owned();
        let decoder = LibraryThumbDecoder::default();
        let ctx = egui::Context::default();
        decoder.request(&ctx, &missing);

        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        let mut recorded_failure = false;
        while !recorded_failure && std::time::Instant::now() < deadline {
            {
                let st = decoder.shared.state.lock().unwrap();
                recorded_failure = st.failed_until.contains_key(&missing) && !st.in_flight.contains(&missing);
            }
            if !recorded_failure {
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
        }
        assert!(recorded_failure, "missing file should enter cooldown");
        assert!(decoder.drain_ready().is_empty());

        // Re-requesting during cooldown must be ignored.
        decoder.request(&ctx, &missing);
        {
            let st = decoder.shared.state.lock().unwrap();
            assert!(st.queue.is_empty());
            assert!(!st.in_flight.contains(&missing));
        }

        decoder.clear();
        assert!(decoder.shared.state.lock().unwrap().failed_until.is_empty());
    }
}
