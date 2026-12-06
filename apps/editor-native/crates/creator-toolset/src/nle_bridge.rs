//! Creator Toolset AI Chat NLE bridge (`nle_state` and `nle_run`).
//!
//! Faithful Rust port of `apps/captions/src/lib/nle/commands.ts`, `inspector-commands.ts`,
//! `model.ts`, `keyframes.ts`, `trans.ts`, and `loudness.ts` so the AI Chat tool loop operates
//! atomically against stable pre-batch `"V1:1"` clip refs inside the native editor.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::edj::{
    EdjItem, EdjKey, EdjLink, EdjMarker, EdjTimeline, EdjTrack, EdjTransition, KeyEase, KeyProp, MARKER_COLORS, TransAlign, TransType,
    is_video_track, room_at_in_slice, round3, track_number, trans_max_len,
};

/// Single or multiple clip refs (`"V1:1"` or `["V1:1", "V1:2"]`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum RefSpec {
    One(String),
    Many(Vec<String>),
}

impl RefSpec {
    pub fn as_vec(&self) -> Vec<String> {
        match self {
            RefSpec::One(s) => vec![s.clone()],
            RefSpec::Many(v) => v.clone(),
        }
    }
}

/// One command in an `nle_run` batch (`commands.ts` `NleRun`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct NleRunCommand {
    pub id: String,
    #[serde(default)]
    pub params: BTreeMap<String, Value>,
    #[serde(default, skip_serializing_if = "Option::is_none", rename = "ref")]
    pub clip_ref: Option<RefSpec>,
}

/// Optional audio analysis context supplied by the host for `normalize` and `lowerUnderVoice`.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct NleAudioContext {
    /// Measured 400 ms BS.1770-4 block energies (10 blocks/sec) keyed by `edj.sources` key.
    #[serde(default)]
    pub measured_blocks: BTreeMap<String, Vec<f64>>,
    /// Pre-computed integrated loudness (LUFS) per `edj.sources` key, used if `measured_blocks` has no entry.
    #[serde(default)]
    pub source_lufs: BTreeMap<String, f64>,
    /// Spoken timeline frame spans `[start, end)` on A1; if empty, `lowerUnderVoice` falls back to enabled A1 clip extents.
    #[serde(default)]
    pub speech_spans: Vec<(f64, f64)>,
}

/// Result of an atomic `run_commands` batch.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct NleRunOutcome {
    pub edj: EdjTimeline,
    pub playhead_frame: i64,
    pub in_frame: Option<i64>,
    pub out_frame: Option<i64>,
    pub selected_keys: Vec<String>,
    pub label: String,
    pub state: Value,
}

/// Options controlling `state_view_with_options` filtering and detail expansion.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct StateViewOptions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_s: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to_s: Option<f64>,
    #[serde(default)]
    pub include_details: bool,
    #[serde(default = "default_true")]
    pub include_markers: bool,
    #[serde(default)]
    pub include_sources: bool,
    #[serde(default)]
    pub include_speech_clips: bool,
}

fn default_true() -> bool {
    true
}

impl Default for StateViewOptions {
    fn default() -> Self {
        Self { from_s: None, to_s: None, include_details: false, include_markers: true, include_sources: false, include_speech_clips: false }
    }
}

impl StateViewOptions {
    /// Validate option invariants (e.g. `from_s <= to_s`).
    pub fn validate(&self) -> Result<(), String> {
        if let (Some(a), Some(b)) = (self.from_s, self.to_s)
            && a > b
        {
            return Err("from_s must be <= to_s".to_string());
        }
        Ok(())
    }

    /// Parse `StateViewOptions` from RPC / MCP JSON params (`from_s`, `to_s`, `include`).
    pub fn from_json_params(p: &Value) -> Self {
        let mut opts = Self::default();
        if let Some(v) = p.get("from_s").and_then(Value::as_f64).filter(|n| n.is_finite()) {
            opts.from_s = Some(v.max(0.0));
        }
        if let Some(v) = p.get("to_s").and_then(Value::as_f64).filter(|n| n.is_finite()) {
            opts.to_s = Some(v.max(0.0));
        }
        if let Some(arr) = p.get("include").and_then(Value::as_array) {
            opts.include_details = false;
            opts.include_markers = false;
            opts.include_sources = false;
            opts.include_speech_clips = false;
            for v in arr {
                match v.as_str() {
                    Some("details") => opts.include_details = true,
                    Some("markers") => opts.include_markers = true,
                    Some("sources") => opts.include_sources = true,
                    Some("words") => opts.include_speech_clips = true,
                    _ => {}
                }
            }
        }
        if p.get("include_speech_clips").and_then(Value::as_bool) == Some(true) {
            opts.include_speech_clips = true;
        }
        opts
    }
}

/// Placement mode for `placeClip` and extended `ct.library.insert`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PlaceMode {
    #[default]
    Overwrite,
    Insert,
    AutoTrack,
}

/// Specification for placing a source clip onto a timeline track.
#[derive(Clone, Debug, PartialEq)]
pub struct PlaceClipSpec {
    pub src: String,
    pub track: Option<String>,
    pub rec: i64,
    pub in_frame: f64,
    pub len: i64,
    pub mode: PlaceMode,
    pub with_audio: Option<bool>,
    pub has_audio: Option<bool>,
    pub gain_db: Option<f64>,
    pub cover_zoom: bool,
}

// -------------------------------------------------------------------------------------------------
// nle_state (`commands.ts` `stateView`)
// -------------------------------------------------------------------------------------------------

fn trans_type_name(kind: TransType) -> &'static str {
    match kind {
        TransType::Dissolve => "dissolve",
        TransType::DipBlack => "dip_black",
        TransType::DipWhite => "dip_white",
        TransType::Crossfade => "crossfade",
    }
}

fn key_ease_name(ease: KeyEase) -> &'static str {
    match ease {
        KeyEase::Ease => "ease",
        KeyEase::Linear => "linear",
        KeyEase::Hold => "hold",
    }
}

fn key_prop_public_name(prop: KeyProp) -> &'static str {
    match prop {
        KeyProp::Zoom => "zoom",
        KeyProp::Pan => "pan",
        KeyProp::Tilt => "tilt",
        KeyProp::Rot => "rot",
        KeyProp::Opacity => "opacity",
        KeyProp::GainDb => "gain_db",
    }
}

fn basename_only(raw: &str) -> &str {
    raw.rsplit(['/', '\\']).next().unwrap_or(raw)
}

fn safe_src_key(edj: &EdjTimeline, src_id: &str) -> String {
    if let Some(vid) = edj.sources.get(src_id).and_then(|s| s.version_id.as_deref()).filter(|s| !s.is_empty()) {
        return basename_only(vid).to_string();
    }
    if src_id.contains('/') || src_id.contains('\\') { basename_only(src_id).to_string() } else { src_id.to_string() }
}

fn has_audio_ext(s: &str) -> bool {
    let ext = s.rsplit('.').next().unwrap_or("");
    ext.len() < s.len()
        && matches!(
            ext.to_ascii_lowercase().as_str(),
            "mp3" | "wav" | "m4a" | "aac" | "flac" | "ogg" | "opus" | "aif" | "aiff"
        )
}

pub fn source_kind_label(src: &crate::edj::EdjSource) -> &'static str {
    if src.is_graphic() {
        return "graphic";
    }
    if src.is_still() || src.media_kind.as_deref() == Some("image") || src.kind.as_deref() == Some("image") {
        return "image";
    }
    if src.media_kind.as_deref() == Some("audio") || src.kind.as_deref() == Some("audio") {
        return "audio";
    }
    if src.w == Some(0) && src.h.unwrap_or(0) == 0 && src.kind.as_deref() != Some("design") {
        return "audio";
    }
    if src.w.is_none()
        && src.h.is_none()
        && src.kind.as_deref() != Some("design")
        && (src.path.as_deref().is_some_and(has_audio_ext) || src.name.as_deref().is_some_and(has_audio_ext))
    {
        return "audio";
    }
    "video"
}

fn source_has_audio(src: &crate::edj::EdjSource) -> bool {
    let kind = source_kind_label(src);
    if kind == "image" || kind == "graphic" {
        return false;
    }
    if let Some(b) = src.extra.get("sound").and_then(Value::as_bool) {
        return b;
    }
    if let Some(b) = src.extra.get("hasAudio").and_then(Value::as_bool) {
        return b;
    }
    true
}

fn overlaps_window(start: i64, end: i64, from_f: Option<i64>, to_f: Option<i64>) -> bool {
    if let (Some(a), Some(b)) = (from_f, to_f)
        && a == b
    {
        return start <= a && end >= a;
    }
    if let Some(a) = from_f
        && end <= a
    {
        return false;
    }
    if let Some(b) = to_f
        && start >= b
    {
        return false;
    }
    true
}

fn marker_in_window(frame: i64, from_f: Option<i64>, to_f: Option<i64>) -> bool {
    if let Some(a) = from_f
        && frame < a
    {
        return false;
    }
    if let Some(b) = to_f
        && frame > b
    {
        return false;
    }
    true
}

fn clip_headroom_frames(edj: &EdjTimeline, it: &EdjItem) -> (i64, Option<i64>) {
    let rate = edj.rate_of(it);
    let before = if rate > 0.0 { (it.in_frame / rate + 1e-6).floor().max(0.0) as i64 } else { 0 };
    let after = if it.freeze == Some(true) {
        None
    } else {
        edj.sources.get(&it.src).and_then(|s| s.bounded_dur()).map(|dur| {
            let total_avail = (((dur as f64) - it.in_frame) / rate + 1e-6).floor() as i64;
            (total_avail - it.len).max(0)
        })
    };
    (before, after)
}

/// Serialize the timeline state with default options (`state_view_with_options`).
pub fn state_view(edj: &EdjTimeline, playhead_frame: i64, in_frame: Option<i64>, out_frame: Option<i64>, selected_keys: &[String]) -> Value {
    state_view_with_options(edj, playhead_frame, in_frame, out_frame, selected_keys, &StateViewOptions::default())
}

/// Serialize the timeline state with optional time-window filtering, markers, clip details, sources, and speech clips.
pub fn state_view_with_options(
    edj: &EdjTimeline,
    playhead_frame: i64,
    in_frame: Option<i64>,
    out_frame: Option<i64>,
    selected_keys: &[String],
    opts: &StateViewOptions,
) -> Value {
    let fps = edj.fps();
    let sec = |f: i64| round3(f as f64 / fps);
    let length_frames = edj.length_frames();
    let length_s = sec(length_frames);

    let from_f = opts.from_s.map(|s| (s.max(0.0) * fps).floor() as i64);
    let to_f = opts.to_s.map(|s| (s.max(0.0) * fps).ceil() as i64);

    let mut key_to_ref: BTreeMap<String, String> = BTreeMap::new();
    let mut tracks_map = Map::new();
    let mut total_clips: usize = 0;

    for (tid, tr) in &edj.tracks {
        let mut items: Vec<&EdjItem> = tr.items.iter().collect();
        items.sort_by_key(|i| i.rec);
        total_clips += items.len();
        let is_video = is_video_track(tid);

        let mut clips = Vec::new();
        for (idx, it) in items.iter().enumerate() {
            // Global 1-based ref invariant: always computed against the full sorted track.
            let clip_ref = format!("{tid}:{}", idx + 1);
            if let Some(k) = &it.handle {
                key_to_ref.insert(k.clone(), clip_ref.clone());
            }
            if !overlaps_window(it.rec, it.end(), from_f, to_f) {
                continue;
            }
            let src_entry = edj.sources.get(&it.src);
            let src_raw = src_entry.and_then(|s| s.name.as_deref().or(s.path.as_deref())).unwrap_or(&it.src);
            let src_name = basename_only(src_raw);
            let src_key = safe_src_key(edj, &it.src);

            let mut obj = Map::new();
            obj.insert("ref".to_string(), Value::String(clip_ref));
            obj.insert("rec".to_string(), json!(sec(it.rec)));
            obj.insert("len".to_string(), json!(sec(it.len)));
            if let Some(name) = it.extra.get("name").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                obj.insert("name".to_string(), Value::String(name.to_string()));
            }
            obj.insert("src".to_string(), Value::String(src_name.to_string()));
            obj.insert("src_key".to_string(), Value::String(src_key));
            if it.enabled == Some(false) {
                obj.insert("off".to_string(), Value::Bool(true));
            }
            if let Some(link) = &it.link {
                obj.insert("link".to_string(), Value::String(link.as_canonical_string()));
            }
            if !it.graphic_layers.is_empty() {
                let tl_size = (edj.timeline.width.unwrap_or(1920).max(1), edj.timeline.height.unwrap_or(1080).max(1));
                obj.insert(
                    "graphic_layers".to_string(),
                    Value::Array(crate::graphic_cmd::summarize_graphic_layers(&it.graphic_layers, tl_size, opts.include_details)),
                );
            }

            if opts.include_details {
                append_clip_details(&mut obj, edj, tr, it, items.get(idx + 1).copied(), src_entry, is_video, fps);
            }

            clips.push(Value::Object(obj));
        }

        let mut tr_obj = Map::new();
        if let Some(name) = tr.name.as_deref().filter(|s| !s.is_empty()) {
            tr_obj.insert("name".to_string(), Value::String(name.to_string()));
        }
        if tr.is_locked() {
            tr_obj.insert("locked".to_string(), Value::Bool(true));
        }
        tr_obj.insert("clips".to_string(), Value::Array(clips));
        tracks_map.insert(tid.clone(), Value::Object(tr_obj));
    }

    let selection: Vec<Value> = selected_keys.iter().filter_map(|k| key_to_ref.get(k).cloned()).map(Value::String).collect();

    let mut root = Map::new();
    root.insert("fps".to_string(), json!(fps));
    root.insert("length".to_string(), json!(length_s));
    if let (Some(w), Some(h)) = (edj.timeline.width, edj.timeline.height) {
        root.insert("size".to_string(), json!([w, h]));
    }
    root.insert("playhead".to_string(), json!(sec(playhead_frame)));
    root.insert("in".to_string(), json!(in_frame.map(sec)));
    root.insert("out".to_string(), json!(out_frame.map(sec)));
    root.insert("selection".to_string(), Value::Array(selection));
    if opts.from_s.is_some() || opts.to_s.is_some() {
        root.insert(
            "window".to_string(),
            json!({
                "from_s": round3(opts.from_s.unwrap_or(0.0)),
                "to_s": round3(opts.to_s.unwrap_or(length_s)),
            }),
        );
    }
    if opts.include_markers {
        root.insert("markers".to_string(), Value::Array(build_markers_list(edj, from_f, to_f, fps)));
    }
    root.insert(
        "counts".to_string(),
        json!({
            "clips": total_clips,
            "markers": edj.markers.len(),
        }),
    );
    root.insert("tracks".to_string(), Value::Object(tracks_map));

    if opts.include_sources {
        root.insert("sources".to_string(), Value::Object(build_sources_map(edj, fps)));
    }
    if opts.include_speech_clips {
        root.insert("speech_clips".to_string(), Value::Array(build_speech_clips(edj, from_f, to_f, fps)));
    }

    Value::Object(root)
}

#[allow(clippy::too_many_arguments)]
fn append_clip_details(
    obj: &mut Map<String, Value>,
    edj: &EdjTimeline,
    tr: &EdjTrack,
    it: &EdjItem,
    next_it: Option<&EdjItem>,
    src_entry: Option<&crate::edj::EdjSource>,
    is_video: bool,
    fps: f64,
) {
    let sec = |f: i64| round3(f as f64 / fps);
    let src_fps = src_entry.and_then(|s| s.fps).filter(|f| f.is_finite() && *f > 0.0).unwrap_or(fps);
    let rate = edj.rate_of(it);
    let (before_f, after_f) = clip_headroom_frames(edj, it);

    obj.insert("in".to_string(), json!(round3(it.in_frame / src_fps)));
    obj.insert("before".to_string(), json!(sec(before_f)));
    if let Some(af) = after_f {
        obj.insert("after".to_string(), json!(sec(af)));
    }
    let speed = it.speed.unwrap_or(1.0);
    if (speed - 1.0).abs() > 1e-6 {
        obj.insert("speed".to_string(), json!(round3(speed)));
    }
    if !is_video {
        let gain = it.gain_db.unwrap_or(0.0);
        if gain.abs() > 1e-6 {
            obj.insert("gain_db".to_string(), json!(round3(gain)));
        }
        let norm = it.norm_db.unwrap_or(0.0);
        if norm.abs() > 1e-6 {
            obj.insert("norm_db".to_string(), json!(round3(norm)));
        }
    }
    if let Some(fi) = it.fade_in.filter(|&f| f > 0) {
        obj.insert("fade_in".to_string(), json!(sec(fi)));
    }
    if let Some(fo) = it.fade_out.filter(|&f| f > 0) {
        obj.insert("fade_out".to_string(), json!(sec(fo)));
    }
    if it.enabled == Some(false) || tr.mute == Some(true) {
        obj.insert("muted".to_string(), Value::Bool(true));
    }
    if is_video {
        let zoom = it.zoom.unwrap_or(1.0);
        if (zoom - 1.0).abs() > 1e-6 {
            obj.insert("zoom".to_string(), json!(round3(zoom)));
        }
        let pan = it.pan.unwrap_or(0.0);
        if pan.abs() > 1e-6 {
            obj.insert("pan".to_string(), json!(round3(pan)));
        }
        let tilt = it.tilt.unwrap_or(0.0);
        if tilt.abs() > 1e-6 {
            obj.insert("tilt".to_string(), json!(round3(tilt)));
        }
        if let Some(cz) = it.extra.get("cover_zoom").and_then(Value::as_bool).filter(|&b| b) {
            obj.insert("cover_zoom".to_string(), Value::Bool(cz));
        }
    }
    if let Some(t) = &it.trans {
        obj.insert("trans_in".to_string(), json!({ "type": trans_type_name(t.kind), "len": sec(t.len) }));
    }
    if let Some(next_it) = next_it
        && next_it.rec == it.end()
        && let Some(nt) = &next_it.trans
    {
        obj.insert("trans_out".to_string(), json!({ "type": trans_type_name(nt.kind), "len": sec(nt.len) }));
    }
    if let Some(kmap) = &it.keys {
        let mut kf_obj = Map::new();
        for (prop, keys) in kmap {
            if keys.is_empty() {
                continue;
            }
            let entries: Vec<Value> = keys
                .iter()
                .map(|k| {
                    let t_rel = if rate > 0.0 { round3((k.0 - it.in_frame) / rate / fps) } else { 0.0 };
                    let mut ko = Map::new();
                    ko.insert("t".to_string(), json!(t_rel));
                    ko.insert("v".to_string(), json!(round3(k.1)));
                    if k.2 != KeyEase::Linear {
                        ko.insert("ease".to_string(), Value::String(key_ease_name(k.2).to_string()));
                    }
                    Value::Object(ko)
                })
                .collect();
            kf_obj.insert(key_prop_public_name(*prop).to_string(), Value::Array(entries));
        }
        if !kf_obj.is_empty() {
            obj.insert("keyframes".to_string(), Value::Object(kf_obj));
        }
    }
}

fn build_markers_list(edj: &EdjTimeline, from_f: Option<i64>, to_f: Option<i64>, fps: f64) -> Vec<Value> {
    let sec = |f: i64| round3(f as f64 / fps);
    let mut sorted_markers: Vec<&EdjMarker> = edj.markers.iter().collect();
    sorted_markers.sort_by_key(|m| m.frame);
    sorted_markers
        .into_iter()
        .filter(|m| marker_in_window(m.frame, from_f, to_f))
        .take(100)
        .map(|m| {
            let mut mo = Map::new();
            mo.insert("t".to_string(), json!(sec(m.frame)));
            mo.insert("name".to_string(), Value::String(m.name.clone()));
            mo.insert("color".to_string(), Value::String(m.color.to_ascii_lowercase()));
            if let Some(note) = m.note.as_deref().filter(|s| !s.is_empty()) {
                mo.insert("note".to_string(), Value::String(note.to_string()));
            }
            Value::Object(mo)
        })
        .collect()
}

fn build_sources_map(edj: &EdjTimeline, fps: f64) -> Map<String, Value> {
    let mut sources_map = Map::new();
    for (src_id, src) in &edj.sources {
        let sfps = src.fps.filter(|f| f.is_finite() && *f > 0.0).unwrap_or(fps);
        let dur_s = src.bounded_dur().map(|d| round3(d as f64 / sfps)).unwrap_or(0.0);
        let name = basename_only(src.name.as_deref().or(src.path.as_deref()).unwrap_or(src_id));
        let mut so = Map::new();
        if let Some(vid) = src.version_id.as_deref().filter(|s| !s.is_empty()) {
            so.insert("version_id".to_string(), Value::String(basename_only(vid).to_string()));
        }
        so.insert("name".to_string(), Value::String(name.to_string()));
        so.insert("kind".to_string(), Value::String(source_kind_label(src).to_string()));
        so.insert("dur".to_string(), json!(dur_s));
        so.insert("fps".to_string(), json!(sfps));
        if let (Some(w), Some(h)) = (src.w, src.h)
            && w > 0
            && h > 0
        {
            so.insert("size".to_string(), json!([w, h]));
        }
        so.insert("has_audio".to_string(), Value::Bool(source_has_audio(src)));
        sources_map.insert(safe_src_key(edj, src_id), Value::Object(so));
    }
    sources_map
}

fn build_speech_clips(edj: &EdjTimeline, from_f: Option<i64>, to_f: Option<i64>, fps: f64) -> Vec<Value> {
    let sec = |f: i64| round3(f as f64 / fps);
    let speech_tid = match edj.tracks.get("A1") {
        Some(a1) if !a1.items.is_empty() => {
            if a1.is_live() && a1.items.iter().any(EdjItem::is_enabled) {
                "A1"
            } else {
                return Vec::new();
            }
        }
        _ => "V1",
    };
    let mut speech_clips = Vec::new();
    if let Some(tr) = edj.tracks.get(speech_tid) {
        let mut items: Vec<&EdjItem> = tr.items.iter().collect();
        items.sort_by_key(|i| i.rec);
        for (idx, it) in items.iter().enumerate() {
            if !overlaps_window(it.rec, it.end(), from_f, to_f) {
                continue;
            }
            let src_fps = edj.sources.get(&it.src).and_then(|s| s.fps).filter(|f| f.is_finite() && *f > 0.0).unwrap_or(fps);
            let mut sc = Map::new();
            sc.insert("ref".to_string(), Value::String(format!("{speech_tid}:{}", idx + 1)));
            sc.insert("rec".to_string(), json!(sec(it.rec)));
            sc.insert("len".to_string(), json!(sec(it.len)));
            sc.insert("in".to_string(), json!(round3(it.in_frame / src_fps)));
            sc.insert("speed".to_string(), json!(round3(it.speed.unwrap_or(1.0))));
            sc.insert("src_key".to_string(), Value::String(safe_src_key(edj, &it.src)));
            if it.enabled == Some(false) || tr.mute == Some(true) {
                sc.insert("off".to_string(), Value::Bool(true));
            }
            speech_clips.push(Value::Object(sc));
        }
    }
    speech_clips
}

/// Active enabled video clip refs (e.g. `["V1:3", "V2:1"]`) covering timeline `frame`.
pub fn active_video_clip_refs_at(edj: &EdjTimeline, frame: i64) -> Vec<String> {
    let mut video_tracks: Vec<(&String, &EdjTrack)> = edj.tracks.iter().filter(|(tid, tr)| is_video_track(tid) && tr.is_live()).collect();
    video_tracks.sort_by_key(|(tid, _)| track_number(tid));

    let mut out = Vec::new();
    for (tid, tr) in video_tracks {
        let mut items: Vec<&EdjItem> = tr.items.iter().collect();
        items.sort_by_key(|i| i.rec);
        for (idx, it) in items.iter().enumerate() {
            if it.is_enabled() && it.rec <= frame && frame < it.end() {
                out.push(format!("{tid}:{}", idx + 1));
            }
        }
    }
    out
}

/// Validate a track id matching `V1..V9` or `A1..A9`, returning `(is_video, track_num)`.
pub fn validate_track_id(track: &str) -> Result<(bool, u32), String> {
    let bytes = track.as_bytes();
    if bytes.len() != 2 {
        return Err(format!("invalid track `{track}`: expected V1..V9 or A1..A9"));
    }
    let is_video = match bytes[0] {
        b'V' => true,
        b'A' => false,
        _ => return Err(format!("invalid track `{track}`: expected V1..V9 or A1..A9")),
    };
    let num = match bytes[1] {
        b'1'..=b'9' => u32::from(bytes[1] - b'0'),
        _ => return Err(format!("invalid track `{track}`: expected V1..V9 or A1..A9")),
    };
    Ok((is_video, num))
}

/// Resolve `"V2:3"` (1-based index in `rec`-sorted track order) to the clip's `_k` handle (`commands.ts` `clipOfRef`).
pub fn clip_of_ref(tl: &EdjTimeline, clip_ref: &str) -> Option<String> {
    let trimmed = clip_ref.trim();
    let (track_id, idx_str) = trimmed.split_once(':')?;
    if !(track_id.starts_with('V') || track_id.starts_with('A')) || track_id.len() < 2 || !track_id[1..].bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let idx = idx_str.parse::<usize>().ok()?.checked_sub(1)?;
    let tr = tl.tracks.get(track_id)?;
    let mut items: Vec<&EdjItem> = tr.items.iter().collect();
    items.sort_by_key(|i| i.rec);
    items.get(idx)?.handle.clone()
}

// -------------------------------------------------------------------------------------------------
// Atomic nle_run executor
// -------------------------------------------------------------------------------------------------

struct RunState {
    tl: EdjTimeline,
    playhead: i64,
    in_frame: Option<i64>,
    out_frame: Option<i64>,
    sel: Vec<String>,
    clipboard: Vec<(String, EdjItem)>,
    audio_ctx: NleAudioContext,
}

/// Execute Creator Toolset AI Chat commands atomically against stable pre-batch `"V1:1"` refs.
pub fn run_commands(edj: &EdjTimeline, playhead_frame: i64, selected_keys: &[String], commands: &[NleRunCommand]) -> Result<NleRunOutcome, String> {
    run_commands_with_context(edj, playhead_frame, None, None, selected_keys, commands, &NleAudioContext::default())
}

/// Execute AI Chat commands with explicit In/Out marks and optional audio loudness/speech context.
pub fn run_commands_with_context(
    edj: &EdjTimeline,
    playhead_frame: i64,
    in_frame: Option<i64>,
    out_frame: Option<i64>,
    selected_keys: &[String],
    commands: &[NleRunCommand],
    audio_ctx: &NleAudioContext,
) -> Result<NleRunOutcome, String> {
    let mut start_tl = edj.clone();
    start_tl.ensure_keys();

    let mut state = RunState {
        tl: start_tl.clone(),
        playhead: playhead_frame.max(0),
        in_frame,
        out_frame,
        sel: selected_keys.iter().filter(|k| start_tl.find_by_key(k).is_some()).cloned().collect(),
        clipboard: Vec::new(),
        audio_ctx: audio_ctx.clone(),
    };

    for (idx, cmd) in commands.iter().enumerate() {
        let prefix = |why: &str| format!("Command {} ({}): {why}", idx + 1, cmd.id);
        if let Some(ref_spec) = &cmd.clip_ref {
            let refs = ref_spec.as_vec();
            let mut resolved = Vec::with_capacity(refs.len());
            for r in &refs {
                let key = clip_of_ref(&start_tl, r).ok_or_else(|| prefix(&format!("no clip {r}")))?;
                if state.tl.find_by_key(&key).is_some() {
                    resolved.push(key);
                }
            }
            state.sel = resolved;
        }
        dispatch_command(&mut state, cmd).map_err(|why| prefix(&why))?;
    }

    state.sel.retain(|k| state.tl.find_by_key(k).is_some());
    let ids: Vec<&str> = commands.iter().map(|c| c.id.as_str()).collect();
    let label = format!("chat: {}", ids.join(", "));
    let view = state_view(&state.tl, state.playhead, state.in_frame, state.out_frame, &state.sel);

    Ok(NleRunOutcome {
        edj: state.tl,
        playhead_frame: state.playhead,
        in_frame: state.in_frame,
        out_frame: state.out_frame,
        selected_keys: state.sel,
        label,
        state: view,
    })
}

fn allowed_params(id: &str) -> Option<&'static [&'static str]> {
    Some(match id {
        "seek" | "setLength" => &["seconds"],
        "select" | "deselect" | "selectAll" | "selectForward" | "selectBack" | "frameBack" | "frameOn" | "secondBack" | "secondOn" | "prevEdit"
        | "nextEdit" | "start" | "end" | "markIn" | "markOut" | "clearMarks" | "clearIn" | "clearOut" | "split" | "delete" | "rippleDelete"
        | "rippleStart" | "rippleEnd" | "enable" | "freezeFrame" | "nudgeBack" | "nudgeOn" | "nudgeBack5" | "nudgeOn5" | "copy" | "cut" | "paste"
        | "duplicate" | "deleteMarker" | "prevMarker" | "nextMarker" | "addDissolve" | "addDipToBlack" | "addDipToWhite" => &[],
        "closeGap" | "lock" => &["track"],
        "move" => &["frames", "seconds"],
        "placeClip" => &["src", "track", "at", "in", "len", "mode", "withAudio", "gainDb", "coverZoom"],
        "addGraphic" => &["at", "len", "track", "mode", "name", "text", "layers"],
        "editGraphic" => &["name", "text", "layers", "replaceLayers", "removeLayers"],
        "swapTake" => &["src", "in", "len", "cuts"],
        "trimClip" => &["head", "tail", "ripple"],
        "slipClip" => &["delta"],
        "moveClip" => &["at", "delta", "track"],
        "setSpeed" => &["speed", "ripple"],
        "setAudio" => &["gainDb", "fadeIn", "fadeOut", "muted"],
        "setFraming" => &["zoom", "pan", "tilt"],
        "addMarker" => &["name", "color", "note"],
        "editMarker" => &["name", "color", "note", "frames"],
        "transition" => &["type", "frames", "at", "sound"],
        "key" => &["prop", "value", "ease"],
        "deleteKey" | "prevKey" | "nextKey" => &["prop"],
        "burnCaptions" => &["on"],
        "normalize" => &["target", "relative"],
        "lowerUnderVoice" => &["track", "amount", "attack", "release"],
        _ => return None,
    })
}

fn dispatch_command(s: &mut RunState, cmd: &NleRunCommand) -> Result<(), String> {
    let allowed = allowed_params(cmd.id.as_str()).ok_or_else(|| "not a command here".to_string())?;
    for (k, v) in &cmd.params {
        if v.is_null() {
            continue;
        }
        if !allowed.contains(&k.as_str()) {
            return Err(format!("takes no {k}"));
        }
    }
    match cmd.id.as_str() {
        "seek" | "select" | "deselect" | "selectAll" | "selectForward" | "selectBack" | "frameBack" | "frameOn" | "secondBack" | "secondOn" | "prevEdit"
        | "nextEdit" | "start" | "end" | "markIn" | "markOut" | "clearMarks" | "clearIn" | "clearOut" => exec_nav_select_mark(s, cmd),
        "split" | "delete" | "rippleDelete" | "rippleStart" | "rippleEnd" | "closeGap" | "move" | "setLength" | "enable" | "freezeFrame" | "nudgeBack"
        | "nudgeOn" | "nudgeBack5" | "nudgeOn5" | "lock" | "copy" | "cut" | "paste" | "duplicate" => exec_timeline_edit(s, cmd),
        "placeClip" | "swapTake" | "trimClip" | "slipClip" | "moveClip" | "setSpeed" | "setAudio" | "setFraming" => exec_surgical_cmd(s, cmd),
        "addGraphic" => {
            let (next_tl, key) = crate::graphic_cmd::exec_add_graphic(&s.tl, s.playhead, cmd)?;
            s.tl = next_tl;
            s.sel = vec![key];
            Ok(())
        }
        "editGraphic" => {
            s.tl = crate::graphic_cmd::exec_edit_graphic(&s.tl, &s.sel, cmd)?;
            Ok(())
        }
        "addMarker" | "editMarker" | "deleteMarker" | "prevMarker" | "nextMarker" => exec_marker_cmd(s, cmd),
        "addDissolve" | "addDipToBlack" | "addDipToWhite" | "transition" => exec_transition_cmd(s, cmd),
        "key" | "deleteKey" | "prevKey" | "nextKey" | "burnCaptions" => exec_inspector_cmd(s, cmd),
        "normalize" | "lowerUnderVoice" => exec_audio_cmd(s, cmd),
        _ => Err("not a command here".to_string()),
    }
}

// -------------------------------------------------------------------------------------------------
// Parameter extraction helpers
// -------------------------------------------------------------------------------------------------

const MAX_TIMELINE_FRAMES_F64: f64 = 1.0e12;

fn frames_to_i64(frames: f64, name: &str) -> Result<i64, String> {
    if !frames.is_finite() || frames.abs() > MAX_TIMELINE_FRAMES_F64 {
        return Err(format!("{name} is out of range"));
    }
    Ok(frames.round() as i64)
}

fn sec_to_frames(secs: f64, fps: f64, name: &str) -> Result<i64, String> {
    frames_to_i64(secs * fps, name)
}

fn req_num(params: &BTreeMap<String, Value>, key: &str) -> Result<f64, String> {
    let v = params.get(key).ok_or_else(|| format!("needs {key}"))?;
    v.as_f64().filter(|n| n.is_finite()).ok_or_else(|| format!("{key} is a number"))
}

fn opt_num(params: &BTreeMap<String, Value>, key: &str) -> Result<Option<f64>, String> {
    let Some(v) = params.get(key) else { return Ok(None) };
    if v.is_null() {
        return Ok(None);
    }
    v.as_f64().filter(|n| n.is_finite()).map(Some).ok_or_else(|| format!("{key} is a number"))
}

fn req_str<'a>(params: &'a BTreeMap<String, Value>, key: &str) -> Result<&'a str, String> {
    let v = params.get(key).ok_or_else(|| format!("needs {key}"))?;
    v.as_str().ok_or_else(|| format!("{key} is text"))
}

fn opt_str<'a>(params: &'a BTreeMap<String, Value>, key: &str) -> Result<Option<&'a str>, String> {
    let Some(v) = params.get(key) else { return Ok(None) };
    if v.is_null() {
        return Ok(None);
    }
    v.as_str().map(Some).ok_or_else(|| format!("{key} is text"))
}

fn opt_bool(params: &BTreeMap<String, Value>, key: &str) -> Result<Option<bool>, String> {
    let Some(v) = params.get(key) else { return Ok(None) };
    if v.is_null() {
        return Ok(None);
    }
    v.as_bool().map(Some).ok_or_else(|| format!("{key} is a boolean"))
}

fn frames_from_params(s: &RunState, params: &BTreeMap<String, Value>) -> Result<i64, String> {
    if let Some(f) = opt_num(params, "frames")? {
        return frames_to_i64(f, "frames");
    }
    if let Some(secs) = opt_num(params, "seconds")? {
        return sec_to_frames(secs, s.tl.fps(), "seconds");
    }
    Err("give frames or seconds".to_string())
}

fn require_picked(s: &RunState) -> Result<(), String> {
    if s.sel.is_empty() {
        return Err("nothing to do it on: pick clips with ref".to_string());
    }
    Ok(())
}

// -------------------------------------------------------------------------------------------------
// Navigation, selection & marks
// -------------------------------------------------------------------------------------------------

fn exec_nav_select_mark(s: &mut RunState, cmd: &NleRunCommand) -> Result<(), String> {
    let fps = s.tl.fps();
    match cmd.id.as_str() {
        "seek" => {
            let secs = req_num(&cmd.params, "seconds")?;
            s.playhead = sec_to_frames(secs, fps, "seconds")?.max(0);
        }
        "select" => {}
        "deselect" => s.sel.clear(),
        "selectAll" => {
            s.sel = s.tl.tracks.values().flat_map(|t| t.items.iter().filter_map(|i| i.handle.clone())).collect();
        }
        "selectForward" => {
            s.sel = clips_from(&s.tl, s.playhead, true);
        }
        "selectBack" => {
            s.sel = clips_from(&s.tl, s.playhead, false);
        }
        "frameBack" => s.playhead = s.playhead.saturating_sub(1).max(0),
        "frameOn" => s.playhead = s.playhead.saturating_add(1),
        "secondBack" => s.playhead = s.playhead.saturating_sub(fps.round() as i64).max(0),
        "secondOn" => s.playhead = s.playhead.saturating_add(fps.round() as i64),
        "prevEdit" => {
            if let Some(e) = edit_points(&s.tl).into_iter().rfind(|&x| x < s.playhead) {
                s.playhead = e;
            }
        }
        "nextEdit" => {
            if let Some(e) = edit_points(&s.tl).into_iter().find(|&x| x > s.playhead) {
                s.playhead = e;
            }
        }
        "start" => s.playhead = 0,
        "end" => s.playhead = (s.tl.length_frames() - 1).max(0),
        "markIn" => {
            let f = s.playhead;
            s.in_frame = Some(f);
            if s.out_frame.is_some_and(|o| o < f) {
                s.out_frame = None;
            }
        }
        "markOut" => {
            let f = s.playhead;
            s.out_frame = Some(f);
            if s.in_frame.is_some_and(|i| i > f) {
                s.in_frame = None;
            }
        }
        "clearMarks" => {
            s.in_frame = None;
            s.out_frame = None;
        }
        "clearIn" => s.in_frame = None,
        "clearOut" => s.out_frame = None,
        _ => return Err("unknown navigation command".to_string()),
    }
    Ok(())
}

fn clips_from(tl: &EdjTimeline, f: i64, forward: bool) -> Vec<String> {
    tl.tracks
        .values()
        .filter(|t| !t.is_locked())
        .flat_map(|t| t.items.iter().filter(move |i| if forward { i.end() > f } else { i.rec < f }).filter_map(|i| i.handle.clone()))
        .collect()
}

fn edit_points(tl: &EdjTimeline) -> Vec<i64> {
    let mut pts: BTreeSet<i64> = BTreeSet::from([0]);
    for tr in tl.tracks.values() {
        for it in &tr.items {
            pts.insert(it.rec);
            pts.insert(it.end());
        }
    }
    pts.into_iter().collect()
}

// -------------------------------------------------------------------------------------------------
// Core timeline editing commands
// -------------------------------------------------------------------------------------------------

fn exec_timeline_edit(s: &mut RunState, cmd: &NleRunCommand) -> Result<(), String> {
    match cmd.id.as_str() {
        "split" => {
            let under: Vec<String> =
                s.sel.iter().filter(|k| s.tl.find_by_key(k).is_some_and(|(_, i)| i.rec < s.playhead && s.playhead < i.end())).cloned().collect();
            let keys = if under.is_empty() { None } else { Some(under.as_slice()) };
            s.tl = blade_tl(&s.tl, s.playhead, keys);
        }
        "delete" => exec_delete_or_ripple(s, false)?,
        "rippleDelete" => exec_delete_or_ripple(s, true)?,
        "rippleStart" => {
            let hit_rec = clip_at(&s.tl, s.playhead, &s.sel).map(|(_, i)| i.rec);
            let next = ripple_to_playhead(&s.tl, s.playhead, true, &s.sel);
            if next != s.tl
                && let Some(r) = hit_rec
            {
                s.playhead = r;
            }
            s.tl = next;
        }
        "rippleEnd" => {
            s.tl = ripple_to_playhead(&s.tl, s.playhead, false, &s.sel);
        }
        "closeGap" => exec_close_gap(s, cmd)?,
        "move" => {
            require_picked(s)?;
            let d = frames_from_params(s, &cmd.params)?;
            s.tl = move_clips(&s.tl, &s.sel, d);
        }
        "nudgeBack" => {
            require_picked(s)?;
            s.tl = move_clips(&s.tl, &s.sel, -1);
        }
        "nudgeOn" => {
            require_picked(s)?;
            s.tl = move_clips(&s.tl, &s.sel, 1);
        }
        "nudgeBack5" => {
            require_picked(s)?;
            s.tl = move_clips(&s.tl, &s.sel, -5);
        }
        "nudgeOn5" => {
            require_picked(s)?;
            s.tl = move_clips(&s.tl, &s.sel, 5);
        }
        "setLength" => {
            let secs = req_num(&cmd.params, "seconds")?;
            let f = sec_to_frames(secs, s.tl.fps(), "seconds")?.max(1);
            s.tl = length_to(&s.tl, f);
        }
        "enable" => {
            require_picked(s)?;
            let first_off = s.tl.find_by_key(&s.sel[0]).is_some_and(|(_, i)| i.enabled == Some(false));
            let next_val = if first_off { None } else { Some(false) };
            s.tl = patch_items_enabled(&s.tl, &s.sel, next_val);
        }
        "freezeFrame" => {
            let next = freeze_frame_tl(&s.tl, &s.sel, s.playhead);
            if next == s.tl {
                return Err("nothing to do it on: pick a V1 clip under the playhead".to_string());
            }
            s.tl = next;
        }
        "lock" => {
            let tid = match cmd.params.get("track") {
                Some(Value::Number(n)) => {
                    let f = n.as_f64().filter(|x| x.is_finite() && x.fract() == 0.0 && (1.0..=9.0).contains(x)).ok_or_else(|| {
                        "track is a track id (e.g. V1, A1) or video track number (1..9)".to_string()
                    })?;
                    format!("V{}", f as i64)
                }
                Some(Value::String(s)) if !s.trim().is_empty() => {
                    let trimmed = s.trim();
                    validate_track_id(trimmed)?;
                    trimmed.to_string()
                }
                None => return Err("needs track".to_string()),
                _ => return Err("track is a track id (e.g. V1, A1) or video track number (1..9)".to_string()),
            };
            if let Some(tr) = s.tl.tracks.get_mut(&tid) {
                tr.locked = if tr.is_locked() { None } else { Some(true) };
            }
        }
        "copy" => {
            require_picked(s)?;
            s.clipboard = copy_clips(&s.tl, &s.sel);
        }
        "cut" => {
            require_picked(s)?;
            s.clipboard = copy_clips(&s.tl, &s.sel);
            s.tl = remove_clips(&s.tl, &s.sel, false);
        }
        "paste" => {
            if s.clipboard.is_empty() {
                return Err("nothing to do it on: copy first".to_string());
            }
            let (next_tl, keys) = paste_clips(&s.tl, &s.clipboard, s.playhead);
            s.tl = next_tl;
            s.sel = keys;
        }
        "duplicate" => {
            require_picked(s)?;
            let all = s.tl.with_linked(&s.sel);
            let max_end = all.iter().filter_map(|k| s.tl.find_by_key(k).map(|(_, i)| i.end())).max().unwrap_or(0);
            let clip_buf = copy_clips(&s.tl, &s.sel);
            let (next_tl, keys) = paste_clips(&s.tl, &clip_buf, max_end);
            s.tl = next_tl;
            s.sel = keys;
        }
        _ => return Err("unknown editing command".to_string()),
    }
    Ok(())
}

fn marked_range(s: &RunState) -> Option<(i64, i64)> {
    let (a, b) = (s.in_frame?, s.out_frame?);
    (b >= a).then_some((a, b + 1))
}

fn exec_delete_or_ripple(s: &mut RunState, ripple: bool) -> Result<(), String> {
    if !s.sel.is_empty() {
        s.tl = remove_clips(&s.tl, &s.sel, ripple);
        return Ok(());
    }
    if let Some((a, b)) = marked_range(s) {
        s.tl = if ripple { extract_range(&s.tl, a, b) } else { lift_range(&s.tl, a, b) };
        return Ok(());
    }
    Err("nothing to do it on: pick clips with ref or set In/Out marks".to_string())
}

fn exec_close_gap(s: &mut RunState, cmd: &NleRunCommand) -> Result<(), String> {
    let track_id = opt_str(&cmd.params, "track")?
        .map(str::to_string)
        .or_else(|| s.sel.first().and_then(|k| s.tl.find_by_key(k).map(|(t, _)| t.to_string())))
        .unwrap_or_else(|| "V1".to_string());
    let (from, to) = gap_at(&s.tl, &track_id, s.playhead).ok_or_else(|| "no gap at playhead".to_string())?;
    if to <= from {
        return Err("no gap at playhead".to_string());
    }
    let mut out = s.tl.clone();
    if ripple_tracks(&mut out, to, from - to, &BTreeSet::new(), false) != 0 {
        out.fix_trans();
        s.tl = out;
    }
    Ok(())
}

fn gap_at(tl: &EdjTimeline, track: &str, f: i64) -> Option<(i64, i64)> {
    let tr = tl.tracks.get(track)?;
    if tr.is_locked() || tr.items.iter().any(|i| i.rec <= f && f < i.end()) {
        return None;
    }
    let next = tr.items.iter().filter(|i| i.rec > f).map(|i| i.rec).min()?;
    let prev = tr.items.iter().filter(|i| i.end() <= f).map(EdjItem::end).max().unwrap_or(0);
    Some((prev, next))
}

fn locked_any(tl: &EdjTimeline, keys: &[String]) -> bool {
    keys.iter().any(|k| tl.find_by_key(k).is_some_and(|(tid, _)| tl.tracks.get(tid).is_some_and(EdjTrack::is_locked)))
}

fn snap_in(tl: &EdjTimeline, item: &EdjItem, raw_in: f64, len: i64) -> f64 {
    let mut f = raw_in.round().max(0.0);
    if item.freeze != Some(true)
        && let Some(src) = tl.sources.get(&item.src)
        && src.media_kind.as_deref() != Some("image")
        && let Some(dur) = src.dur.filter(|&d| d > 0)
    {
        let rate = tl.rate_of(item);
        let need = ((len as f64) * rate - 1e-6).ceil();
        if f + need > dur as f64 && raw_in + (len as f64) * rate <= dur as f64 + 1e-3 {
            f = raw_in.floor().max(0.0);
        }
    }
    f
}

fn cut_item_at(tl: &EdjTimeline, item: &EdjItem, f: i64, new_handle: String) -> (EdjItem, EdjItem) {
    let d = f - item.rec;
    let mut left = item.clone();
    left.len = d;
    left.fade_out = None;

    let mut right = item.clone();
    right.trans = None;
    right.handle = Some(new_handle);
    right.rec = f;
    right.len = item.len - d;
    right.in_frame = snap_in(tl, item, item.in_frame + d as f64 * tl.rate_of(item), right.len);
    right.fade_in = None;
    (left, right)
}

fn clear_range_on_track(tl: &mut EdjTimeline, track: &str, a: i64, b: i64, keep: &BTreeSet<String>) {
    let Some(items) = tl.tracks.get(track).map(|t| t.items.clone()) else { return };
    let mut out = Vec::with_capacity(items.len());
    for it in items {
        let is_kept = it.handle.as_ref().is_some_and(|h| keep.contains(h));
        if is_kept || it.end() <= a || it.rec >= b {
            out.push(it);
            continue;
        }
        if it.rec < a {
            let h = tl.next_handle();
            out.push(cut_item_at(tl, &it, a, h).0);
        }
        if it.end() > b {
            if it.rec < b {
                let h = tl.next_handle();
                out.push(cut_item_at(tl, &it, b, h).1);
            } else {
                out.push(it);
            }
        }
    }
    if let Some(tr) = tl.tracks.get_mut(track) {
        tr.items = out;
    }
}

pub(crate) fn ripple_tracks(tl: &mut EdjTimeline, at: i64, mut d: i64, skip: &BTreeSet<String>, head: bool) -> i64 {
    if d < 0 {
        for tr in tl.tracks.values().filter(|t| !t.is_locked()) {
            let before_max =
                tr.items.iter().filter(|i| !i.handle.as_ref().is_some_and(|h| skip.contains(h)) && i.rec < at).map(EdjItem::end).max().unwrap_or(0);
            let later_min = tr.items.iter().filter(|i| !i.handle.as_ref().is_some_and(|h| skip.contains(h)) && i.rec >= at).map(|i| i.rec).min();
            if let Some(lm) = later_min {
                let anchor = if head { lm } else { at };
                d = d.max((before_max - anchor).min(0));
                d = d.max((-at.min(lm)).min(0));
            } else {
                d = d.max((-at).min(0));
            }
        }
    }
    if d == 0 {
        return 0;
    }
    for tr in tl.tracks.values_mut().filter(|t| !t.is_locked()) {
        for it in &mut tr.items {
            if !it.handle.as_ref().is_some_and(|h| skip.contains(h)) && it.rec >= at {
                it.rec += d;
            }
        }
    }
    let cut = if head && d < 0 { at } else { at + d.min(0) };
    for m in &mut tl.markers {
        if m.frame >= cut {
            m.frame = (m.frame + d).max(cut);
        }
    }
    d
}

/// Per-track collision-safe negative ripple for `swapTake`, `trimClip`, and `setSpeed` shrinks.
/// Closes gaps cleanly on tracks with room (like V1/A1) while clamping per-track shift on
/// overlay tracks and keeping linked tracks moving by the exact same delta so A/V stays in sync.
fn ripple_negative_per_track(tl: &mut EdjTimeline, old_end: i64, delta: i64, floor_mark: i64, skip: &BTreeSet<String>) {
    if delta >= 0 {
        return;
    }
    let mut track_delta: BTreeMap<String, i64> = BTreeMap::new();
    let mut link_tracks: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();

    for (tid, tr) in &tl.tracks {
        let mut later_min: Option<i64> = None;
        for it in &tr.items {
            if !it.handle.as_ref().is_some_and(|h| skip.contains(h)) && it.rec >= old_end {
                later_min = Some(later_min.map_or(it.rec, |m| m.min(it.rec)));
                if let Some(link) = &it.link {
                    link_tracks.entry(link.to_string()).or_default().insert(tid.clone());
                }
            }
        }
        let Some(lm) = later_min else { continue };
        let safe = if tr.is_locked() {
            0
        } else {
            let before_max = tr.items.iter().filter(|i| i.rec < old_end).map(EdjItem::end).max().unwrap_or(0);
            delta.max(before_max.saturating_sub(lm).min(0)).max(-lm)
        };
        track_delta.insert(tid.clone(), safe);
    }

    // Propagate the least-negative delta across tracks that share any moved linked clip.
    loop {
        let mut changed = false;
        for tids in link_tracks.values() {
            if tids.len() < 2 {
                continue;
            }
            let Some(group_delta) = tids.iter().filter_map(|t| track_delta.get(t)).copied().max() else {
                continue;
            };
            for tid in tids {
                if let Some(d) = track_delta.get_mut(tid)
                    && *d != group_delta
                {
                    *d = group_delta;
                    changed = true;
                }
            }
        }
        if !changed {
            break;
        }
    }

    for (tid, tr) in &mut tl.tracks {
        if tr.is_locked() {
            continue;
        }
        let safe_delta = track_delta.get(tid).copied().unwrap_or(0);
        if safe_delta == 0 {
            continue;
        }
        for it in &mut tr.items {
            if !it.handle.as_ref().is_some_and(|h| skip.contains(h)) && it.rec >= old_end {
                it.rec = it.rec.saturating_add(safe_delta).max(0);
            }
        }
    }

    let marker_delta = track_delta.get("V1").copied().unwrap_or(delta);
    for m in &mut tl.markers {
        if m.frame >= old_end {
            m.frame = m.frame.saturating_add(marker_delta).max(floor_mark);
        }
    }
}

fn blade_tl(tl: &EdjTimeline, f: i64, keys: Option<&[String]>) -> EdjTimeline {
    let want: Option<BTreeSet<String>> = keys.filter(|k| !k.is_empty()).map(|k| tl.with_linked(k).into_iter().collect());
    let mut out = tl.clone();
    let mut any = false;
    let tids: Vec<String> = out.tracks.keys().cloned().collect();

    for tid in tids {
        if out.tracks.get(&tid).is_none_or(EdjTrack::is_locked) {
            continue;
        }
        let items = out.tracks.get(&tid).map(|t| t.items.clone()).unwrap_or_default();
        let mut next_items = Vec::with_capacity(items.len());
        for it in items {
            let matches_want = want.as_ref().is_none_or(|w| it.handle.as_ref().is_some_and(|h| w.contains(h)));
            if !matches_want || f <= it.rec || f >= it.end() {
                next_items.push(it);
                continue;
            }
            any = true;
            let h = out.next_handle();
            let (left, mut right) = cut_item_at(&out, &it, f, h);
            if let Some(lk) = &right.link {
                right.link = Some(EdjLink::Str(format!("{}@{f}", lk.as_canonical_string())));
            }
            next_items.push(left);
            next_items.push(right);
        }
        if let Some(tr) = out.tracks.get_mut(&tid) {
            tr.items = next_items;
        }
    }
    if any {
        out.ensure_keys();
        out.fix_trans();
        out
    } else {
        tl.clone()
    }
}

fn move_clips(tl: &EdjTimeline, keys: &[String], mut d: i64) -> EdjTimeline {
    let all = tl.with_linked(keys);
    if all.is_empty() || locked_any(tl, &all) {
        return tl.clone();
    }
    let min_rec = all.iter().filter_map(|k| tl.find_by_key(k).map(|(_, i)| i.rec)).min().unwrap_or(0);
    d = d.max(-min_rec);
    if d == 0 {
        return tl.clone();
    }
    let moved: BTreeSet<String> = all.into_iter().collect();
    let mut out = tl.clone();
    let mut landed: Vec<(String, EdjItem)> = Vec::new();
    for (tid, tr) in &mut out.tracks {
        let mut kept = Vec::with_capacity(tr.items.len());
        for mut it in tr.items.drain(..) {
            if it.handle.as_ref().is_some_and(|h| moved.contains(h)) {
                it.rec += d;
                landed.push((tid.clone(), it));
            } else {
                kept.push(it);
            }
        }
        tr.items = kept;
    }
    for (tid, it) in &landed {
        clear_range_on_track(&mut out, tid, it.rec, it.end(), &moved);
    }
    for (tid, it) in landed {
        if let Some(tr) = out.tracks.get_mut(&tid) {
            tr.items.push(it);
        }
    }
    for tr in out.tracks.values_mut() {
        tr.items.sort_by_key(|i| i.rec);
    }
    out.fix_trans();
    out
}

fn remove_clips(tl: &EdjTimeline, keys: &[String], ripple: bool) -> EdjTimeline {
    let all = tl.with_linked(keys);
    if all.is_empty() || locked_any(tl, &all) {
        return tl.clone();
    }
    let a = all.iter().filter_map(|k| tl.find_by_key(k).map(|(_, i)| i.rec)).min().unwrap_or(0);
    let b = all.iter().filter_map(|k| tl.find_by_key(k).map(|(_, i)| i.end())).max().unwrap_or(0);
    let gone: BTreeSet<String> = all.into_iter().collect();
    let mut out = tl.clone();
    for tr in out.tracks.values_mut() {
        tr.items.retain(|i| !i.handle.as_ref().is_some_and(|h| gone.contains(h)));
    }
    if ripple && b > a {
        ripple_tracks(&mut out, b, a - b, &BTreeSet::new(), false);
    }
    out.fix_trans();
    out
}

fn lift_range(tl: &EdjTimeline, a: i64, b: i64) -> EdjTimeline {
    if b <= a {
        return tl.clone();
    }
    let hit = tl.tracks.values().any(|t| !t.is_locked() && t.items.iter().any(|i| i.rec < b && i.end() > a));
    if !hit {
        return tl.clone();
    }
    let mut out = tl.clone();
    let tids: Vec<String> = out.tracks.keys().cloned().collect();
    for tid in tids {
        if out.tracks.get(&tid).is_some_and(|t| !t.is_locked()) {
            clear_range_on_track(&mut out, &tid, a, b, &BTreeSet::new());
        }
    }
    out.fix_trans();
    out
}

fn extract_range(tl: &EdjTimeline, a: i64, b: i64) -> EdjTimeline {
    if b <= a {
        return tl.clone();
    }
    let mut out = lift_range(tl, a, b);
    ripple_tracks(&mut out, b, a - b, &BTreeSet::new(), false);
    out.fix_trans();
    out
}

fn clip_at<'a>(tl: &'a EdjTimeline, f: i64, picked: &[String]) -> Option<(&'a str, &'a EdjItem)> {
    let mut hits: Vec<(&str, &EdjItem)> = Vec::new();
    for (tid, tr) in &tl.tracks {
        if tr.is_locked() {
            continue;
        }
        for it in &tr.items {
            if it.rec < f && f < it.end() {
                hits.push((tid.as_str(), it));
            }
        }
    }
    let mine: Vec<(&str, &EdjItem)> = hits.iter().copied().filter(|(_, it)| it.handle.as_ref().is_some_and(|h| picked.contains(h))).collect();
    let mut pool = if mine.is_empty() { hits } else { mine };
    pool.sort_by_key(|(t, _)| (if is_video_track(t) { 0 } else { 1000 }) + track_number(t));
    pool.first().copied()
}

fn trim_clip(tl: &EdjTimeline, key: &str, head: bool, mut d: i64, ripple: bool) -> EdjTimeline {
    let Some((_, hit_item)) = tl.find_by_key(key) else { return tl.clone() };
    if d == 0 {
        return tl.clone();
    }
    let at = if head { hit_item.rec } else { hit_item.end() };
    let group: Vec<String> =
        tl.with_linked(&[key.to_string()]).into_iter().filter(|k| tl.find_by_key(k).is_some_and(|(_, i)| (if head { i.rec } else { i.end() }) == at)).collect();
    if locked_any(tl, &group) {
        return tl.clone();
    }
    let skip: BTreeSet<String> = group.iter().cloned().collect();
    for k in &group {
        let Some((tid, it)) = tl.find_by_key(k) else { continue };
        let (before, after) = tl.room_of(it);
        let near: Vec<&EdjItem> =
            tl.tracks.get(tid).into_iter().flat_map(|t| t.items.iter()).filter(|x| !x.handle.as_ref().is_some_and(|h| skip.contains(h))).collect();
        if !head {
            d = d.max(1 - it.len);
            if let Some(a) = after {
                d = d.min(a);
            }
            if !ripple && let Some(next_rec) = near.iter().filter(|x| x.rec >= it.end()).map(|x| x.rec).min() {
                d = d.min(next_rec - it.end());
            }
        } else if ripple {
            d = d.min(it.len - 1).max(-before);
        } else {
            d = d.min(it.len - 1).max(-before).max(-it.rec);
            if let Some(prev_end) = near.iter().filter(|x| x.end() <= it.rec).map(|x| x.end()).max() {
                d = d.max(prev_end - it.rec);
            }
        }
    }
    if d == 0 {
        return tl.clone();
    }
    let mut out = tl.clone();
    if ripple {
        let want_shift = if head { -d } else { d };
        let shift = ripple_tracks(&mut out, at, want_shift, &skip, head);
        if shift == 0 {
            return tl.clone();
        }
        d = if head { -shift } else { shift };
    }
    for k in &group {
        let snapped = out.find_by_key(k).map(|(_, i)| snap_in(&out, i, i.in_frame + d as f64 * out.rate_of(i), i.len - d));
        for tr in out.tracks.values_mut() {
            if let Some(it) = tr.items.iter_mut().find(|i| i.handle.as_deref() == Some(k.as_str())) {
                if !head {
                    it.len += d;
                } else {
                    if let Some(new_in) = snapped {
                        it.in_frame = new_in;
                    }
                    it.len -= d;
                    if !ripple {
                        it.rec += d;
                    }
                }
            }
        }
    }
    for tr in out.tracks.values_mut() {
        tr.items.sort_by_key(|i| i.rec);
    }
    out.fix_trans();
    out
}

fn ripple_to_playhead(tl: &EdjTimeline, f: i64, head: bool, picked: &[String]) -> EdjTimeline {
    let Some((_, item)) = clip_at(tl, f, picked) else { return tl.clone() };
    let Some(key) = &item.handle else { return tl.clone() };
    let edge_pos = if head { item.rec } else { item.end() };
    trim_clip(tl, key, head, f - edge_pos, true)
}

fn length_to(tl: &EdjTimeline, f: i64) -> EdjTimeline {
    let last_v1 = tl.tracks.get("V1").and_then(|t| t.items.iter().max_by_key(|i| i.end()));
    let longer = match last_v1 {
        Some(last) if last.end() < f => match &last.handle {
            Some(k) => trim_clip(tl, k, false, f - last.end(), false),
            None => tl.clone(),
        },
        _ => tl.clone(),
    };
    let mut out = blade_tl(&longer, f, None);
    for tr in out.tracks.values_mut() {
        if !tr.is_locked() {
            tr.items.retain(|i| i.rec < f);
        }
    }
    out.fix_trans();
    out
}

fn patch_items_enabled(tl: &EdjTimeline, keys: &[String], enabled: Option<bool>) -> EdjTimeline {
    if keys.is_empty() || locked_any(tl, keys) {
        return tl.clone();
    }
    let set: BTreeSet<&str> = keys.iter().map(String::as_str).collect();
    let mut out = tl.clone();
    for tr in out.tracks.values_mut() {
        for it in &mut tr.items {
            if it.handle.as_deref().is_some_and(|h| set.contains(h)) {
                it.enabled = enabled;
            }
        }
    }
    out.fix_trans();
    out
}

fn freeze_frame_tl(tl: &EdjTimeline, keys: &[String], f: i64) -> EdjTimeline {
    let Some(v1) = tl.tracks.get("V1") else { return tl.clone() };
    if v1.is_locked() {
        return tl.clone();
    }
    let hit = keys.iter().find_map(|k| tl.find_by_key(k).filter(|(t, i)| *t == "V1" && i.rec <= f && f < i.end()));
    let Some((_, item)) = hit else { return tl.clone() };
    if item.freeze == Some(true) || item.rev == Some(true) {
        return tl.clone();
    }
    let mut cut = if item.rec < f {
        let Some(k) = &item.handle else { return tl.clone() };
        blade_tl(tl, f, Some(std::slice::from_ref(k)))
    } else {
        tl.clone()
    };
    if let Some(tr) = cut.tracks.get_mut("V1")
        && let Some(target) = tr.items.iter_mut().find(|i| i.rec == f)
    {
        target.freeze = Some(true);
    }
    cut.fix_trans();
    cut
}

fn copy_clips(tl: &EdjTimeline, keys: &[String]) -> Vec<(String, EdjItem)> {
    let all = tl.with_linked(keys);
    let hits: Vec<(String, EdjItem)> = all.iter().filter_map(|k| tl.find_by_key(k).map(|(t, i)| (t.to_string(), i.clone()))).collect();
    let min_rec = hits.iter().map(|(_, i)| i.rec).min().unwrap_or(0);
    hits.into_iter()
        .map(|(t, mut i)| {
            i.rec -= min_rec;
            (t, i)
        })
        .collect()
}

fn paste_clips(tl: &EdjTimeline, clip_buf: &[(String, EdjItem)], at: i64) -> (EdjTimeline, Vec<String>) {
    let mut out = tl.clone();
    let mut placed: Vec<(String, EdjItem)> = Vec::new();
    for (tid, item) in clip_buf {
        if out.tracks.get(tid).is_none_or(EdjTrack::is_locked) {
            continue;
        }
        let mut it = item.clone();
        it.rec = (at + it.rec).max(0);
        it.len = it.len.max(1);
        it.handle = None;
        placed.push((tid.clone(), it));
    }
    for (tid, it) in &placed {
        clear_range_on_track(&mut out, tid, it.rec, it.end(), &BTreeSet::new());
    }
    let mut link_map: BTreeMap<String, String> = BTreeMap::new();
    let mut keys = Vec::with_capacity(placed.len());
    for (tid, mut it) in placed {
        let h = out.next_handle();
        it.handle = Some(h.clone());
        if let Some(lk) = &it.link {
            let orig = lk.as_canonical_string();
            let mapped = link_map.entry(orig).or_insert_with(|| format!("l{h}")).clone();
            it.link = Some(EdjLink::Str(mapped));
        }
        keys.push(h);
        if let Some(tr) = out.tracks.get_mut(&tid) {
            tr.items.push(it);
            tr.items.sort_by_key(|i| i.rec);
        }
    }
    out.fix_trans();
    (out, keys)
}

// -------------------------------------------------------------------------------------------------
// Marker commands
// -------------------------------------------------------------------------------------------------

fn marker_at(tl: &EdjTimeline, f: i64) -> Option<usize> {
    tl.markers.iter().position(|m| f >= m.frame && f < m.frame + m.dur.unwrap_or(1).max(1))
}

fn validate_marker_color(color: &str) -> Result<String, String> {
    if let Some((canonical, _)) = MARKER_COLORS.iter().find(|(k, _)| *k == color) {
        return Ok((*canonical).to_string());
    }
    let allowed: Vec<&str> = MARKER_COLORS.iter().map(|(k, _)| *k).collect();
    Err(format!("color is one of {}", allowed.join(", ")))
}

fn exec_marker_cmd(s: &mut RunState, cmd: &NleRunCommand) -> Result<(), String> {
    match cmd.id.as_str() {
        "addMarker" => {
            if marker_at(&s.tl, s.playhead).is_some() {
                return Err("a marker is already at the playhead".to_string());
            }
            let frame = s.playhead.max(0);
            let name = opt_str(&cmd.params, "name")?.map(str::to_string).unwrap_or_else(|| format!("Marker {}", s.tl.markers.len() + 1));
            let color = match opt_str(&cmd.params, "color")? {
                Some(c) => validate_marker_color(c)?,
                None => "Blue".to_string(),
            };
            let note = opt_str(&cmd.params, "note")?.filter(|n| !n.is_empty()).map(str::to_string);
            s.tl.markers.push(EdjMarker { frame, name, color, note, dur: None, extra: BTreeMap::new() });
            s.tl.markers.sort_by_key(|m| m.frame);
        }
        "editMarker" => {
            let idx = marker_at(&s.tl, s.playhead).ok_or_else(|| "no marker at playhead".to_string())?;
            if let Some(name) = opt_str(&cmd.params, "name")? {
                s.tl.markers[idx].name = name.to_string();
            }
            if let Some(c) = opt_str(&cmd.params, "color")? {
                s.tl.markers[idx].color = validate_marker_color(c)?;
            }
            if let Some(note) = opt_str(&cmd.params, "note")? {
                s.tl.markers[idx].note = if note.is_empty() { None } else { Some(note.to_string()) };
            }
            if let Some(frames) = opt_num(&cmd.params, "frames")? {
                let d = frames.round() as i64;
                s.tl.markers[idx].dur = if d > 1 { Some(d) } else { None };
            }
        }
        "deleteMarker" => {
            let idx = marker_at(&s.tl, s.playhead).ok_or_else(|| "no marker at playhead".to_string())?;
            s.tl.markers.remove(idx);
        }
        "prevMarker" => {
            if let Some(f) = s.tl.markers.iter().map(|m| m.frame).filter(|&x| x < s.playhead).max() {
                s.playhead = f;
            }
        }
        "nextMarker" => {
            if let Some(f) = s.tl.markers.iter().map(|m| m.frame).filter(|&x| x > s.playhead).min() {
                s.playhead = f;
            }
        }
        _ => return Err("unknown marker command".to_string()),
    }
    Ok(())
}

// -------------------------------------------------------------------------------------------------
// Transition commands (`trans.ts`)
// -------------------------------------------------------------------------------------------------

fn exec_transition_cmd(s: &mut RunState, cmd: &NleRunCommand) -> Result<(), String> {
    match cmd.id.as_str() {
        "addDissolve" => s.tl = add_trans_at_playhead(&s.tl, &s.sel, s.playhead, TransType::Dissolve),
        "addDipToBlack" => s.tl = add_trans_at_playhead(&s.tl, &s.sel, s.playhead, TransType::DipBlack),
        "addDipToWhite" => s.tl = add_trans_at_playhead(&s.tl, &s.sel, s.playhead, TransType::DipWhite),
        "transition" => exec_edit_transition(s, cmd)?,
        _ => return Err("unknown transition command".to_string()),
    }
    Ok(())
}

fn handles_at_key(tl: &EdjTimeline, key: &str) -> Option<(i64, i64)> {
    let (tid, _) = tl.find_by_key(key)?;
    let tr = tl.tracks.get(tid)?;
    let idx = tr.items.iter().position(|i| i.handle.as_deref() == Some(key))?;
    room_at_in_slice(tl, &tr.items, idx)
}

fn at_cut_group(tl: &EdjTimeline, key: &str) -> Vec<(String, String)> {
    let Some((tid, item)) = tl.find_by_key(key) else { return Vec::new() };
    if tl.tracks.get(tid).is_none_or(EdjTrack::is_locked) {
        return Vec::new();
    }
    let rec = item.rec;
    tl.with_linked(&[key.to_string()])
        .into_iter()
        .filter_map(|k| {
            let (t, i) = tl.find_by_key(&k)?;
            if i.rec == rec && !tl.tracks.get(t).is_some_and(EdjTrack::is_locked) { Some((t.to_string(), k)) } else { None }
        })
        .collect()
}

fn add_transition(tl: &EdjTimeline, key: &str, kind: Option<TransType>, len: i64, at: TransAlign, sound: bool) -> EdjTimeline {
    let group = at_cut_group(tl, key);
    let Some((pre, post)) = handles_at_key(tl, key) else { return tl.clone() };
    if group.is_empty() || trans_max_len(pre, post, at) < 1 {
        return tl.clone();
    }
    let primary_video = is_video_track(&group[0].0);
    let mut out = tl.clone();
    for (tid, k) in group {
        let v = is_video_track(&tid);
        if v != primary_video && !sound {
            continue;
        }
        let t_kind = if v == primary_video {
            kind.unwrap_or(if v { TransType::Dissolve } else { TransType::Crossfade })
        } else if v {
            TransType::Dissolve
        } else {
            TransType::Crossfade
        };
        if let Some(tr) = out.tracks.get_mut(&tid)
            && let Some(it) = tr.items.iter_mut().find(|i| i.handle.as_deref() == Some(k.as_str()))
        {
            it.trans = Some(EdjTransition { kind: t_kind, len, at, extra: BTreeMap::new() });
        }
    }
    out.fix_trans();
    out
}

fn add_trans_at_playhead(tl: &EdjTimeline, sel: &[String], playhead: i64, kind: TransType) -> EdjTimeline {
    let mut on: Vec<String> = Vec::new();
    for k in sel {
        if let Some((tid, _)) = tl.find_by_key(k)
            && !on.iter().any(|t| t == tid)
        {
            on.push(tid.to_string());
        }
    }
    let tracks: Vec<String> = if on.iter().any(|t| is_video_track(t)) {
        on.into_iter().filter(|t| is_video_track(t)).collect()
    } else if !on.is_empty() {
        on
    } else {
        vec!["V1".to_string()]
    };
    let len = tl.fps().round().max(1.0) as i64;
    let mut out = tl.clone();
    for tid in tracks {
        let Some(tr) = tl.tracks.get(&tid) else { continue };
        if tr.is_locked() {
            continue;
        }
        let nearest = tr
            .items
            .iter()
            .filter_map(|i| {
                let k = i.handle.as_deref()?;
                handles_at_key(tl, k)?;
                Some((i.rec.abs_diff(playhead), k.to_string()))
            })
            .min_by_key(|(dist, _)| *dist);
        if let Some((_, k)) = nearest {
            let t_kind = if is_video_track(&tid) { Some(kind) } else { None };
            out = add_transition(&out, &k, t_kind, len, TransAlign::Center, true);
        }
    }
    out
}

fn exec_edit_transition(s: &mut RunState, cmd: &NleRunCommand) -> Result<(), String> {
    let key = s
        .sel
        .first()
        .filter(|k| s.tl.find_by_key(k).is_some_and(|(_, i)| i.trans.is_some()))
        .cloned()
        .ok_or_else(|| "nothing to do it on: pick a clip with a transition".to_string())?;
    let new_type = match opt_str(&cmd.params, "type")? {
        Some(t) => Some(TransType::from_name(t).ok_or_else(|| "type is one of dissolve, dip_black, dip_white, crossfade".to_string())?),
        None => None,
    };
    let new_len = opt_num(&cmd.params, "frames")?.map(|f| (f.round() as i64).max(1));
    let new_at = match opt_str(&cmd.params, "at")? {
        Some(a) => Some(TransAlign::from_name(a).ok_or_else(|| "at is one of center, start, end".to_string())?),
        None => None,
    };
    let sound_opt = opt_num(&cmd.params, "sound")?;

    let group = at_cut_group(&s.tl, &key);
    for (tid, k) in &group {
        if let Some(tr) = s.tl.tracks.get_mut(tid)
            && let Some(it) = tr.items.iter_mut().find(|i| i.handle.as_deref() == Some(k.as_str()))
            && let Some(existing) = &mut it.trans
        {
            if k == &key
                && let Some(nt) = new_type
            {
                existing.kind = nt;
            }
            if let Some(nl) = new_len {
                existing.len = nl;
            }
            if let Some(na) = new_at {
                existing.at = na;
            }
        }
    }
    if sound_opt == Some(1.0)
        && let Some((_, it)) = s.tl.find_by_key(&key)
        && let Some(tr) = it.trans.clone()
    {
        s.tl = add_transition(&s.tl, &key, Some(tr.kind), tr.len, tr.at, true);
    } else if sound_opt == Some(0.0) {
        for (tid, k) in &group {
            if !is_video_track(tid)
                && let Some(tr) = s.tl.tracks.get_mut(tid)
                && let Some(it) = tr.items.iter_mut().find(|i| i.handle.as_deref() == Some(k.as_str()))
            {
                it.trans = None;
            }
        }
    }
    s.tl.fix_trans();
    Ok(())
}

// -------------------------------------------------------------------------------------------------
// Inspector commands (keyframes, camera, burnCaptions)
// -------------------------------------------------------------------------------------------------

fn ease_quintic(u: f64) -> f64 {
    let u = u.clamp(0.0, 1.0);
    if u < 0.5 { 16.0 * u.powi(5) } else { 1.0 - (2.0 - 2.0 * u).powi(5) / 2.0 }
}

fn value_at(tl: &EdjTimeline, it: &EdjItem, prop: KeyProp, f: f64) -> f64 {
    let Some(keys) = it.keys.as_ref().and_then(|m| m.get(&prop)).filter(|v| !v.is_empty()) else {
        return it.prop_value(prop).unwrap_or_else(|| prop.static_default());
    };
    let s = it.in_frame + (f - it.rec as f64) * tl.rate_of(it);
    if s <= keys[0].0 {
        return keys[0].1;
    }
    if let Some(last) = keys.last()
        && s >= last.0
    {
        return last.1;
    }
    for win in keys.windows(2) {
        let (a, b) = (&win[0], &win[1]);
        if s >= a.0 && s <= b.0 {
            if (b.0 - a.0).abs() <= f64::EPSILON {
                return b.1;
            }
            let u = (s - a.0) / (b.0 - a.0);
            let factor = match a.2 {
                KeyEase::Hold => 0.0,
                KeyEase::Linear => u,
                KeyEase::Ease => ease_quintic(u),
            };
            return a.1 + (b.1 - a.1) * factor;
        }
    }
    it.prop_value(prop).unwrap_or_else(|| prop.static_default())
}

fn shot_to_keys(it: &mut EdjItem, rate: f64) {
    if !it.extra.contains_key("zoom_to") {
        return;
    }
    let (u0, u1) =
        it.extra.get("move").and_then(Value::as_array).filter(|a| a.len() >= 2).and_then(|a| Some((a[0].as_f64()?, a[1].as_f64()?))).unwrap_or((0.0, 1.0));
    let how = if it.extra.get("ease").and_then(Value::as_str) == Some("linear") { KeyEase::Linear } else { KeyEase::Ease };
    let len = it.len.max(1) as f64;
    let mut keys = it.keys.clone().unwrap_or_default();

    for (prop, to_key) in [(KeyProp::Zoom, "zoom_to"), (KeyProp::Pan, "pan_to"), (KeyProp::Tilt, "tilt_to")] {
        let a = it.prop_value(prop).unwrap_or_else(|| prop.static_default());
        let Some(b) = it.extra.get(to_key).and_then(Value::as_f64) else { continue };
        if (b - a).abs() < 1e-12 {
            continue;
        }
        if (u1 - u0).abs() < 1e-12 {
            let g = if how == KeyEase::Linear { u0.clamp(0.0, 1.0) } else { ease_quintic(u0) };
            it.set_prop_value(prop, Some(a + (b - a) * g));
        } else {
            let k0 = (-u0 * len) / (u1 - u0);
            let k1 = ((1.0 - u0) * len) / (u1 - u0);
            keys.insert(prop, vec![EdjKey(it.in_frame + k0 * rate, a, how), EdjKey(it.in_frame + k1 * rate, b, how)]);
        }
    }
    for k in ["zoom_to", "pan_to", "tilt_to", "move", "ease"] {
        it.extra.remove(k);
    }
    it.keys = if keys.is_empty() { None } else { Some(keys) };
}

fn set_key_on_clip(tl: &EdjTimeline, key: &str, prop: KeyProp, f: f64, value: Option<f64>, how: Option<KeyEase>) -> EdjTimeline {
    let Some((tid, item)) = tl.find_by_key(key) else { return tl.clone() };
    if tl.tracks.get(tid).is_none_or(EdjTrack::is_locked) {
        return tl.clone();
    }
    let rate = tl.rate_of(item);
    let mut next_item = item.clone();
    shot_to_keys(&mut next_item, rate);
    let s = round3(next_item.in_frame + (f - next_item.rec as f64) * rate);
    let v = value.unwrap_or_else(|| value_at(tl, &next_item, prop, f));
    let mut map = next_item.keys.take().unwrap_or_default();
    let existing = map.remove(&prop).unwrap_or_default();
    let had_ease = existing.iter().find(|k| (k.0 - s).abs() < 1e-3).map(|k| k.2);
    let mut list: Vec<EdjKey> = existing.into_iter().filter(|k| (k.0 - s).abs() >= 1e-3).collect();
    list.push(EdjKey(s, v, how.or(had_ease).unwrap_or(KeyEase::Linear)));
    list.sort_by(|a, b| a.0.total_cmp(&b.0));
    map.insert(prop, list);
    next_item.keys = Some(map);

    let mut out = tl.clone();
    if let Some(tr) = out.tracks.get_mut(tid)
        && let Some(slot) = tr.items.iter_mut().find(|i| i.handle.as_deref() == Some(key))
    {
        *slot = next_item;
    }
    out
}

fn del_key_on_clip(tl: &EdjTimeline, key: &str, prop: KeyProp, f: f64) -> EdjTimeline {
    let Some((tid, item)) = tl.find_by_key(key) else { return tl.clone() };
    if tl.tracks.get(tid).is_none_or(EdjTrack::is_locked) {
        return tl.clone();
    }
    let Some(list) = item.keys.as_ref().and_then(|m| m.get(&prop)) else { return tl.clone() };
    let s = round3(item.in_frame + (f - item.rec as f64) * tl.rate_of(item));
    let Some(gone_idx) = list.iter().position(|k| (k.0 - s).abs() < 1e-3) else { return tl.clone() };
    let gone_val = list[gone_idx].1;
    let mut left = list.clone();
    left.remove(gone_idx);

    let mut out = tl.clone();
    if let Some(tr) = out.tracks.get_mut(tid)
        && let Some(slot) = tr.items.iter_mut().find(|i| i.handle.as_deref() == Some(key))
    {
        let mut map = slot.keys.take().unwrap_or_default();
        if left.is_empty() {
            map.remove(&prop);
            slot.set_prop_value(prop, Some(gone_val));
        } else {
            map.insert(prop, left);
        }
        slot.keys = if map.is_empty() { None } else { Some(map) };
    }
    out
}

fn keys_in_clip(tl: &EdjTimeline, key: &str, prop: KeyProp) -> Vec<f64> {
    let Some((_, it)) = tl.find_by_key(key) else { return Vec::new() };
    let rate = tl.rate_of(it);
    let Some(list) = it.keys.as_ref().and_then(|m| m.get(&prop)) else { return Vec::new() };
    list.iter().map(|k| it.rec as f64 + (k.0 - it.in_frame) / rate).filter(|&f| f >= it.rec as f64 - 1e-6 && f < it.end() as f64 - 1e-6).collect()
}

fn exec_inspector_cmd(s: &mut RunState, cmd: &NleRunCommand) -> Result<(), String> {
    match cmd.id.as_str() {
        "key" => {
            require_picked(s)?;
            let prop_name = req_str(&cmd.params, "prop")?;
            let prop = KeyProp::from_name(prop_name).ok_or_else(|| "prop is one of zoom, pan, tilt, rot, opacity, gain_db".to_string())?;
            let val = opt_num(&cmd.params, "value")?;
            let ease = match opt_str(&cmd.params, "ease")? {
                Some(e) => Some(KeyEase::from_name(e).ok_or_else(|| "ease is one of ease, linear, hold".to_string())?),
                None => None,
            };
            let sel = s.sel.clone();
            for k in &sel {
                s.tl = set_key_on_clip(&s.tl, k, prop, s.playhead as f64, val, ease);
            }
        }
        "deleteKey" => {
            let prop_name = req_str(&cmd.params, "prop")?;
            let prop = KeyProp::from_name(prop_name).ok_or_else(|| "prop is one of zoom, pan, tilt, rot, opacity, gain_db".to_string())?;
            let on_key: Vec<String> =
                s.sel.iter().filter(|k| keys_in_clip(&s.tl, k, prop).iter().any(|&f| (f - s.playhead as f64).abs() < 1e-2)).cloned().collect();
            for k in &on_key {
                s.tl = del_key_on_clip(&s.tl, k, prop, s.playhead as f64);
            }
        }
        "prevKey" | "nextKey" => {
            require_picked(s)?;
            let prop_name = req_str(&cmd.params, "prop")?;
            let prop = KeyProp::from_name(prop_name).ok_or_else(|| "prop is one of zoom, pan, tilt, rot, opacity, gain_db".to_string())?;
            let mut frames: Vec<i64> = s.sel.iter().flat_map(|k| keys_in_clip(&s.tl, k, prop).into_iter().map(|f| f.round() as i64)).collect();
            frames.sort_unstable();
            frames.dedup();
            if cmd.id == "prevKey" {
                if let Some(f) = frames.into_iter().rfind(|&x| x < s.playhead) {
                    s.playhead = f;
                }
            } else if let Some(f) = frames.into_iter().find(|&x| x > s.playhead) {
                s.playhead = f;
            }
        }
        "burnCaptions" => {
            let Some(caps) = &mut s.tl.captions else {
                return Err("nothing to do it on: timeline has no captions".to_string());
            };
            caps.burn = match opt_num(&cmd.params, "on")? {
                Some(v) => v != 0.0,
                None => !caps.burn,
            };
        }
        _ => return Err("unknown inspector command".to_string()),
    }
    Ok(())
}

// -------------------------------------------------------------------------------------------------
// Audio commands (`loudness.ts`: normalize, lowerUnderVoice)
// -------------------------------------------------------------------------------------------------

fn energy_to_lufs(e: f64) -> f64 {
    if e > 0.0 { -0.691 + 10.0 * e.log10() } else { f64::NEG_INFINITY }
}

fn lufs_to_energy(l: f64) -> f64 {
    10.0_f64.powf((l + 0.691) / 10.0)
}

pub fn gated_lufs(blocks: &[f64]) -> Option<f64> {
    let abs_thr = lufs_to_energy(-70.0);
    let (mut e, mut n) = (0.0, 0usize);
    for &b in blocks {
        if b >= abs_thr {
            e += b;
            n += 1;
        }
    }
    if n == 0 {
        return None;
    }
    let rel_thr = lufs_to_energy(energy_to_lufs(e / n as f64) - 10.0);
    let (mut e2, mut n2) = (0.0, 0usize);
    for &b in blocks {
        if b >= abs_thr && b >= rel_thr {
            e2 += b;
            n2 += 1;
        }
    }
    if n2 == 0 { None } else { Some(energy_to_lufs(e2 / n2 as f64)) }
}

fn blocks_in_clip(tl: &EdjTimeline, it: &EdjItem, blocks: &[f64]) -> Vec<f64> {
    let fps = tl.fps();
    let sfps = tl.sources.get(&it.src).and_then(|s| s.fps).filter(|f| *f > 0.0).unwrap_or(fps);
    let from = it.in_frame / sfps;
    let dur = (it.len as f64 * tl.rate_of(it)) / sfps;
    let i0 = ((from * 10.0 - 1e-9).ceil().max(0.0)) as usize;
    let i1_f = ((from + dur - 0.4) * 10.0 + 1e-9).floor();
    if i1_f < 0.0 {
        return Vec::new();
    }
    let i1 = (i1_f as usize).min(blocks.len().saturating_sub(1));
    if i0 > i1 || blocks.is_empty() {
        return Vec::new();
    }
    blocks[i0..=i1].to_vec()
}

fn default_norm_target(track: &str) -> f64 {
    match track {
        "A1" => -15.0,
        "A4" => -30.0,
        _ => -14.0,
    }
}

fn exec_audio_cmd(s: &mut RunState, cmd: &NleRunCommand) -> Result<(), String> {
    match cmd.id.as_str() {
        "normalize" => exec_normalize(s, cmd),
        "lowerUnderVoice" => exec_lower_under_voice(s, cmd),
        _ => Err("unknown audio command".to_string()),
    }
}

fn exec_normalize(s: &mut RunState, cmd: &NleRunCommand) -> Result<(), String> {
    let sound_keys: Vec<(String, String)> = s
        .sel
        .iter()
        .filter_map(|k| {
            let (tid, _) = s.tl.find_by_key(k)?;
            if !is_video_track(tid) { Some((tid.to_string(), k.clone())) } else { None }
        })
        .collect();
    if sound_keys.is_empty() {
        return Err("nothing to do it on: pick sound clips with ref".to_string());
    }
    for (tid, _) in &sound_keys {
        if s.tl.tracks.get(tid).is_some_and(EdjTrack::is_locked) {
            return Err(format!("{tid} is locked"));
        }
    }
    let target = opt_num(&cmd.params, "target")?.unwrap_or_else(|| default_norm_target(&sound_keys[0].0));
    if !(-60.0..=0.0).contains(&target) {
        return Err("target LUFS must be between -60 and 0".to_string());
    }
    let relative = opt_num(&cmd.params, "relative")? == Some(1.0);

    let fps = s.tl.fps();
    let mut clip_lufs: Vec<(String, String, f64)> = Vec::new();
    let mut pooled_blocks: Vec<f64> = Vec::new();

    for (tid, k) in &sound_keys {
        let Some((_, it)) = s.tl.find_by_key(k) else { continue };
        let sk = safe_src_key(&s.tl, &it.src);
        let measured = s
            .audio_ctx
            .measured_blocks
            .get(&it.src)
            .or_else(|| s.audio_ctx.measured_blocks.get(&sk))
            .and_then(|blocks| {
                let sub = blocks_in_clip(&s.tl, it, blocks);
                gated_lufs(&sub).map(|l| (l, sub))
            });
        if let Some((l, sub)) = measured {
            clip_lufs.push((tid.clone(), k.clone(), l));
            pooled_blocks.extend(sub);
        } else if let Some(&l) = s.audio_ctx.source_lufs.get(&it.src).or_else(|| s.audio_ctx.source_lufs.get(&sk))
            && l.is_finite()
        {
            clip_lufs.push((tid.clone(), k.clone(), l));
            let dur_s = (it.len as f64 / fps).max(0.1);
            let weight = (dur_s * 10.0).round().clamp(1.0, 6000.0) as usize;
            let energy = lufs_to_energy(l);
            pooled_blocks.extend(std::iter::repeat_n(energy, weight));
        }
    }

    if clip_lufs.is_empty() {
        return Err("selected sound clips have not been measured for loudness yet".to_string());
    }

    if relative {
        let Some(all_lufs) = gated_lufs(&pooled_blocks) else {
            return Err("selected sound clips are silent".to_string());
        };
        let gain = ((target - all_lufs) * 10.0).round() / 10.0;
        for (tid, k, _) in clip_lufs {
            if let Some(tr) = s.tl.tracks.get_mut(&tid)
                && !tr.is_locked()
                && let Some(it) = tr.items.iter_mut().find(|i| i.handle.as_deref() == Some(k.as_str()))
            {
                it.norm_db = Some(gain);
            }
        }
    } else {
        for (tid, k, l) in clip_lufs {
            let gain = ((target - l) * 10.0).round() / 10.0;
            if let Some(tr) = s.tl.tracks.get_mut(&tid)
                && !tr.is_locked()
                && let Some(it) = tr.items.iter_mut().find(|i| i.handle.as_deref() == Some(k.as_str()))
            {
                it.norm_db = Some(gain);
            }
        }
    }
    Ok(())
}

fn merge_spans(spans: &[(f64, f64)], gap: f64) -> Vec<(f64, f64)> {
    let mut sorted: Vec<(f64, f64)> = spans.iter().copied().filter(|(a, b)| b > a).collect();
    sorted.sort_by(|x, y| x.0.total_cmp(&y.0));
    let mut out: Vec<(f64, f64)> = Vec::new();
    for (a, b) in sorted {
        if let Some(last) = out.last_mut()
            && a <= last.1 + gap
        {
            last.1 = last.1.max(b);
        } else {
            out.push((a, b));
        }
    }
    out
}

fn exec_lower_under_voice(s: &mut RunState, cmd: &NleRunCommand) -> Result<(), String> {
    let track_num = req_num(&cmd.params, "track")?.round() as i64;
    let tid = format!("A{track_num}");
    if tid == "A1" {
        return Err("A1 is the voice: lower another sound track under it".to_string());
    }
    let tr = s.tl.tracks.get(&tid).ok_or_else(|| format!("{tid} has no clips"))?;
    if tr.items.is_empty() {
        return Err(format!("{tid} has no clips"));
    }
    if tr.is_locked() {
        return Err(format!("{tid} is locked"));
    }

    let raw_spans: Vec<(f64, f64)> = if !s.audio_ctx.speech_spans.is_empty() {
        s.audio_ctx.speech_spans.clone()
    } else {
        s.tl.tracks
            .get("A1")
            .filter(|t| t.is_live())
            .into_iter()
            .flat_map(|t| t.items.iter().filter(|i| i.is_enabled()).map(|i| (i.rec as f64, i.end() as f64)))
            .collect()
    };
    if raw_spans.is_empty() {
        return Err("No speech on A1 is known yet".to_string());
    }

    let amount = -opt_num(&cmd.params, "amount")?.unwrap_or(12.0).abs();
    let attack_ms = opt_num(&cmd.params, "attack")?.unwrap_or(150.0);
    let release_ms = opt_num(&cmd.params, "release")?.unwrap_or(400.0);

    let fps = s.tl.fps();
    let att = ((attack_ms / 1000.0) * fps).max(1.0);
    let rel = ((release_ms / 1000.0) * fps).max(1.0);
    let ducks = merge_spans(&raw_spans, att + rel);

    let clip_info: Vec<(String, i64, i64, f64)> =
        s.tl.tracks
            .get(&tid)
            .into_iter()
            .flat_map(|t| t.items.iter())
            .filter_map(|i| Some((i.handle.clone()?, i.rec, i.end(), i.gain_db.unwrap_or(0.0))))
            .collect();

    for (k, rec, end, base) in clip_info {
        if let Some(tr) = s.tl.tracks.get_mut(&tid)
            && let Some(it) = tr.items.iter_mut().find(|i| i.handle.as_deref() == Some(k.as_str()))
            && let Some(map) = &mut it.keys
        {
            map.remove(&KeyProp::GainDb);
            if map.is_empty() {
                it.keys = None;
            }
        }
        for &(a, b) in &ducks {
            if b + rel <= rec as f64 || a - att >= end as f64 {
                continue;
            }
            s.tl = set_key_on_clip(&s.tl, &k, KeyProp::GainDb, a - att, Some(base), None);
            s.tl = set_key_on_clip(&s.tl, &k, KeyProp::GainDb, a, Some(base + amount), None);
            s.tl = set_key_on_clip(&s.tl, &k, KeyProp::GainDb, b, Some(base + amount), None);
            s.tl = set_key_on_clip(&s.tl, &k, KeyProp::GainDb, b + rel, Some(base), None);
        }
    }
    Ok(())
}

// -------------------------------------------------------------------------------------------------
// Media placement, take swap, and direct surgical clip commands
// -------------------------------------------------------------------------------------------------

fn find_source_key(tl: &EdjTimeline, raw: &str) -> Option<String> {
    if tl.sources.contains_key(raw) {
        return Some(raw.to_string());
    }
    tl.sources.iter().find(|(_, src)| src.version_id.as_deref() == Some(raw)).map(|(k, _)| k.clone())
}

fn next_unique_link(tl: &EdjTimeline) -> EdjLink {
    let mut used: BTreeSet<String> = BTreeSet::new();
    for tr in tl.tracks.values() {
        for it in &tr.items {
            if let Some(lk) = &it.link {
                used.insert(lk.as_canonical_string());
            }
        }
    }
    let mut n: u64 = 1;
    loop {
        let cand = format!("L{n}");
        if !used.contains(&cand) {
            return EdjLink::Str(cand);
        }
        n = n.saturating_add(1);
    }
}

fn cover_zoom_for(src: &crate::edj::EdjSource, tl: &EdjTimeline) -> Option<f64> {
    let (sw, sh) = (src.w.filter(|&v| v > 0)? as f64, src.h.filter(|&v| v > 0)? as f64);
    let (tw, th) = (tl.timeline.width.filter(|&v| v > 0)? as f64, tl.timeline.height.filter(|&v| v > 0)? as f64);
    let scale = (tw / sw).min(th / sh);
    let fitted_w = sw * scale;
    let fitted_h = sh * scale;
    if fitted_w <= 0.0 || fitted_h <= 0.0 {
        return None;
    }
    let z = (tw / fitted_w).max(th / fitted_h);
    if z > 1.001 { Some((z * 1e4).ceil() / 1e4) } else { None }
}

fn track_has_overlap(tl: &EdjTimeline, track_id: &str, rec: i64, end: i64) -> bool {
    tl.tracks.get(track_id).is_some_and(|tr| tr.items.iter().any(|it| it.rec < end && it.end() > rec))
}

fn find_free_track(tl: &EdjTimeline, is_video: bool, start_num: u32, rec: i64, end: i64) -> Option<String> {
    let prefix = if is_video { 'V' } else { 'A' };
    for n in start_num..=9 {
        let tid = format!("{prefix}{n}");
        if tl.tracks.get(&tid).is_some_and(EdjTrack::is_locked) {
            continue;
        }
        if !track_has_overlap(tl, &tid, rec, end) {
            return Some(tid);
        }
    }
    None
}

fn ref_of_key(tl: &EdjTimeline, key: &str) -> String {
    if let Some((tid, _)) = tl.find_by_key(key)
        && let Some(tr) = tl.tracks.get(tid)
    {
        let mut items: Vec<&EdjItem> = tr.items.iter().collect();
        items.sort_by_key(|i| i.rec);
        if let Some(pos) = items.iter().position(|i| i.handle.as_deref() == Some(key)) {
            return format!("{tid}:{}", pos + 1);
        }
    }
    key.to_string()
}

/// Core shared helper for `placeClip` and extended `ct.library.insert`.
pub fn place_clip_on_timeline(tl: &mut EdjTimeline, spec: &PlaceClipSpec) -> Result<Vec<String>, String> {
    let src_key = find_source_key(tl, &spec.src).ok_or_else(|| format!("unknown source `{}`", spec.src))?;
    let src = tl.sources.get(&src_key).cloned().ok_or_else(|| format!("unknown source `{}`", spec.src))?;
    let kind = source_kind_label(&src);

    let default_track = if kind == "audio" { "A3" } else { "V2" };
    let req_track = spec.track.as_deref().unwrap_or(default_track);
    let (target_is_video, target_num) = validate_track_id(req_track)?;

    if target_is_video && kind == "audio" {
        return Err(format!("audio-only source `{}` cannot be placed on video track {req_track}", spec.src));
    }
    if !target_is_video && kind == "image" {
        return Err(format!("image source `{}` cannot be placed on audio track {req_track}", spec.src));
    }
    if spec.rec < 0 {
        return Err("at must be >= 0".to_string());
    }
    if !spec.in_frame.is_finite() || spec.in_frame < 0.0 {
        return Err("in must be >= 0".to_string());
    }
    if spec.len < 1 {
        return Err("len must be > 0".to_string());
    }
    if let Some(g) = spec.gain_db
        && (!g.is_finite() || !(-48.0..=24.0).contains(&g))
    {
        return Err("gainDb must be between -48 and 24".to_string());
    }

    let tl_fps = tl.fps();
    let src_fps = src.fps.filter(|f| f.is_finite() && *f > 0.0).unwrap_or(tl_fps);
    let rate = src_fps / tl_fps;
    if let Some(dur) = src.bounded_dur() {
        let need_end = spec.in_frame + (spec.len as f64) * rate;
        if need_end > dur as f64 + 1e-2 {
            let avail_s = round3(((dur as f64 - spec.in_frame).max(0.0)) / src_fps);
            let req_s = round3(spec.len as f64 / tl_fps);
            return Err(format!("source `{}` only has {avail_s}s available from in={}; requested {req_s}s", spec.src, round3(spec.in_frame / src_fps)));
        }
    }

    let include_secondary_audio =
        target_is_video && spec.with_audio.unwrap_or(req_track == "V1") && kind != "image" && spec.has_audio.unwrap_or_else(|| source_has_audio(&src));

    let end = spec.rec.saturating_add(spec.len);

    let (primary_track, audio_track) = match spec.mode {
        PlaceMode::AutoTrack => {
            let p = find_free_track(tl, target_is_video, target_num, spec.rec, end).ok_or_else(|| {
                let kind_lbl = if target_is_video { "V" } else { "A" };
                format!("no free {kind_lbl}{target_num}..{kind_lbl}9 track available at {}s", round3(spec.rec as f64 / tl_fps))
            })?;
            let a = if include_secondary_audio {
                let a_start = track_number(&p).max(1) as u32;
                let a_tid = find_free_track(tl, false, a_start, spec.rec, end)
                    .ok_or_else(|| format!("no free A{a_start}..A9 track available at {}s", round3(spec.rec as f64 / tl_fps)))?;
                Some(a_tid)
            } else {
                None
            };
            (p, a)
        }
        PlaceMode::Overwrite | PlaceMode::Insert => {
            let p = req_track.to_string();
            let a = if include_secondary_audio { Some(format!("A{target_num}")) } else { None };
            (p, a)
        }
    };

    if tl.tracks.get(&primary_track).is_some_and(EdjTrack::is_locked) {
        return Err(format!("{primary_track} is locked"));
    }
    if let Some(at) = &audio_track
        && tl.tracks.get(at).is_some_and(EdjTrack::is_locked)
    {
        return Err(format!("{at} is locked"));
    }

    match spec.mode {
        PlaceMode::Overwrite => {
            let keep = BTreeSet::new();
            clear_range_on_track(tl, &primary_track, spec.rec, end, &keep);
            if let Some(at) = &audio_track {
                clear_range_on_track(tl, at, spec.rec, end, &keep);
            }
        }
        PlaceMode::Insert => {
            // Split any unlocked clips straddling spec.rec before rippling forward.
            *tl = blade_tl(tl, spec.rec, None);
            ripple_tracks(tl, spec.rec, spec.len, &BTreeSet::new(), false);
        }
        PlaceMode::AutoTrack => {}
    }

    let link = audio_track.as_ref().map(|_| next_unique_link(tl));
    let mut keys = Vec::new();

    let primary_key = tl.next_handle();
    let mut primary_item = EdjItem::new(src_key.clone(), spec.rec, spec.len, spec.in_frame);
    primary_item.link = link.clone();
    primary_item.handle = Some(primary_key.clone());
    if !target_is_video {
        if let Some(g) = spec.gain_db
            && g.abs() > 1e-6
        {
            primary_item.gain_db = Some(round3(g));
        }
    } else if spec.cover_zoom
        && let Some(z) = cover_zoom_for(&src, tl)
    {
        primary_item.zoom = Some(z);
        primary_item.extra.insert("cover_zoom".to_string(), Value::Bool(true));
    }
    {
        let tr = tl.tracks.entry(primary_track).or_default();
        tr.items.push(primary_item);
        tr.items.sort_by_key(|i| i.rec);
    }
    keys.push(primary_key);

    if let Some(at) = audio_track {
        let audio_key = tl.next_handle();
        let mut audio_item = EdjItem::new(src_key, spec.rec, spec.len, spec.in_frame);
        audio_item.link = link;
        audio_item.handle = Some(audio_key.clone());
        if let Some(g) = spec.gain_db
            && g.abs() > 1e-6
        {
            audio_item.gain_db = Some(round3(g));
        }
        let tr = tl.tracks.entry(at).or_default();
        tr.items.push(audio_item);
        tr.items.sort_by_key(|i| i.rec);
        keys.push(audio_key);
    }

    tl.fix_trans();
    Ok(keys)
}

fn exec_surgical_cmd(s: &mut RunState, cmd: &NleRunCommand) -> Result<(), String> {
    match cmd.id.as_str() {
        "placeClip" => exec_place_clip(s, cmd),
        "swapTake" => exec_swap_take(s, cmd),
        "trimClip" => exec_trim_clip(s, cmd),
        "slipClip" => exec_slip_clip(s, cmd),
        "moveClip" => exec_move_clip(s, cmd),
        "setSpeed" => exec_set_speed(s, cmd),
        "setAudio" => exec_set_audio(s, cmd),
        "setFraming" => exec_set_framing(s, cmd),
        _ => Err("unknown command".to_string()),
    }
}

fn exec_place_clip(s: &mut RunState, cmd: &NleRunCommand) -> Result<(), String> {
    let raw_src = req_str(&cmd.params, "src")?;
    let src_key = find_source_key(&s.tl, raw_src).ok_or_else(|| format!("unknown source `{raw_src}`"))?;
    let src = s.tl.sources.get(&src_key).cloned().ok_or_else(|| format!("unknown source `{raw_src}`"))?;

    let tl_fps = s.tl.fps();
    let src_fps = src.fps.filter(|f| f.is_finite() && *f > 0.0).unwrap_or(tl_fps);

    let at_s = opt_num(&cmd.params, "at")?;
    let rec = match at_s {
        Some(sec) => {
            if sec < 0.0 {
                return Err("at must be >= 0".to_string());
            }
            sec_to_frames(sec, tl_fps, "at")?
        }
        None => s.playhead.max(0),
    };

    let in_s = opt_num(&cmd.params, "in")?.unwrap_or(0.0);
    if in_s < 0.0 {
        return Err("in must be >= 0".to_string());
    }
    let in_frame = in_s * src_fps;
    if !in_frame.is_finite() || in_frame.abs() > MAX_TIMELINE_FRAMES_F64 {
        return Err("in is out of range".to_string());
    }

    let len = match opt_num(&cmd.params, "len")? {
        Some(sec) => {
            if sec <= 0.0 {
                return Err("len must be > 0".to_string());
            }
            sec_to_frames(sec, tl_fps, "len")?.max(1)
        }
        None => {
            if let Some(dur) = src.bounded_dur() {
                let rem_s = ((dur as f64 - in_frame).max(0.0)) / src_fps;
                if rem_s <= 0.0 {
                    return Err(format!("in={in_s}s is past the end of `{raw_src}`"));
                }
                sec_to_frames(rem_s, tl_fps, "len")?.max(1)
            } else {
                sec_to_frames(5.0, tl_fps, "len")?.max(1)
            }
        }
    };

    let mode = match opt_str(&cmd.params, "mode")? {
        None | Some("overwrite") => PlaceMode::Overwrite,
        Some("insert") => PlaceMode::Insert,
        Some("auto_track") => PlaceMode::AutoTrack,
        Some(other) => return Err(format!("invalid mode `{other}`: expected overwrite, insert, or auto_track")),
    };

    let track = opt_str(&cmd.params, "track")?.map(str::to_string);
    let with_audio = opt_bool(&cmd.params, "withAudio")?;
    let gain_db = opt_num(&cmd.params, "gainDb")?;
    let cover_zoom = opt_bool(&cmd.params, "coverZoom")?.unwrap_or(false);

    let spec = PlaceClipSpec { src: src_key, track, rec, in_frame, len, mode, with_audio, has_audio: None, gain_db, cover_zoom };
    let mut next = s.tl.clone();
    let keys = place_clip_on_timeline(&mut next, &spec)?;
    s.tl = next;
    s.sel = keys;
    Ok(())
}

fn exec_swap_take(s: &mut RunState, cmd: &NleRunCommand) -> Result<(), String> {
    require_picked(s)?;
    if s.sel.len() != 1 {
        return Err("swapTake targets a single V1 clip ref".to_string());
    }
    let v1_key = s.sel[0].clone();
    let (tid, v1_old) = s.tl.find_by_key(&v1_key).map(|(t, i)| (t.to_string(), i.clone())).ok_or_else(|| "target clip not found".to_string())?;
    if tid != "V1" {
        return Err(format!("swapTake only works on V1 clips (got {tid})"));
    }
    if s.tl.tracks.get("V1").is_some_and(EdjTrack::is_locked) {
        return Err("V1 is locked".to_string());
    }
    if s.tl.tracks.get("A1").is_some_and(EdjTrack::is_locked) {
        return Err("A1 is locked".to_string());
    }

    let mut a1_old: Option<EdjItem> = None;
    if let Some(link) = &v1_old.link {
        let link_str = link.as_canonical_string();
        let linked_a1: Vec<&EdjItem> =
            s.tl.tracks
                .get("A1")
                .into_iter()
                .flat_map(|t| t.items.iter())
                .filter(|i| i.link.as_ref().map(EdjLink::as_canonical_string).as_deref() == Some(link_str.as_str()))
                .collect();
        if linked_a1.len() > 1 {
            return Err("cannot swapTake: V1 clip has split/multiple linked A1 voice clips".to_string());
        }
        if let Some(&a1) = linked_a1.first() {
            if a1.rec != v1_old.rec || a1.len != v1_old.len {
                return Err("cannot swapTake: linked A1 voice is offset (L/J-cut); trim flush first".to_string());
            }
            a1_old = Some(a1.clone());
        }
    }

    let raw_src = req_str(&cmd.params, "src")?;
    let src_key = find_source_key(&s.tl, raw_src).ok_or_else(|| format!("unknown source `{raw_src}`"))?;
    let src = s.tl.sources.get(&src_key).cloned().ok_or_else(|| format!("unknown source `{raw_src}`"))?;
    if source_kind_label(&src) == "audio" {
        return Err(format!("audio-only source `{raw_src}` cannot replace a V1 video clip"));
    }

    let tl_fps = s.tl.fps();
    let src_fps = src.fps.filter(|f| f.is_finite() && *f > 0.0).unwrap_or(tl_fps);
    let rate = src_fps / tl_fps;

    let mut segments: Vec<(f64, i64)> = Vec::new();
    if let Some(cuts_val) = cmd.params.get("cuts").filter(|v| !v.is_null()) {
        let arr = cuts_val.as_array().filter(|a| !a.is_empty()).ok_or_else(|| "cuts must be a non-empty array of [start_s, end_s] pairs".to_string())?;
        for pair in arr {
            let p = pair.as_array().filter(|a| a.len() == 2).ok_or_else(|| "each cut must be [start_s, end_s]".to_string())?;
            let a = p[0].as_f64().filter(|n| n.is_finite() && *n >= 0.0).ok_or_else(|| "cut start_s must be a non-negative number".to_string())?;
            let b = p[1].as_f64().filter(|n| n.is_finite() && *n > a).ok_or_else(|| "cut end_s must be greater than start_s".to_string())?;
            let seg_in = a * src_fps;
            let seg_len = sec_to_frames(b - a, tl_fps, "cuts")?.max(1);
            segments.push((seg_in, seg_len));
        }
    } else {
        let in_s = opt_num(&cmd.params, "in")?.unwrap_or(0.0);
        if in_s < 0.0 {
            return Err("in must be >= 0".to_string());
        }
        let len_s = req_num(&cmd.params, "len")?;
        if len_s <= 0.0 {
            return Err("len must be > 0".to_string());
        }
        segments.push((in_s * src_fps, sec_to_frames(len_s, tl_fps, "len")?.max(1)));
    }

    if let Some(dur) = src.bounded_dur() {
        for &(seg_in, seg_len) in &segments {
            if seg_in + (seg_len as f64) * rate > dur as f64 + 1e-2 {
                return Err(format!("swapTake range exceeds source `{raw_src}` duration ({}s)", round3(dur as f64 / src_fps)));
            }
        }
    }

    let old_rec = v1_old.rec;
    let old_len = v1_old.len;
    let old_end = v1_old.end();
    let new_total_len: i64 = segments.iter().fold(0i64, |acc, (_, l)| acc.saturating_add(*l));
    let delta = new_total_len.saturating_sub(old_len);

    let mut out = s.tl.clone();
    let a1_old_key = a1_old.as_ref().and_then(|a| a.handle.clone());
    if let Some(v1) = out.tracks.get_mut("V1") {
        v1.items.retain(|i| i.handle.as_deref() != Some(v1_key.as_str()));
    }
    if let Some(ref ak) = a1_old_key
        && let Some(a1) = out.tracks.get_mut("A1")
    {
        a1.items.retain(|i| i.handle.as_deref() != Some(ak.as_str()));
    }

    if delta > 0 {
        ripple_tracks(&mut out, old_end, delta, &BTreeSet::new(), false);
    }

    let include_a1 = a1_old.is_some() && source_has_audio(&src);
    let mut cursor = old_rec;
    let mut new_v1_keys = Vec::with_capacity(segments.len());
    let mut inserted_keys: BTreeSet<String> = BTreeSet::new();

    for (seg_in, seg_len) in segments {
        let link = include_a1.then(|| next_unique_link(&out));
        let vk = out.next_handle();
        let mut v_item = EdjItem::new(src_key.clone(), cursor, seg_len, seg_in);
        v_item.link = link.clone();
        v_item.handle = Some(vk.clone());
        // Preserve existing non-default V1 framing.
        v_item.zoom = v1_old.zoom;
        v_item.pan = v1_old.pan;
        v_item.tilt = v1_old.tilt;
        v_item.rot = v1_old.rot;
        v_item.opacity = v1_old.opacity;
        out.tracks.entry("V1".to_string()).or_default().items.push(v_item);
        inserted_keys.insert(vk.clone());
        new_v1_keys.push(vk);

        if include_a1 {
            let ak = out.next_handle();
            let mut a_item = EdjItem::new(src_key.clone(), cursor, seg_len, seg_in);
            a_item.link = link;
            a_item.handle = Some(ak.clone());
            if let Some(ref old_a) = a1_old {
                a_item.gain_db = old_a.gain_db;
                a_item.norm_db = old_a.norm_db;
            }
            out.tracks.entry("A1".to_string()).or_default().items.push(a_item);
            inserted_keys.insert(ak);
        }
        cursor = cursor.saturating_add(seg_len);
    }

    if delta < 0 {
        ripple_negative_per_track(&mut out, old_end, delta, old_rec.saturating_add(new_total_len), &inserted_keys);
    }

    for tr in out.tracks.values_mut() {
        tr.items.sort_by_key(|i| i.rec);
    }
    out.fix_trans();
    s.tl = out;
    s.sel = new_v1_keys;
    Ok(())
}

fn flush_linked_group(tl: &EdjTimeline, key: &str) -> Vec<(String, String)> {
    let Some((tid, base)) = tl.find_by_key(key) else {
        return Vec::new();
    };
    let mut out = vec![(tid.to_string(), key.to_string())];
    if let Some(link) = &base.link {
        let ls = link.as_canonical_string();
        for (t, tr) in &tl.tracks {
            for it in &tr.items {
                if it.handle.as_deref() != Some(key)
                    && it.link.as_ref().map(EdjLink::as_canonical_string).as_deref() == Some(ls.as_str())
                    && it.rec == base.rec
                    && it.len == base.len
                    && let Some(h) = &it.handle
                {
                    out.push((t.clone(), h.clone()));
                }
            }
        }
    }
    out
}

fn exec_trim_clip(s: &mut RunState, cmd: &NleRunCommand) -> Result<(), String> {
    require_picked(s)?;
    if s.sel.len() != 1 {
        return Err("trimClip targets one clip at a time".to_string());
    }
    let key = s.sel[0].clone();
    let ref_lbl = ref_of_key(&s.tl, &key);
    let (tid, item) = s.tl.find_by_key(&key).map(|(t, i)| (t.to_string(), i.clone())).ok_or_else(|| "target clip not found".to_string())?;

    let head_s = opt_num(&cmd.params, "head")?;
    let tail_s = opt_num(&cmd.params, "tail")?;
    if head_s.is_none() && tail_s.is_none() {
        return Err("trimClip needs head and/or tail (seconds)".to_string());
    }
    let ripple = opt_bool(&cmd.params, "ripple")?.unwrap_or(tid == "V1");

    let group = flush_linked_group(&s.tl, &key);
    for (gt, _) in &group {
        if s.tl.tracks.get(gt).is_some_and(EdjTrack::is_locked) {
            return Err(format!("{gt} is locked"));
        }
    }

    let fps = s.tl.fps();
    let head_f = match head_s {
        Some(v) => sec_to_frames(v, fps, "head")?,
        None => 0,
    };
    let tail_f = match tail_s {
        Some(v) => sec_to_frames(v, fps, "tail")?,
        None => 0,
    };

    let delta = head_f.saturating_add(tail_f);
    let new_len = item.len.saturating_add(delta);
    if new_len < 1 {
        return Err(format!("{ref_lbl} cannot be trimmed to <= 0s (current length {}s)", round3(item.len as f64 / fps)));
    }

    for (_, gk) in &group {
        if let Some((_, git)) = s.tl.find_by_key(gk) {
            let (before_f, after_f) = clip_headroom_frames(&s.tl, git);
            if head_f > before_f {
                return Err(format!("{ref_lbl} only has {}s of head headroom; requested +{}s", round3(before_f as f64 / fps), round3(head_f as f64 / fps)));
            }
            if let Some(af) = after_f
                && tail_f > af
            {
                return Err(format!("{ref_lbl} only has {}s of tail headroom; requested +{}s", round3(af as f64 / fps), round3(tail_f as f64 / fps)));
            }
        }
    }

    let group_keys: BTreeSet<String> = group.iter().map(|(_, k)| k.clone()).collect();
    let old_rec = item.rec;
    let old_end = item.end();

    if !ripple {
        let new_rec = old_rec.saturating_sub(head_f);
        if new_rec < 0 {
            return Err(format!("{ref_lbl} cannot extend head before 0s"));
        }
        let new_end = new_rec.saturating_add(new_len);
        for (gt, _) in &group {
            if let Some(tr) = s.tl.tracks.get(gt) {
                for other in &tr.items {
                    if other.handle.as_ref().is_some_and(|h| group_keys.contains(h)) {
                        continue;
                    }
                    if other.rec < new_end && other.end() > new_rec {
                        return Err(format!("{ref_lbl} trim would overlap neighboring clip on {gt}"));
                    }
                }
            }
        }
    }

    let mut out = s.tl.clone();

    if ripple && delta > 0 {
        ripple_tracks(&mut out, old_end, delta, &group_keys, false);
    }

    for (gt, gk) in &group {
        let rate = out.find_by_key(gk).map(|(_, i)| out.rate_of(i)).unwrap_or(1.0);
        if let Some(tr) = out.tracks.get_mut(gt)
            && let Some(it) = tr.items.iter_mut().find(|i| i.handle.as_deref() == Some(gk.as_str()))
        {
            if !ripple {
                it.rec = it.rec.saturating_sub(head_f);
            }
            it.len = new_len;
            it.in_frame = (it.in_frame - (head_f as f64) * rate).max(0.0);
        }
    }

    if ripple && delta < 0 {
        ripple_negative_per_track(&mut out, old_end, delta, old_rec.saturating_add(new_len), &group_keys);
    }

    for tr in out.tracks.values_mut() {
        tr.items.sort_by_key(|i| i.rec);
    }
    out.fix_trans();
    s.tl = out;
    Ok(())
}

fn exec_slip_clip(s: &mut RunState, cmd: &NleRunCommand) -> Result<(), String> {
    require_picked(s)?;
    let delta_s = req_num(&cmd.params, "delta")?;
    let all = s.tl.with_linked(&s.sel);
    if locked_any(&s.tl, &all) {
        return Err("target clip is on a locked track".to_string());
    }

    let fps = s.tl.fps();
    let delta_tl = sec_to_frames(delta_s, fps, "delta")?;
    let mut updates: Vec<(String, String, f64)> = Vec::new();

    for k in &all {
        let Some((tid, it)) = s.tl.find_by_key(k) else { continue };
        let ref_lbl = ref_of_key(&s.tl, k);
        let rate = s.tl.rate_of(it);
        let new_in = it.in_frame + (delta_tl as f64) * rate;
        if new_in < -1e-3 {
            let (before_f, _) = clip_headroom_frames(&s.tl, it);
            return Err(format!("{ref_lbl} only has {}s of head headroom; cannot slip by {}s", round3(before_f as f64 / fps), round3(delta_s)));
        }
        if it.freeze != Some(true)
            && let Some(dur) = s.tl.sources.get(&it.src).and_then(|src| src.bounded_dur())
            && new_in + (it.len as f64) * rate > dur as f64 + 1e-2
        {
            let (_, after_f) = clip_headroom_frames(&s.tl, it);
            let avail = after_f.map(|f| round3(f as f64 / fps)).unwrap_or(0.0);
            return Err(format!("{ref_lbl} only has {avail}s of tail headroom; cannot slip by +{}s", round3(delta_s)));
        }
        updates.push((tid.to_string(), k.clone(), new_in.max(0.0)));
    }

    for (tid, k, new_in) in updates {
        if let Some(tr) = s.tl.tracks.get_mut(&tid)
            && let Some(it) = tr.items.iter_mut().find(|i| i.handle.as_deref() == Some(k.as_str()))
        {
            it.in_frame = new_in;
        }
    }
    s.tl.fix_trans();
    Ok(())
}

fn exec_move_clip(s: &mut RunState, cmd: &NleRunCommand) -> Result<(), String> {
    require_picked(s)?;
    if s.sel.len() != 1 {
        return Err("moveClip targets one clip at a time".to_string());
    }
    let at_s = opt_num(&cmd.params, "at")?;
    let delta_s = opt_num(&cmd.params, "delta")?;
    let target_track = opt_str(&cmd.params, "track")?.map(str::to_string);
    if at_s.is_none() && delta_s.is_none() && target_track.is_none() {
        return Err("moveClip needs at, delta, or track".to_string());
    }
    if let Some(a) = at_s
        && a < 0.0
    {
        return Err("at must be >= 0".to_string());
    }

    let key = s.sel[0].clone();
    let (src_tid, item) = s.tl.find_by_key(&key).map(|(t, i)| (t.to_string(), i.clone())).ok_or_else(|| "target clip not found".to_string())?;
    let src_is_video = is_video_track(&src_tid);
    let src_num = track_number(&src_tid);
    if src_num <= 1 {
        return Err(format!("moveClip is for overlay clips (V2..V9, A2..A9), not {src_tid}"));
    }
    if s.tl.tracks.get(&src_tid).is_some_and(EdjTrack::is_locked) {
        return Err(format!("{src_tid} is locked"));
    }

    let dest_tid = match target_track {
        Some(t) => {
            let (dest_is_video, dest_num) = validate_track_id(&t)?;
            if dest_is_video != src_is_video {
                return Err(format!("cannot move {src_tid} clip to track {t}"));
            }
            if dest_num <= 1 {
                return Err(format!("cannot move overlay clip onto {t}; use V2..V9 or A2..A9"));
            }
            t
        }
        None => src_tid.clone(),
    };
    if s.tl.tracks.get(&dest_tid).is_some_and(EdjTrack::is_locked) {
        return Err(format!("{dest_tid} is locked"));
    }

    let fps = s.tl.fps();
    let new_rec = if let Some(a) = at_s {
        sec_to_frames(a, fps, "at")?
    } else if let Some(d) = delta_s {
        item.rec.saturating_add(sec_to_frames(d, fps, "delta")?).max(0)
    } else {
        item.rec
    };
    let frame_delta = new_rec.saturating_sub(item.rec);

    // Move linked overlay partners (track_no > 1) by the same time delta to preserve A/V sync.
    let mut linked_partners: Vec<(String, String, EdjItem)> = Vec::new();
    if frame_delta != 0 || dest_tid != src_tid {
        for lk in s.tl.with_linked(std::slice::from_ref(&key)) {
            if lk == key {
                continue;
            }
            let Some((lt, lit)) = s.tl.find_by_key(&lk) else { continue };
            if track_number(lt) <= 1 {
                return Err(format!("cannot move overlay clip linked to main track {lt}"));
            }
            if lt == dest_tid && lt != src_tid {
                return Err(format!("cannot move clip onto {dest_tid} with linked partner on {lt}"));
            }
            if frame_delta != 0 {
                if s.tl.tracks.get(lt).is_some_and(EdjTrack::is_locked) {
                    return Err(format!("linked track {lt} is locked"));
                }
                if lit.rec.saturating_add(frame_delta) < 0 {
                    return Err(format!("linked clip on {lt} cannot move before 0s"));
                }
                linked_partners.push((lt.to_string(), lk, lit.clone()));
            }
        }
    }

    let mut out = s.tl.clone();
    let mut keep = BTreeSet::from([key.clone()]);
    for (_, lk, _) in &linked_partners {
        keep.insert(lk.clone());
    }

    let mut moved = item;
    moved.rec = new_rec;
    if let Some(tr) = out.tracks.get_mut(&src_tid) {
        tr.items.retain(|i| i.handle.as_deref() != Some(key.as_str()));
    }
    clear_range_on_track(&mut out, &dest_tid, moved.rec, moved.end(), &keep);
    {
        let tr = out.tracks.entry(dest_tid).or_default();
        tr.items.push(moved);
        tr.items.sort_by_key(|i| i.rec);
    }

    for (lt, lk, mut partner) in linked_partners {
        partner.rec = partner.rec.saturating_add(frame_delta).max(0);
        if let Some(tr) = out.tracks.get_mut(&lt) {
            tr.items.retain(|i| i.handle.as_deref() != Some(lk.as_str()));
        }
        clear_range_on_track(&mut out, &lt, partner.rec, partner.end(), &keep);
        let tr = out.tracks.entry(lt).or_default();
        tr.items.push(partner);
        tr.items.sort_by_key(|i| i.rec);
    }

    out.fix_trans();
    s.tl = out;
    Ok(())
}

fn exec_set_speed(s: &mut RunState, cmd: &NleRunCommand) -> Result<(), String> {
    require_picked(s)?;
    if s.sel.len() != 1 {
        return Err("setSpeed targets one clip at a time".to_string());
    }
    let new_speed = req_num(&cmd.params, "speed")?;
    if !(0.25..=4.0).contains(&new_speed) {
        return Err("speed must be between 0.25 and 4.0".to_string());
    }
    let eff_speed = if (new_speed - 1.0).abs() < 1e-6 { 1.0 } else { round3(new_speed) };

    let key = s.sel[0].clone();
    let (tid, item) = s.tl.find_by_key(&key).map(|(t, i)| (t.to_string(), i.clone())).ok_or_else(|| "target clip not found".to_string())?;
    let ripple = opt_bool(&cmd.params, "ripple")?.unwrap_or(tid == "V1");

    let group = flush_linked_group(&s.tl, &key);
    for (gt, gk) in &group {
        if s.tl.tracks.get(gt).is_some_and(EdjTrack::is_locked) {
            return Err(format!("{gt} is locked"));
        }
        if let Some((_, git)) = s.tl.find_by_key(gk)
            && git.freeze == Some(true)
        {
            return Err("cannot change speed on a freeze-frame clip".to_string());
        }
    }

    let old_speed = item.speed.filter(|v| v.is_finite() && *v > 0.0).unwrap_or(1.0);
    let old_len = item.len;
    let old_rec = item.rec;
    let old_end = item.end();
    let mut new_len = frames_to_i64((old_len as f64) * old_speed / eff_speed, "speed")?.max(1);

    let tl_fps = s.tl.fps();
    for (_, gk) in &group {
        if let Some((_, git)) = s.tl.find_by_key(gk)
            && let Some(src) = s.tl.sources.get(&git.src)
            && let Some(dur) = src.bounded_dur()
        {
            let src_fps = src.fps.filter(|f| f.is_finite() && *f > 0.0).unwrap_or(tl_fps);
            let new_rate = (src_fps / tl_fps) * eff_speed;
            if git.in_frame + ((new_len as f64) * new_rate - 1e-6).ceil() > dur as f64 {
                let max_len = ((dur as f64 - git.in_frame) / new_rate + 1e-6).floor() as i64;
                if max_len >= 1 && new_len.saturating_sub(max_len) <= 1 {
                    new_len = max_len;
                } else {
                    return Err(format!("speed {eff_speed}x exceeds source `{}` duration", git.src));
                }
            }
        }
    }

    let delta = new_len.saturating_sub(old_len);
    let group_keys: BTreeSet<String> = group.iter().map(|(_, k)| k.clone()).collect();

    let mut out = s.tl.clone();
    if ripple && delta > 0 {
        ripple_tracks(&mut out, old_end, delta, &group_keys, false);
    }

    let speed_field = (eff_speed != 1.0).then_some(eff_speed);

    for (gt, gk) in &group {
        if let Some(tr) = out.tracks.get_mut(gt)
            && let Some(it) = tr.items.iter_mut().find(|i| i.handle.as_deref() == Some(gk.as_str()))
        {
            it.speed = speed_field;
            it.len = new_len;
        }
    }

    if ripple && delta < 0 {
        ripple_negative_per_track(&mut out, old_end, delta, old_rec.saturating_add(new_len), &group_keys);
    } else if !ripple && delta > 0 {
        for (gt, _) in &group {
            clear_range_on_track(&mut out, gt, old_end, old_rec.saturating_add(new_len), &group_keys);
        }
    }

    for tr in out.tracks.values_mut() {
        tr.items.sort_by_key(|i| i.rec);
    }
    out.fix_trans();
    s.tl = out;
    Ok(())
}

fn exec_set_audio(s: &mut RunState, cmd: &NleRunCommand) -> Result<(), String> {
    require_picked(s)?;
    let gain_db = opt_num(&cmd.params, "gainDb")?;
    let fade_in = opt_num(&cmd.params, "fadeIn")?;
    let fade_out = opt_num(&cmd.params, "fadeOut")?;
    let muted = opt_bool(&cmd.params, "muted")?;
    if gain_db.is_none() && fade_in.is_none() && fade_out.is_none() && muted.is_none() {
        return Err("setAudio needs gainDb, fadeIn, fadeOut, or muted".to_string());
    }
    if let Some(g) = gain_db
        && !(-48.0..=24.0).contains(&g)
    {
        return Err("gainDb must be between -48 and 24".to_string());
    }
    if let Some(fi) = fade_in
        && !(0.0..=10.0).contains(&fi)
    {
        return Err("fadeIn must be between 0 and 10 seconds".to_string());
    }
    if let Some(fo) = fade_out
        && !(0.0..=10.0).contains(&fo)
    {
        return Err("fadeOut must be between 0 and 10 seconds".to_string());
    }

    // Target audio clips directly, or fall back to linked audio clips if V* refs were passed.
    let mut targets: Vec<(String, String)> = Vec::new();
    for k in &s.sel {
        if let Some((tid, _)) = s.tl.find_by_key(k) {
            if !is_video_track(tid) {
                targets.push((tid.to_string(), k.clone()));
            } else {
                for lk in s.tl.with_linked(std::slice::from_ref(k)) {
                    if let Some((lt, _)) = s.tl.find_by_key(&lk)
                        && !is_video_track(lt)
                        && !targets.iter().any(|(_, ek)| ek == &lk)
                    {
                        targets.push((lt.to_string(), lk));
                    }
                }
            }
        }
    }
    if targets.is_empty() {
        return Err("setAudio requires an audio clip (e.g. A1:1, A2:1)".to_string());
    }
    for (tid, _) in &targets {
        if s.tl.tracks.get(tid).is_some_and(EdjTrack::is_locked) {
            return Err(format!("{tid} is locked"));
        }
    }

    let fps = s.tl.fps();
    for (tid, k) in targets {
        if let Some(tr) = s.tl.tracks.get_mut(&tid)
            && let Some(it) = tr.items.iter_mut().find(|i| i.handle.as_deref() == Some(k.as_str()))
        {
            if let Some(g) = gain_db {
                it.gain_db = if g.abs() < 1e-6 { None } else { Some(round3(g)) };
            }
            if let Some(fi) = fade_in {
                let f = sec_to_frames(fi, fps, "fadeIn")?.max(0);
                it.fade_in = if f > 0 { Some(f.min(it.len)) } else { None };
            }
            if let Some(fo) = fade_out {
                let f = sec_to_frames(fo, fps, "fadeOut")?.max(0);
                let max_fo = it.len.saturating_sub(it.fade_in.unwrap_or(0));
                it.fade_out = if f > 0 && max_fo > 0 { Some(f.min(max_fo)) } else { None };
            }
            if let Some(m) = muted {
                it.enabled = if m { Some(false) } else { None };
            }
        }
    }
    Ok(())
}

fn exec_set_framing(s: &mut RunState, cmd: &NleRunCommand) -> Result<(), String> {
    require_picked(s)?;
    let zoom = opt_num(&cmd.params, "zoom")?;
    let pan = opt_num(&cmd.params, "pan")?;
    let tilt = opt_num(&cmd.params, "tilt")?;
    if zoom.is_none() && pan.is_none() && tilt.is_none() {
        return Err("setFraming needs zoom, pan, or tilt".to_string());
    }
    if let Some(z) = zoom
        && !(1.0..=4.0).contains(&z)
    {
        return Err("zoom must be between 1.0 and 4.0".to_string());
    }
    if let Some(p) = pan
        && !(-10_000.0..=10_000.0).contains(&p)
    {
        return Err("pan must be between -10000 and 10000".to_string());
    }
    if let Some(t) = tilt
        && !(-10_000.0..=10_000.0).contains(&t)
    {
        return Err("tilt must be between -10000 and 10000".to_string());
    }

    let mut targets: Vec<(String, String)> = Vec::new();
    for k in &s.sel {
        if let Some((tid, _)) = s.tl.find_by_key(k) {
            if !is_video_track(tid) {
                return Err(format!("setFraming only applies to video clips (got {tid})"));
            }
            if s.tl.tracks.get(tid).is_some_and(EdjTrack::is_locked) {
                return Err(format!("{tid} is locked"));
            }
            targets.push((tid.to_string(), k.clone()));
        }
    }
    if targets.is_empty() {
        return Err("setFraming requires a video clip".to_string());
    }

    for (tid, k) in targets {
        if let Some(tr) = s.tl.tracks.get_mut(&tid)
            && let Some(it) = tr.items.iter_mut().find(|i| i.handle.as_deref() == Some(k.as_str()))
        {
            if let Some(z) = zoom {
                it.zoom = if (z - 1.0).abs() < 1e-6 { None } else { Some(round3(z)) };
            }
            if let Some(p) = pan {
                it.pan = if p.abs() < 1e-6 { None } else { Some(round3(p)) };
            }
            if let Some(t) = tilt {
                it.tilt = if t.abs() < 1e-6 { None } else { Some(round3(t)) };
            }
        }
    }
    Ok(())
}
