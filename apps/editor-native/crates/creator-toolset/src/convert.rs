//! Lossless bidirectional translator between Creator Toolset [`EdjTimeline`] and FilmCraft
//! [`Project`].
//!
//! All Creator Toolset–specific fields that FilmCraft does not natively model (camera log/LUT
//! metadata, Design frame sources, ASC CDL grades, fades, processing overrides, shot-list ops,
//! unknown `extra` keys) are preserved in `ProjectItem.metadata` sidecars while every edit made in
//! FilmCraft (moves, trims, splits, duplicates, deletions, newly added clips/tracks, speed,
//! gain, enable/disable, links, transitions, markers, Motion/Opacity changes) is faithfully
//! reflected back into the exported [`EdjTimeline`].

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use filmcraft_color::ColorInfo;
use filmcraft_geom::Vec2;
use filmcraft_media::{AudioStreamInfo, MediaInfo, MediaKind, VideoStreamInfo};
use filmcraft_project::{
    ClipId, EffectInstance, Interpolation, Interpretation, ItemId, ItemKind, Keyframe, Label, Marker, MarkerId, MarkerKind, MediaClip,
    MediaRef, MixerStrip, ParamValue, Project, Sequence, SequenceSettings, SplitMarks, Track, TrackId, TrackItem, TrackKind, Transition, TransitionAlign,
    TransitionId, effect, find_effect,
};
use filmcraft_time::{FrameRate, TICKS_PER_SECOND, Tick};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::edj::{
    EdjCaptions, EdjCrop, EdjGrade, EdjItem, EdjKey, EdjLink, EdjMarker, EdjSource, EdjTimeline, EdjTimelineHeader, EdjTrack, EdjTransition, KeyEase, KeyProp,
    TransAlign, TransType, is_video_track, round3, track_number, trans_span,
};
use crate::relink::{LOCAL_PREFIX, referenced_sources};

/// `ProjectItem.metadata` key storing the `edj.sources` map key on each media item.
pub const META_SRC_KEY: &str = "ct:src_key";
/// `ProjectItem.metadata` key storing the lossless JSON snapshot of [`EdjSource`].
pub const META_SOURCE_JSON: &str = "ct:source_json";
/// `ProjectItem.metadata` key on the sequence item storing [`EdjSidecar`].
pub const META_EDJ_SIDECAR: &str = "ct:edj_sidecar";

/// Local/proxy file binding for one `edj.sources` entry when importing into FilmCraft.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct MediaBinding {
    pub file_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub proxy_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub has_audio: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sample_rate: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channels: Option<u32>,
}

/// Errors returned by [`edj_to_project_with_seq`] and [`project_to_edj`].
#[derive(Debug, thiserror::Error)]
pub enum ConvertError {
    #[error("sequence item {0:?} not found in project")]
    SequenceNotFound(ItemId),
    #[error("invalid timeline frame rate: {0}")]
    InvalidFps(f64),
    #[error("invalid timeline frame size: {0}x{1}")]
    InvalidFrameSize(u32, u32),
    #[error("sidecar serialization error: {0}")]
    Json(#[from] serde_json::Error),
}

// -------------------------------------------------------------------------------------------------
// Exact frame <-> Tick & color conversions
// -------------------------------------------------------------------------------------------------

/// Snap a floating-point fps value to an exact FilmCraft [`FrameRate`].
pub fn fps_to_frame_rate(fps: f64) -> FrameRate {
    if !fps.is_finite() || fps <= 0.0 || fps > 1000.0 {
        return FrameRate::FPS_30;
    }
    for common in FrameRate::COMMON {
        if (common.as_f64() - fps).abs() < 1e-3 {
            return common;
        }
    }
    let ntsc_num = (fps * 1001.0).round();
    if ((ntsc_num / 1001.0) - fps).abs() < 1e-9 && (ntsc_num as i64) % 1000 == 0 {
        return FrameRate::new(ntsc_num as i64, 1001);
    }
    if (fps - fps.round()).abs() < 1e-9 {
        return FrameRate::new(fps.round() as i64, 1);
    }
    FrameRate::new((fps * 1_000_000.0).round() as i64, 1_000_000)
}

/// Exact [`Tick`] for integer `frame` at `fps`.
pub fn frame_to_tick(frame: i64, fps: f64) -> Tick {
    fps_to_frame_rate(fps).tick_of(frame)
}

/// Exact [`Tick`] for fractional `frame` (e.g., `EdjItem::in_frame`) at `fps`.
pub fn fractional_frame_to_tick(frame: f64, fps: f64) -> Tick {
    let rate = fps_to_frame_rate(fps);
    let fd = rate.frame_duration().0 as f64;
    Tick((frame * fd).round() as i64)
}

/// Nearest integer frame number for `tick` at `fps`.
pub fn tick_to_frame(tick: Tick, fps: f64) -> i64 {
    let rate = fps_to_frame_rate(fps);
    let f = rate.frame_at(tick);
    let next = f.saturating_add(1);
    if rate.tick_of(next) - tick < tick - rate.tick_of(f) { next } else { f }
}

/// Fractional frame number (rounded to 3 decimal places, matching `model.ts` `r3`) for `tick` at `fps`.
pub fn tick_to_fractional_frame(tick: Tick, fps: f64) -> f64 {
    let rate = fps_to_frame_rate(fps);
    let fd = rate.frame_duration().0 as f64;
    if fd <= 0.0 {
        return 0.0;
    }
    let exact = tick.0 as f64 / fd;
    let rounded = exact.round();
    if (exact - rounded).abs() < 1e-6 { rounded } else { round3(exact) }
}

/// Map a Resolve/EDJ or OTIO marker color name to a FilmCraft [`Label`].
/// All 8 Resolve marker colors map bijectively onto distinct `Label` variants.
pub fn edj_color_to_label(color: &str) -> Label {
    match color.to_ascii_lowercase().as_str() {
        "red" => Label::Rose,
        "yellow" => Label::Yellow,
        "green" => Label::Green,
        "cyan" => Label::Teal,
        "blue" => Label::Blue,
        "purple" => Label::Purple,
        "pink" => Label::Magenta,
        "lavender" | "magenta" => Label::Lavender,
        other => Label::from_color_name(other).unwrap_or(Label::Blue),
    }
}

/// Map a FilmCraft [`Label`] back to a Resolve/EDJ marker color name.
pub fn label_to_edj_color(label: Label) -> &'static str {
    match label {
        Label::Rose => "Red",
        Label::Yellow => "Yellow",
        Label::Green | Label::Forest | Label::Caribbean => "Green",
        Label::Teal | Label::Cerulean => "Cyan",
        Label::Blue | Label::Iris => "Blue",
        Label::Purple | Label::Violet => "Purple",
        Label::Magenta => "Pink",
        Label::Lavender => "Lavender",
        Label::Mango | Label::Tan | Label::Brown => "Yellow",
    }
}

// -------------------------------------------------------------------------------------------------
// Lossless sidecar metadata stored on the Sequence ProjectItem
// -------------------------------------------------------------------------------------------------

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct EdjSidecar {
    edj_version: Option<u32>,
    header: EdjTimelineHeader,
    captions: Option<EdjCaptions>,
    top_extra: BTreeMap<String, Value>,
    tracks: BTreeMap<u64, EdjTrackSidecar>,
    clips: BTreeMap<u64, EdjClipSidecar>,
    #[serde(default)]
    clip_fallbacks: BTreeMap<String, EdjClipSidecar>,
    links: BTreeMap<u64, EdjLink>,
    markers: BTreeMap<u64, EdjMarkerSidecar>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct EdjTrackSidecar {
    ct_track_id: String,
    had_name: bool,
    extra: BTreeMap<String, Value>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
struct OrigKeyframeSnap {
    time: i64,
    v0: f64,
    v1: f64,
    ease: KeyEase,
}

fn default_scale_overscan() -> f64 {
    1.0
}

fn sanitize_scale_overscan(v: f64) -> f64 {
    if v.is_finite() && v > 1e-6 { v } else { 1.0 }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct EdjClipSidecar {
    item: EdjItem,
    #[serde(default)]
    orig_tid: String,
    orig_in_tick: i64,
    orig_speed: f64,
    orig_reverse: bool,
    orig_freeze: bool,
    orig_enabled: bool,
    orig_gain_db: f64,
    orig_link: Option<u64>,
    orig_scale: f64,
    #[serde(default = "default_scale_overscan")]
    orig_scale_overscan: f64,
    orig_pos: [f64; 2],
    orig_rot: f64,
    orig_opacity: f64,
    #[serde(default)]
    orig_blend: u32,
    #[serde(default)]
    orig_keys: BTreeMap<String, Vec<OrigKeyframeSnap>>,
    #[serde(default)]
    orig_lumetri_contrast: Option<f64>,
    #[serde(default)]
    orig_lumetri_sat: Option<f64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct EdjMarkerSidecar {
    orig_color: String,
    orig_label: Label,
    orig_had_empty_note: bool,
    extra: BTreeMap<String, Value>,
}

#[derive(Deserialize)]
struct SidecarTracksOnly {
    #[serde(default)]
    tracks: BTreeMap<u64, SidecarTrackIdOnly>,
}

#[derive(Deserialize)]
struct SidecarTrackIdOnly {
    ct_track_id: String,
}

fn clip_fallback_key(tid: &str, src_key: &str) -> String {
    format!("{tid}\0{src_key}")
}

// -------------------------------------------------------------------------------------------------
// Public entry points
// -------------------------------------------------------------------------------------------------

/// Find the first sequence [`ItemId`] in a [`Project`].
pub fn sequence_id(project: &Project) -> Option<ItemId> {
    project.sequences().next().map(|i| i.id)
}

/// Map FilmCraft [`TrackId`]s to their Creator Toolset track IDs (`"V1"`, `"V3"`, `"A4"`, …)
/// stored in the sequence's [`META_EDJ_SIDECAR`].
pub fn sidecar_track_ids(project: &Project, seq_id: ItemId) -> BTreeMap<TrackId, String> {
    let Some(raw) = project.item(seq_id).and_then(|i| i.metadata.get(META_EDJ_SIDECAR)) else {
        return BTreeMap::new();
    };
    let Ok(parsed) = serde_json::from_str::<SidecarTracksOnly>(raw) else {
        return BTreeMap::new();
    };
    parsed.tracks.into_iter().map(|(id, tr)| (TrackId(id), tr.ct_track_id)).collect()
}

/// Convert a Creator Toolset [`EdjTimeline`] into a FilmCraft [`Project`] and return its sequence [`ItemId`].
pub fn edj_to_project_with_seq(
    edj: &EdjTimeline,
    media_map: &BTreeMap<String, MediaBinding>,
    name: &str,
) -> Result<(Project, ItemId), ConvertError> {
    let fps = edj.timeline.fps;
    if !fps.is_finite() || fps <= 0.0 || fps > 1000.0 {
        return Err(ConvertError::InvalidFps(fps));
    }
    let width = edj.width();
    let height = edj.height();
    if width == 0 || height == 0 {
        return Err(ConvertError::InvalidFrameSize(width, height));
    }

    let mut project = Project::new(name);
    let seq_rate = fps_to_frame_rate(fps);
    let audio_used_srcs = collect_audio_source_keys(edj);

    let mut src_item_ids: BTreeMap<String, ItemId> = BTreeMap::new();
    for (src_key, src) in &edj.sources {
        let item_id = add_media_item(
            &mut project,
            src_key,
            src,
            media_map.get(src_key),
            fps,
            (width, height),
            audio_used_srcs.contains(src_key),
        )?;
        src_item_ids.insert(src_key.clone(), item_id);
    }
    ensure_referenced_sources(&mut project, edj, media_map, &audio_used_srcs, &mut src_item_ids)?;

    let mut sidecar = EdjSidecar {
        edj_version: edj.edj_version,
        header: edj.timeline.clone(),
        captions: edj.captions.clone(),
        top_extra: edj.extra.clone(),
        tracks: BTreeMap::new(),
        clips: BTreeMap::new(),
        clip_fallbacks: BTreeMap::new(),
        links: BTreeMap::new(),
        markers: BTreeMap::new(),
    };

    let mut link_alloc: BTreeMap<String, u64> = BTreeMap::new();
    let (video_ids, audio_ids) = sorted_track_ids(edj);

    let mut video_tracks = Vec::with_capacity(video_ids.len());
    for tid in &video_ids {
        if let Some(tr) = edj.tracks.get(tid) {
            let built = build_filmcraft_track(
                &mut project,
                edj,
                tid,
                tr,
                TrackKind::Video,
                &src_item_ids,
                &mut link_alloc,
                &mut sidecar,
            );
            video_tracks.push(built);
        }
    }

    let mut audio_tracks = Vec::with_capacity(audio_ids.len());
    for tid in &audio_ids {
        if let Some(tr) = edj.tracks.get(tid) {
            let built = build_filmcraft_track(
                &mut project,
                edj,
                tid,
                tr,
                TrackKind::Audio,
                &src_item_ids,
                &mut link_alloc,
                &mut sidecar,
            );
            audio_tracks.push(built);
        }
    }

    let markers = build_filmcraft_markers(&mut project, &edj.markers, fps, &mut sidecar);
    let seq_settings = SequenceSettings {
        width,
        height,
        frame_rate: seq_rate,
        drop_frame: edj.sources.values().any(|s| s.drop == Some(true)),
        ..SequenceSettings::default()
    };

    let seq = Sequence {
        settings: seq_settings,
        video_tracks,
        audio_tracks,
        markers,
        mark_in: None,
        mark_out: None,
        work_area: None,
        start_timecode: edj.timeline.extra.get("start").and_then(Value::as_i64).unwrap_or(0),
        master_volume_db: 0.0,
        master_effects: Vec::new(),
        master_mixer: MixerStrip::default(),
        submix_tracks: Vec::new(),
        caption_tracks: Vec::new(),
        multicam: None,
        merged: None,
        split: SplitMarks::default(),
    };

    let seq_name = edj.timeline.name.as_deref().filter(|s| !s.is_empty()).unwrap_or(name);
    let seq_id = project.add_item(seq_name, Label::Forest, ItemKind::Sequence(Arc::new(seq)), None);
    let sidecar_json = serde_json::to_string(&sidecar)?;
    if let Some(seq_item) = project.item_mut(seq_id) {
        seq_item.metadata.insert(META_EDJ_SIDECAR.to_string(), sidecar_json);
    }

    Ok((project, seq_id))
}

/// Convert a FilmCraft [`Project`] sequence back into a canonical Creator Toolset [`EdjTimeline`].
pub fn project_to_edj(project: &Project, seq_id: ItemId, base: Option<&EdjTimeline>) -> Result<EdjTimeline, ConvertError> {
    let seq_item = project.item(seq_id).ok_or(ConvertError::SequenceNotFound(seq_id))?;
    let seq = seq_item.as_sequence().ok_or(ConvertError::SequenceNotFound(seq_id))?;

    let sidecar: Option<EdjSidecar> = match seq_item.metadata.get(META_EDJ_SIDECAR) {
        Some(raw) => Some(serde_json::from_str(raw)?),
        None => None,
    };

    let seq_fps = seq.settings.frame_rate.as_f64();
    let mut header = sidecar
        .as_ref()
        .map(|s| s.header.clone())
        .or_else(|| base.map(|b| b.timeline.clone()))
        .unwrap_or_default();
    header.fps = seq_fps;
    header.width = Some(seq.settings.width);
    header.height = Some(seq.settings.height);
    if header.name.is_none() && !seq_item.name.is_empty() {
        header.name = Some(seq_item.name.clone());
    }

    let (mut sources, item_to_src_key) = rebuild_sources(project, seq_fps);
    let mut tracks: BTreeMap<String, EdjTrack> = BTreeMap::new();
    let mut used_track_ids: BTreeSet<String> = BTreeSet::new();

    export_track_group(
        project,
        &seq.video_tracks,
        TrackKind::Video,
        seq,
        sidecar.as_ref(),
        &item_to_src_key,
        &mut sources,
        &mut used_track_ids,
        &mut tracks,
    );
    export_track_group(
        project,
        &seq.audio_tracks,
        TrackKind::Audio,
        seq,
        sidecar.as_ref(),
        &item_to_src_key,
        &mut sources,
        &mut used_track_ids,
        &mut tracks,
    );

    let markers = rebuild_markers(&seq.markers, seq_fps, sidecar.as_ref());
    let captions = sidecar
        .as_ref()
        .and_then(|s| s.captions.clone())
        .or_else(|| base.and_then(|b| b.captions.clone()));
    let top_extra = sidecar
        .as_ref()
        .map(|s| s.top_extra.clone())
        .or_else(|| base.map(|b| b.extra.clone()))
        .unwrap_or_default();

    let mut edj = EdjTimeline {
        edj_version: None,
        timeline: header,
        sources,
        tracks,
        markers,
        captions,
        extra: top_extra,
    };

    // Include entries from `base.sources` ONLY if still referenced by at least one live track item
    // so deleted local clips are never resurrected on export.
    if let Some(base_tl) = base {
        let refs = referenced_sources(&edj);
        for key in refs.keys() {
            if !edj.sources.contains_key(key)
                && let Some(src) = base_tl.sources.get(key)
            {
                edj.sources.insert(key.clone(), src.clone());
            }
        }
    }

    edj.timeline.duration = Some(edj.length_frames());
    let prev_ver = sidecar
        .as_ref()
        .and_then(|s| s.edj_version)
        .or_else(|| base.and_then(|b| b.edj_version));
    let needed = edj.edj_version_needed();
    edj.edj_version = match prev_ver {
        Some(v) => Some(v.max(needed)),
        None if needed >= 2 => Some(needed),
        None => None,
    };

    Ok(edj)
}

// -------------------------------------------------------------------------------------------------
// edj_to_project helpers
// -------------------------------------------------------------------------------------------------

fn collect_audio_source_keys(edj: &EdjTimeline) -> BTreeSet<String> {
    let mut out = BTreeSet::new();
    for (tid, tr) in &edj.tracks {
        if !is_video_track(tid) {
            for it in &tr.items {
                out.insert(it.src.clone());
            }
        }
    }
    out
}

fn sorted_track_ids(edj: &EdjTimeline) -> (Vec<String>, Vec<String>) {
    let mut v: Vec<String> = edj.tracks.keys().filter(|k| is_video_track(k)).cloned().collect();
    let mut a: Vec<String> = edj.tracks.keys().filter(|k| !is_video_track(k)).cloned().collect();
    v.sort_by(|x, y| track_number(x).cmp(&track_number(y)).then_with(|| x.cmp(y)));
    a.sort_by(|x, y| track_number(x).cmp(&track_number(y)).then_with(|| x.cmp(y)));
    (v, a)
}

fn ensure_referenced_sources(
    project: &mut Project,
    edj: &EdjTimeline,
    media_map: &BTreeMap<String, MediaBinding>,
    audio_used_srcs: &BTreeSet<String>,
    src_item_ids: &mut BTreeMap<String, ItemId>,
) -> Result<(), ConvertError> {
    let fps = edj.fps();
    let tl_size = (edj.width(), edj.height());
    for tr in edj.tracks.values() {
        for it in &tr.items {
            if !src_item_ids.contains_key(&it.src) {
                let stub = if !it.graphic_layers.is_empty() {
                    EdjSource {
                        name: it.extra.get("name").and_then(Value::as_str).map(str::to_string),
                        kind: Some("graphic".to_string()),
                        w: Some(tl_size.0),
                        h: Some(tl_size.1),
                        fps: Some(fps),
                        dur: Some(0),
                        ..EdjSource::default()
                    }
                } else {
                    EdjSource { path: Some(it.src.clone()), ..EdjSource::default() }
                };
                let id = add_media_item(project, &it.src, &stub, media_map.get(&it.src), fps, tl_size, audio_used_srcs.contains(&it.src))?;
                src_item_ids.insert(it.src.clone(), id);
            }
        }
    }
    Ok(())
}

fn add_media_item(
    project: &mut Project,
    src_key: &str,
    src: &EdjSource,
    binding: Option<&MediaBinding>,
    tl_fps: f64,
    tl_size: (u32, u32),
    used_on_audio: bool,
) -> Result<ItemId, ConvertError> {
    let src_fps = src.fps.filter(|f| f.is_finite() && *f > 0.0).unwrap_or(tl_fps);
    let rate = fps_to_frame_rate(src_fps);

    if src.is_graphic() {
        let display_name = src
            .name
            .as_deref()
            .filter(|s| !s.is_empty())
            .unwrap_or(src_key)
            .to_string();
        let width = src.w.filter(|&w| w > 0).unwrap_or(tl_size.0.max(1));
        let height = src.h.filter(|&h| h > 0).unwrap_or(tl_size.1.max(1));
        let item_id = project.add_item(&display_name, Label::Rose, ItemKind::Graphic { width, height, rate }, None);
        let src_json = serde_json::to_string(src)?;
        if let Some(pi) = project.item_mut(item_id) {
            pi.metadata.insert(META_SRC_KEY.to_string(), src_key.to_string());
            pi.metadata.insert(META_SOURCE_JSON.to_string(), src_json);
        }
        return Ok(item_id);
    }

    let file_path = binding
        .map(|b| b.file_path.as_str())
        .filter(|s| !s.is_empty())
        .or(src.local_path.as_deref())
        .or(src.path.as_deref())
        .or(src.file.as_deref())
        .unwrap_or(src_key)
        .to_string();

    let display_name = src
        .name
        .as_deref()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| file_path.rsplit(['/', '\\']).next().unwrap_or(src_key))
        .to_string();

    let is_still = src.is_still() || src.is_design();
    let is_audio_only = !is_still && (src.media_kind.as_deref() == Some("audio") || (src.w == Some(0) && src.h.unwrap_or(0) == 0));

    let kind = if is_still {
        MediaKind::Still
    } else if is_audio_only {
        MediaKind::AudioOnly
    } else {
        MediaKind::Movie
    };

    let duration = match src.bounded_dur() {
        Some(d) => frame_to_tick(d, src_fps),
        None if is_still => Tick(5 * TICKS_PER_SECOND),
        None => Tick(3600 * TICKS_PER_SECOND),
    };

    let video = if is_audio_only {
        None
    } else {
        Some(VideoStreamInfo {
            width: src.w.filter(|&w| w > 0).unwrap_or(1920),
            height: src.h.filter(|&h| h > 0).unwrap_or(1080),
            frame_rate: rate,
            par: (1, 1),
            codec: String::new(),
            pixel_format: String::new(),
            color: ColorInfo::REC709,
            has_alpha: src.is_design()
                || src.alpha.unwrap_or(false)
                || src.extra.get("alpha").and_then(Value::as_bool).unwrap_or(false),
            bitrate: None,
            hdr: None,
            color_assumed: None,
        })
    };

    let has_audio = binding.and_then(|b| b.has_audio).unwrap_or(used_on_audio || is_audio_only || !is_still);
    let audio_streams = if has_audio && !is_still {
        vec![AudioStreamInfo {
            sample_rate: binding.and_then(|b| b.sample_rate).unwrap_or(48_000),
            channels: binding.and_then(|b| b.channels).unwrap_or(2),
            codec: String::new(),
            bits_per_sample: None,
        }]
    } else {
        Vec::new()
    };

    let info = MediaInfo {
        name: display_name.to_string(),
        kind,
        duration,
        video,
        audio_streams,
        container: String::new(),
        start_timecode: src.tc,
        file_size: src.local_size,
    };

    let proxy = binding
        .and_then(|b| b.proxy_path.as_ref())
        .filter(|p| !p.is_empty())
        .map(|p| MediaRef::File { path: p.clone() });

    let clip = MediaClip {
        media: MediaRef::File { path: file_path },
        info,
        interpret: Interpretation::default(),
        mark_in: None,
        mark_out: None,
        markers: Vec::new(),
        offline: false,
        proxy,
        identity: None,
    };

    let label = if is_audio_only { Label::Caribbean } else { Label::Iris };
    let item_id = project.add_item(&display_name, label, ItemKind::Media(Box::new(clip)), None);
    let src_json = serde_json::to_string(src)?;
    if let Some(pi) = project.item_mut(item_id) {
        pi.metadata.insert(META_SRC_KEY.to_string(), src_key.to_string());
        pi.metadata.insert(META_SOURCE_JSON.to_string(), src_json);
    }
    Ok(item_id)
}

#[allow(clippy::too_many_arguments)]
fn build_filmcraft_track(
    project: &mut Project,
    edj: &EdjTimeline,
    tid: &str,
    tr: &EdjTrack,
    kind: TrackKind,
    src_item_ids: &BTreeMap<String, ItemId>,
    link_alloc: &mut BTreeMap<String, u64>,
    sidecar: &mut EdjSidecar,
) -> Track {
    let track_id = TrackId(project.alloc_id());
    let track_name = tr.name.clone().unwrap_or_else(|| tid.to_string());
    let mut fc_track = Track::new(track_id, kind, track_name);
    fc_track.locked = tr.is_locked();
    fc_track.muted = tr.mute.unwrap_or(false);
    fc_track.enabled = tr.enabled.unwrap_or(true) && !tr.hidden.unwrap_or(false);

    sidecar.tracks.insert(
        track_id.0,
        EdjTrackSidecar {
            ct_track_id: tid.to_string(),
            had_name: tr.name.is_some(),
            extra: tr.extra.clone(),
        },
    );

    let mut sorted_items = tr.items.clone();
    sorted_items.sort_by_key(|i| i.rec);

    let mut clip_ids: Vec<(ClipId, EdjItem)> = Vec::with_capacity(sorted_items.len());
    for it in sorted_items {
        if let Some(&media_item_id) = src_item_ids.get(&it.src) {
            let ti = build_track_item(project, edj, tid, kind, media_item_id, &it, link_alloc, sidecar);
            let cid = ti.id;
            fc_track.items.push(ti);
            clip_ids.push((cid, it));
        }
    }

    build_track_transitions(project, &mut fc_track, &clip_ids, edj.fps());
    fc_track.sort();
    fc_track
}

#[allow(clippy::too_many_arguments)]
fn build_track_item(
    project: &mut Project,
    edj: &EdjTimeline,
    tid: &str,
    kind: TrackKind,
    media_item_id: ItemId,
    it: &EdjItem,
    link_alloc: &mut BTreeMap<String, u64>,
    sidecar: &mut EdjSidecar,
) -> TrackItem {
    let seq_fps = edj.fps();
    let src_fps = edj
        .sources
        .get(&it.src)
        .and_then(|s| s.fps)
        .filter(|f| f.is_finite() && *f > 0.0)
        .unwrap_or(seq_fps);

    let start = frame_to_tick(it.rec, seq_fps);
    let duration = frame_to_tick(it.len.max(1), seq_fps);
    let source_in = fractional_frame_to_tick(it.in_frame, src_fps);
    let speed = it.speed.filter(|s| s.is_finite() && *s > 0.0).unwrap_or(1.0);
    let reverse = it.rev.unwrap_or(false);
    let enabled = it.is_enabled();
    let freeze = it.freeze == Some(true);
    let total_gain_db = it.gain_db.unwrap_or(0.0) + it.norm_db.unwrap_or(0.0);

    let link_u64 = it.link.as_ref().map(|lk| {
        let canonical = lk.as_canonical_string();
        if let Some(&existing) = link_alloc.get(&canonical) {
            existing
        } else {
            let id = project.alloc_id();
            link_alloc.insert(canonical, id);
            sidecar.links.insert(id, lk.clone());
            id
        }
    });

    let clip_id = ClipId(project.alloc_id());
    let clip_name = it
        .extra
        .get("name")
        .and_then(Value::as_str)
        .map(str::to_string)
        .or_else(|| project.item(media_item_id).map(|p| p.name.clone()))
        .unwrap_or_else(|| it.src.clone());
    let label = it
        .color
        .as_deref()
        .map(edj_color_to_label)
        .unwrap_or(if kind == TrackKind::Audio { Label::Caribbean } else { Label::Iris });

    let (mut effects, orig_scale, orig_scale_overscan, orig_pos, orig_rot, orig_opacity, orig_blend, scale_to_frame) = match kind {
        TrackKind::Video => build_video_effects(edj, it, src_fps, speed),
        TrackKind::Audio => (build_audio_effects(edj, it, src_fps, speed), 100.0, 1.0, [0.0, 0.0], 0.0, 100.0, 0, false),
    };
    if kind == TrackKind::Video && !it.graphic_layers.is_empty() {
        effects.extend(it.graphic_layers.iter().filter(|e| filmcraft_project::graphic::is_layer(e)).cloned());
        filmcraft_project::graphic::ensure_layer_uids(&mut effects);
    }

    let orig_keys = capture_orig_keyframes(&effects);
    let (orig_lumetri_contrast, orig_lumetri_sat) = capture_orig_lumetri(&effects);

    let clip_sc = EdjClipSidecar {
        item: it.clone(),
        orig_tid: tid.to_string(),
        orig_in_tick: source_in.0,
        orig_speed: speed,
        orig_reverse: reverse,
        orig_freeze: freeze,
        orig_enabled: enabled,
        orig_gain_db: total_gain_db,
        orig_link: link_u64,
        orig_scale,
        orig_scale_overscan,
        orig_pos,
        orig_rot,
        orig_opacity,
        orig_blend,
        orig_keys,
        orig_lumetri_contrast,
        orig_lumetri_sat,
    };
    sidecar
        .clip_fallbacks
        .entry(clip_fallback_key(tid, &it.src))
        .or_insert_with(|| clip_sc.clone());
    sidecar.clips.insert(clip_id.0, clip_sc);

    TrackItem {
        id: clip_id,
        item: media_item_id,
        name: clip_name,
        label,
        custom_label_color: None,
        start,
        duration,
        source_in,
        speed,
        reverse,
        enabled,
        link: link_u64,
        group: None,
        effects,
        markers: Vec::new(),
        gain_db: total_gain_db,
        frame_hold: if freeze { Some(source_in) } else { None },
        scale_to_frame,
        essential: None,
        multicam: None,
        time_interpolation: filmcraft_project::TimeInterpolation::default(),
        maintain_pitch: false,
        hold_filters: false,
        field_options: None,
        source_channels: Vec::new(),
        audio_stream: 0,
        graphic: it.graphic_meta.clone().map(Box::new),
    }
}

/// Map a Creator Toolset / CSS-style blend mode string to a FilmCraft `BLEND_MODES` choice index.
pub fn blend_mode_to_choice(mode: &str) -> Option<u32> {
    match mode.trim().to_ascii_lowercase().as_str() {
        "normal" => Some(0),
        "dissolve" => Some(1),
        "darken" => Some(2),
        "multiply" => Some(3),
        "color_burn" | "color burn" => Some(4),
        "linear_burn" | "linear burn" => Some(5),
        "darker_color" | "darker color" => Some(6),
        "lighten" => Some(7),
        "screen" => Some(8),
        "color_dodge" | "color dodge" => Some(9),
        "add" | "addition" | "linear_dodge" | "linear dodge" | "linear dodge (add)" => Some(10),
        "lighter_color" | "lighter color" => Some(11),
        "overlay" => Some(12),
        "soft_light" | "softlight" | "soft light" => Some(13),
        "hard_light" | "hardlight" | "hard light" => Some(14),
        "vivid_light" | "vivid light" => Some(15),
        "linear_light" | "linear light" => Some(16),
        "pin_light" | "pin light" => Some(17),
        "hard_mix" | "hard mix" => Some(18),
        "difference" => Some(19),
        "exclusion" => Some(20),
        "subtract" => Some(21),
        "divide" => Some(22),
        "hue" => Some(23),
        "saturation" => Some(24),
        "color" => Some(25),
        "luminosity" => Some(26),
        _ => None,
    }
}

/// Map a FilmCraft `BLEND_MODES` choice index back to a canonical EDJ `blend_mode` string (`None` for Normal).
pub fn choice_to_blend_mode(choice: u32) -> Option<&'static str> {
    match choice {
        0 => None,
        1 => Some("dissolve"),
        2 => Some("darken"),
        3 => Some("multiply"),
        4 => Some("color_burn"),
        5 => Some("linear_burn"),
        6 => Some("darker_color"),
        7 => Some("lighten"),
        8 => Some("screen"),
        9 => Some("color_dodge"),
        10 => Some("add"),
        11 => Some("lighter_color"),
        12 => Some("overlay"),
        13 => Some("soft_light"),
        14 => Some("hard_light"),
        15 => Some("vivid_light"),
        16 => Some("linear_light"),
        17 => Some("pin_light"),
        18 => Some("hard_mix"),
        19 => Some("difference"),
        20 => Some("exclusion"),
        21 => Some("subtract"),
        22 => Some("divide"),
        23 => Some("hue"),
        24 => Some("saturation"),
        25 => Some("color"),
        26 => Some("luminosity"),
        _ => None,
    }
}

fn push_linear_kf(param: &mut filmcraft_project::Param, time: Tick, val: f64, interp: Interpolation) {
    let mut kf = Keyframe::new(time, ParamValue::Float(val));
    kf.interp = interp;
    param.keyframes.push(kf);
}

fn apply_fade_keyframes(
    param: &mut filmcraft_project::Param,
    it: &EdjItem,
    seq_fps: f64,
    src_fps: f64,
    speed: f64,
    off_val: f64,
    on_val: f64,
) {
    let fi = it.fade_in.unwrap_or(0).max(0);
    let fo = it.fade_out.unwrap_or(0).max(0);
    if fi == 0 && fo == 0 {
        return;
    }
    let rate = (src_fps / seq_fps.max(1e-3)) * speed.max(1e-3);
    let t_start = fractional_frame_to_tick(it.in_frame, src_fps);
    let clip_src_frames = (it.len.max(1) as f64) * rate;
    let t_end = fractional_frame_to_tick(it.in_frame + clip_src_frames, src_fps);
    if fi > 0 {
        let t_in = fractional_frame_to_tick(it.in_frame + (fi as f64) * rate, src_fps);
        push_linear_kf(param, t_start, off_val, Interpolation::Linear);
        push_linear_kf(param, t_in.min(t_end), on_val, Interpolation::Linear);
    }
    if fo > 0 {
        let out_start_sf = (it.in_frame + clip_src_frames - (fo as f64) * rate).max(it.in_frame);
        let t_out_start = fractional_frame_to_tick(out_start_sf, src_fps);
        if fi == 0 || t_out_start > fractional_frame_to_tick(it.in_frame + (fi as f64) * rate, src_fps) {
            push_linear_kf(param, t_out_start, on_val, Interpolation::Linear);
        }
        push_linear_kf(param, t_end, off_val, Interpolation::Linear);
    }
    param.keyframes.sort_by_key(|k| k.time);
    param.keyframes.dedup_by(|a, b| a.time == b.time);
}

fn resolve_frame_mode_scale(
    edj: &EdjTimeline,
    it: &EdjItem,
    frame_mode: Option<&str>,
    w: f64,
    h: f64,
) -> (f64, bool) {
    let mut scale_to_frame = false;
    let mut scale = it.zoom.unwrap_or(1.0) * 100.0;
    if it.zoom.is_none()
        && let Some(mode) = frame_mode
    {
        match mode {
            "fit" | "blur" => scale_to_frame = true,
            "fill" => {
                if let Some(src) = edj.sources.get(&it.src)
                    && let (Some(sw), Some(sh)) = (src.w.filter(|&v| v > 0), src.h.filter(|&v| v > 0))
                {
                    let rw = w / f64::from(sw);
                    let rh = h / f64::from(sh);
                    let ratio = rw.max(rh) / rw.min(rh);
                    if (ratio - 1.0).abs() > 1e-3 {
                        scale = round3(ratio * 100.0);
                    }
                }
            }
            "inset" => scale = 75.0,
            _ => {}
        }
    }
    (scale, scale_to_frame)
}

fn build_video_effects(
    edj: &EdjTimeline,
    it: &EdjItem,
    src_fps: f64,
    speed: f64,
) -> (Vec<EffectInstance>, f64, f64, [f64; 2], f64, f64, u32, bool) {
    let mut effects = effect::intrinsic_video();
    let seq_fps = edj.fps();
    let w = f64::from(edj.width());
    let h = f64::from(edj.height());
    let frame_mode = it.extra.get("frame").and_then(Value::as_str);

    // Bridge plan framing ("fill" / "fit" / "blur" / "letterbox" / "inset")
    let (scale, scale_to_frame) = resolve_frame_mode_scale(edj, it, frame_mode, w, h);

    let pos_x = w / 2.0 + it.pan.unwrap_or(0.0);
    let pos_y = h / 2.0 - it.tilt.unwrap_or(0.0);
    let rot = -it.rot.unwrap_or(0.0);
    let opacity = it.opacity.unwrap_or(1.0) * 100.0;
    let blend_choice = it
        .blend_mode
        .as_deref()
        .and_then(blend_mode_to_choice)
        .unwrap_or(0);

    if let Some(motion) = effects.iter_mut().find(|e| e.effect == "motion") {
        if let Some(p) = motion.param_mut("scale") {
            p.value = ParamValue::Float(scale);
            apply_scalar_keyframes(p, it, KeyProp::Zoom, src_fps, |v| v * 100.0);
        }
        if let Some(p) = motion.param_mut("position") {
            p.value = ParamValue::Vec2(Vec2::new(pos_x, pos_y));
            apply_position_keyframes(p, it, src_fps, w, h);
        }
        if let Some(p) = motion.param_mut("rotation") {
            p.value = ParamValue::Float(rot);
            apply_scalar_keyframes(p, it, KeyProp::Rot, src_fps, |v| -v);
        }
    }

    if let Some(op_eff) = effects.iter_mut().find(|e| e.effect == "opacity") {
        if let Some(p) = op_eff.param_mut("opacity") {
            p.value = ParamValue::Float(opacity);
            let has_opacity_keys = it.keys.as_ref().is_some_and(|m| m.contains_key(&KeyProp::Opacity));
            if has_opacity_keys {
                apply_scalar_keyframes(p, it, KeyProp::Opacity, src_fps, |v| v * 100.0);
            } else {
                apply_fade_keyframes(p, it, seq_fps, src_fps, speed, 0.0, opacity);
            }
        }
        if let Some(p) = op_eff.param_mut("blend") {
            p.value = ParamValue::Choice(blend_choice);
        }
    }

    // Bridge 4-edge rect crop or letterbox framing into FilmCraft's Crop effect
    let mut pushed_crop = false;
    if let Some(EdjCrop::Rect([l, t, r, b])) = &it.crop
        && (*l > 0.0 || *t > 0.0 || *r > 0.0 || *b > 0.0)
        && let Some(mut crop_eff) = find_effect("crop").map(|d| d.instance())
    {
        if let Some(p) = crop_eff.param_mut("left") {
            p.value = ParamValue::Float((*l * 100.0).clamp(0.0, 100.0));
        }
        if let Some(p) = crop_eff.param_mut("top") {
            p.value = ParamValue::Float((*t * 100.0).clamp(0.0, 100.0));
        }
        if let Some(p) = crop_eff.param_mut("right") {
            p.value = ParamValue::Float((*r * 100.0).clamp(0.0, 100.0));
        }
        if let Some(p) = crop_eff.param_mut("bottom") {
            p.value = ParamValue::Float((*b * 100.0).clamp(0.0, 100.0));
        }
        effects.push(crop_eff);
        pushed_crop = true;
    }
    if !pushed_crop
        && frame_mode == Some("letterbox")
        && h > 0.0
        && (w / h) < 2.39
        && let Some(mut crop_eff) = find_effect("crop").map(|d| d.instance())
    {
        let bar_pct = round3((((1.0 - (w / 2.39) / h) / 2.0) * 100.0).clamp(0.0, 45.0));
        if bar_pct > 0.0 {
            if let Some(p) = crop_eff.param_mut("top") {
                p.value = ParamValue::Float(bar_pct);
            }
            if let Some(p) = crop_eff.param_mut("bottom") {
                p.value = ParamValue::Float(bar_pct);
            }
            effects.push(crop_eff);
        }
    }
    if matches!(frame_mode, Some("inset" | "blur"))
        && let Some(mut shadow) = find_effect("drop_shadow").map(|d| d.instance())
    {
        if let Some(p) = shadow.param_mut("opacity") {
            p.value = ParamValue::Float(60.0);
        }
        if let Some(p) = shadow.param_mut("softness") {
            p.value = ParamValue::Float(24.0);
        }
        effects.push(shadow);
    }

    // Bridge flip ("h" / "v" / "hv")
    if let Some(flip) = it.flip.as_deref() {
        if flip.contains('h')
            && let Some(def) = find_effect("horizontal_flip")
        {
            effects.push(def.instance());
        }
        if flip.contains('v')
            && let Some(def) = find_effect("vertical_flip")
        {
            effects.push(def.instance());
        }
    }

    if let Some(grade) = &it.grade
        && let Some(lumetri) = build_lumetri_from_grade(grade)
    {
        effects.push(lumetri);
    }

    // Bridge common plan FX ("punch", "zoom", "flash", "shake", "blur") into FilmCraft effects/keyframes
    let scale_overscan = apply_plan_fx_to_effects(&mut effects, it, src_fps, speed, w, h, scale, [pos_x, pos_y]);
    let effective_scale = effects
        .iter()
        .find(|e| e.effect == "motion")
        .and_then(|e| e.param("scale"))
        .and_then(|p| p.value.as_f64())
        .unwrap_or(scale);

    (effects, effective_scale, scale_overscan, [pos_x, pos_y], rot, opacity, blend_choice, scale_to_frame)
}

#[allow(clippy::too_many_arguments)]
fn apply_plan_fx_to_effects(
    effects: &mut Vec<EffectInstance>,
    it: &EdjItem,
    src_fps: f64,
    speed: f64,
    w: f64,
    h: f64,
    base_scale: f64,
    base_pos: [f64; 2],
) -> f64 {
    let Some(fx_list) = it.extra.get("fx").and_then(Value::as_array) else {
        return 1.0;
    };
    let mut shake_overscan = 1.0_f64;
    let has_zoom_keys = it.keys.as_ref().is_some_and(|m| m.contains_key(&KeyProp::Zoom));
    let has_pos_keys = it
        .keys
        .as_ref()
        .is_some_and(|m| m.contains_key(&KeyProp::Pan) || m.contains_key(&KeyProp::Tilt));
    let tick_at_sec = |sec: f64| fractional_frame_to_tick(it.in_frame + sec.max(0.0) * src_fps * speed.max(1e-3), src_fps);

    for fx in fx_list {
        let Some(kind) = fx.get("type").and_then(Value::as_str) else {
            continue;
        };
        let at = fx.get("at").and_then(Value::as_f64).unwrap_or(0.0).max(0.0);
        match kind {
            "punch" if !has_zoom_keys => {
                let amount = fx.get("amount").and_then(Value::as_f64).filter(|v| v.is_finite() && *v > 0.0).unwrap_or(1.2);
                let dur = fx.get("dur").and_then(Value::as_f64).filter(|v| v.is_finite() && *v > 0.0).unwrap_or(0.3);
                if let Some(p) = effects.iter_mut().find(|e| e.effect == "motion").and_then(|e| e.param_mut("scale")) {
                    if at > 0.0 {
                        push_linear_kf(p, tick_at_sec((at - 0.001).max(0.0)), base_scale, Interpolation::Hold);
                    }
                    push_linear_kf(p, tick_at_sec(at), base_scale * amount, Interpolation::Bezier);
                    push_linear_kf(p, tick_at_sec(at + dur), base_scale, Interpolation::Linear);
                    p.keyframes.sort_by_key(|k| k.time);
                }
            }
            "zoom" if !has_zoom_keys => {
                let from = fx.get("from").and_then(Value::as_f64).filter(|v| v.is_finite() && *v > 0.0).unwrap_or(1.0);
                let to = fx.get("to").and_then(Value::as_f64).filter(|v| v.is_finite() && *v > 0.0).unwrap_or(1.2);
                let dur = fx.get("dur").and_then(Value::as_f64).filter(|v| v.is_finite() && *v > 0.0).unwrap_or(1.0);
                if let Some(p) = effects.iter_mut().find(|e| e.effect == "motion").and_then(|e| e.param_mut("scale")) {
                    push_linear_kf(p, tick_at_sec(at), base_scale * from, Interpolation::Bezier);
                    push_linear_kf(p, tick_at_sec(at + dur), base_scale * to, Interpolation::Linear);
                    p.keyframes.sort_by_key(|k| k.time);
                }
            }
            "shake" if !has_pos_keys => {
                let dur = fx.get("dur").and_then(Value::as_f64).filter(|v| v.is_finite() && *v > 0.0).unwrap_or(0.3);
                let amount = fx.get("amount").and_then(Value::as_f64).filter(|v| v.is_finite() && *v >= 0.0).unwrap_or(0.5);
                let margin = 0.02 + 0.06 * amount;
                if let Some(motion) = effects.iter_mut().find(|e| e.effect == "motion") {
                    if !has_zoom_keys
                        && let Some(sp) = motion.param_mut("scale")
                        && sp.keyframes.is_empty()
                    {
                        shake_overscan = shake_overscan.max(1.0 + 2.0 * margin);
                        sp.value = ParamValue::Float(round3(base_scale * shake_overscan));
                    }
                    if let Some(pp) = motion.param_mut("position") {
                        let steps = ((dur * 16.0).round() as usize).clamp(3, 12);
                        for i in 0..=steps {
                            let frac = i as f64 / steps as f64;
                            let t = at + frac * dur;
                            let (dx, dy) = if i == 0 || i == steps {
                                (0.0, 0.0)
                            } else {
                                (margin * w * (t * 83.0).sin(), margin * h * (t * 71.0).cos())
                            };
                            let mut kf = Keyframe::new(tick_at_sec(t), ParamValue::Vec2(Vec2::new(base_pos[0] + dx, base_pos[1] + dy)));
                            kf.interp = Interpolation::Linear;
                            pp.keyframes.push(kf);
                        }
                        pp.keyframes.sort_by_key(|k| k.time);
                    }
                }
            }
            "flash" => {
                let dur = fx.get("dur").and_then(Value::as_f64).filter(|v| v.is_finite() && *v > 0.0).unwrap_or(0.15);
                if let Some(mut bc) = find_effect("brightness_contrast").map(|d| d.instance()) {
                    if let Some(p) = bc.param_mut("brightness") {
                        if at > 0.0 {
                            push_linear_kf(p, tick_at_sec((at - 0.001).max(0.0)), 0.0, Interpolation::Hold);
                        }
                        push_linear_kf(p, tick_at_sec(at), 100.0, Interpolation::Linear);
                        push_linear_kf(p, tick_at_sec(at + dur), 0.0, Interpolation::Linear);
                        p.keyframes.sort_by_key(|k| k.time);
                    }
                    effects.push(bc);
                }
            }
            "blur" => {
                let dur = fx.get("dur").and_then(Value::as_f64).filter(|v| v.is_finite() && *v > 0.0).unwrap_or(0.3);
                let amount = fx.get("amount").and_then(Value::as_f64).filter(|v| v.is_finite() && *v >= 0.0).unwrap_or(0.5);
                let sigma = (1.0 + 24.0 * amount).clamp(0.0, 300.0);
                if let Some(mut gb) = find_effect("gaussian_blur").map(|d| d.instance()) {
                    if let Some(p) = gb.param_mut("blurriness") {
                        if at > 0.0 {
                            push_linear_kf(p, tick_at_sec((at - 0.001).max(0.0)), 0.0, Interpolation::Hold);
                        }
                        push_linear_kf(p, tick_at_sec(at), sigma, Interpolation::Hold);
                        push_linear_kf(p, tick_at_sec(at + dur), 0.0, Interpolation::Linear);
                        p.keyframes.sort_by_key(|k| k.time);
                    }
                    effects.push(gb);
                }
            }
            _ => {}
        }
    }
    shake_overscan
}

fn build_audio_effects(edj: &EdjTimeline, it: &EdjItem, src_fps: f64, speed: f64) -> Vec<EffectInstance> {
    let mut effects = effect::intrinsic_audio();
    if let Some(vol) = effects.iter_mut().find(|e| e.effect == "volume")
        && let Some(p) = vol.param_mut("level")
    {
        let has_gain_keys = it.keys.as_ref().is_some_and(|m| m.contains_key(&KeyProp::GainDb));
        if has_gain_keys {
            apply_scalar_keyframes(p, it, KeyProp::GainDb, src_fps, |v| v);
        } else {
            apply_fade_keyframes(p, it, edj.fps(), src_fps, speed, -60.0, 0.0);
        }
    }
    effects
}

fn key_ease_to_interp(ease: KeyEase) -> Interpolation {
    match ease {
        KeyEase::Ease => Interpolation::Bezier,
        KeyEase::Linear => Interpolation::Linear,
        KeyEase::Hold => Interpolation::Hold,
    }
}

fn apply_scalar_keyframes(
    param: &mut filmcraft_project::Param,
    it: &EdjItem,
    prop: KeyProp,
    src_fps: f64,
    map_val: impl Fn(f64) -> f64,
) {
    let Some(list) = it.keys.as_ref().and_then(|m| m.get(&prop)) else { return };
    for EdjKey(frame, val, ease) in list {
        let t = fractional_frame_to_tick(*frame, src_fps);
        let mut kf = Keyframe::new(t, ParamValue::Float(map_val(*val)));
        kf.interp = key_ease_to_interp(*ease);
        param.keyframes.push(kf);
    }
    param.keyframes.sort_by_key(|k| k.time);
}

fn apply_position_keyframes(param: &mut filmcraft_project::Param, it: &EdjItem, src_fps: f64, w: f64, h: f64) {
    let pan_keys = it.keys.as_ref().and_then(|m| m.get(&KeyProp::Pan));
    let tilt_keys = it.keys.as_ref().and_then(|m| m.get(&KeyProp::Tilt));
    if pan_keys.is_none() && tilt_keys.is_none() {
        return;
    }
    let mut times: Vec<i64> = Vec::new();
    for list in [pan_keys, tilt_keys].into_iter().flatten() {
        for EdjKey(frame, _, _) in list {
            times.push(fractional_frame_to_tick(*frame, src_fps).0);
        }
    }
    times.sort_unstable();
    times.dedup();
    for raw_t in times {
        let t = Tick(raw_t);
        let sf = tick_to_fractional_frame(t, src_fps);
        let px = eval_key_list(pan_keys, sf, it.pan.unwrap_or(0.0));
        let ty = eval_key_list(tilt_keys, sf, it.tilt.unwrap_or(0.0));
        let ease = pan_keys
            .and_then(|ks| ks.iter().find(|k| (k.0 - sf).abs() < 1e-2).map(|k| k.2))
            .or_else(|| tilt_keys.and_then(|ks| ks.iter().find(|k| (k.0 - sf).abs() < 1e-2).map(|k| k.2)))
            .unwrap_or(KeyEase::Linear);
        let mut kf = Keyframe::new(t, ParamValue::Vec2(Vec2::new(w / 2.0 + px, h / 2.0 - ty)));
        kf.interp = key_ease_to_interp(ease);
        param.keyframes.push(kf);
    }
}

fn eval_key_list(keys: Option<&Vec<EdjKey>>, sf: f64, fallback: f64) -> f64 {
    let Some(list) = keys else { return fallback };
    let (Some(first), Some(last)) = (list.first(), list.last()) else { return fallback };
    if sf <= first.0 {
        return first.1;
    }
    if sf >= last.0 {
        return last.1;
    }
    for win in list.windows(2) {
        let (a, b) = (&win[0], &win[1]);
        if sf >= a.0 && sf <= b.0 {
            let span = b.0 - a.0;
            if span <= 0.0 || a.2 == KeyEase::Hold {
                return a.1;
            }
            let u = ((sf - a.0) / span).clamp(0.0, 1.0);
            return a.1 + (b.1 - a.1) * u;
        }
    }
    last.1
}

/// Decompose an RGB triple into Rec.709 luma and normalized wheel chroma `(cb, cr)` matching `contracts/grade.ts`.
fn rgb_to_wheel(rgb: [f64; 3]) -> (f64, Vec2) {
    let y = 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
    let cb = ((rgb[2] - y) / 1.8556).clamp(-1.0, 1.0);
    let cr = ((rgb[0] - y) / 1.5748).clamp(-1.0, 1.0);
    (y, Vec2::new(cb, cr))
}

fn build_lumetri_from_grade(grade: &EdjGrade) -> Option<EffectInstance> {
    let mut inst = find_effect("lumetri")?.instance();
    if let Some(p) = inst.param_mut("contrast") {
        p.value = ParamValue::Float(((grade.contrast - 1.0) * 100.0).clamp(-100.0, 100.0));
    }
    if let Some(p) = inst.param_mut("saturation") {
        p.value = ParamValue::Float((grade.sat * 100.0).clamp(0.0, 200.0));
    }
    let (lift_l, lift_w) = rgb_to_wheel(grade.lift);
    if let Some(p) = inst.param_mut("wheel_shadows") {
        p.value = ParamValue::Vec2(lift_w);
    }
    if let Some(p) = inst.param_mut("wheel_shadows_l") {
        p.value = ParamValue::Float((lift_l * 100.0).clamp(-100.0, 100.0));
    }
    let (gamma_l, gamma_w) = rgb_to_wheel(grade.gamma);
    if let Some(p) = inst.param_mut("wheel_midtones") {
        p.value = ParamValue::Vec2(gamma_w);
    }
    if let Some(p) = inst.param_mut("wheel_midtones_l") {
        p.value = ParamValue::Float((gamma_l * 100.0).clamp(-100.0, 100.0));
    }
    let (gain_l, gain_w) = rgb_to_wheel([grade.gain[0] - 1.0, grade.gain[1] - 1.0, grade.gain[2] - 1.0]);
    if let Some(p) = inst.param_mut("wheel_highlights") {
        p.value = ParamValue::Vec2(gain_w);
    }
    if let Some(p) = inst.param_mut("wheel_highlights_l") {
        p.value = ParamValue::Float((gain_l * 100.0).clamp(-100.0, 100.0));
    }
    let (off_l, _) = rgb_to_wheel(grade.offset);
    if off_l.abs() > 1e-6
        && let Some(p) = inst.param_mut("exposure")
    {
        p.value = ParamValue::Float((off_l * 5.0).clamp(-5.0, 5.0));
    }
    Some(inst)
}

fn build_track_transitions(project: &mut Project, fc_track: &mut Track, clip_ids: &[(ClipId, EdjItem)], seq_fps: f64) {
    for (idx, (cid, it)) in clip_ids.iter().enumerate() {
        let Some(tr) = &it.trans else { continue };
        let eff_id = match tr.kind {
            TransType::Dissolve => "cross_dissolve",
            TransType::DipBlack => "dip_to_black",
            TransType::DipWhite => "dip_to_white",
            TransType::Crossfade => "constant_power",
        };
        let Some(def) = find_effect(eff_id) else { continue };
        let align = match tr.at {
            TransAlign::Center => TransitionAlign::CenterAtCut,
            TransAlign::Start => TransitionAlign::StartAtCut,
            TransAlign::End => TransitionAlign::EndAtCut,
        };
        let (pre, _) = trans_span(tr.len.max(1), tr.at);
        let cut_tick = frame_to_tick(it.rec, seq_fps);
        let start = cut_tick - frame_to_tick(pre, seq_fps);
        let duration = frame_to_tick(tr.len.max(1), seq_fps);
        let prev_id = idx
            .checked_sub(1)
            .and_then(|j| clip_ids.get(j))
            .filter(|(_, prev)| prev.end() == it.rec)
            .map(|(id, _)| *id);

        fc_track.transitions.push(Transition {
            id: TransitionId(project.alloc_id()),
            effect: def.instance(),
            start,
            duration,
            from: prev_id,
            to: Some(*cid),
            align,
            reverse: false,
        });
    }
}

fn build_filmcraft_markers(project: &mut Project, markers: &[EdjMarker], seq_fps: f64, sidecar: &mut EdjSidecar) -> Vec<Marker> {
    let mut out = Vec::with_capacity(markers.len());
    for m in markers {
        let id = MarkerId(project.alloc_id());
        let label = edj_color_to_label(&m.color);
        let duration = m.dur.filter(|&d| d > 1).map(|d| frame_to_tick(d, seq_fps)).unwrap_or(Tick::ZERO);
        sidecar.markers.insert(
            id.0,
            EdjMarkerSidecar {
                orig_color: m.color.clone(),
                orig_label: label,
                orig_had_empty_note: m.note.as_deref() == Some(""),
                extra: m.extra.clone(),
            },
        );
        out.push(Marker {
            url: String::new(),
            author: String::new(),
            custom_color: None,
            id,
            start: frame_to_tick(m.frame, seq_fps),
            duration,
            name: m.name.clone(),
            comment: m.note.clone().unwrap_or_default(),
            kind: MarkerKind::Comment,
            color: label,
        });
    }
    out
}

// -------------------------------------------------------------------------------------------------
// project_to_edj helpers
// -------------------------------------------------------------------------------------------------

fn interp_to_key_ease(interp: Interpolation) -> KeyEase {
    match interp {
        Interpolation::Linear => KeyEase::Linear,
        Interpolation::Hold => KeyEase::Hold,
        Interpolation::Bezier
        | Interpolation::AutoBezier
        | Interpolation::ContinuousBezier
        | Interpolation::EaseIn
        | Interpolation::EaseOut => KeyEase::Ease,
    }
}

fn snap_keyframes(keyframes: &[Keyframe]) -> Vec<OrigKeyframeSnap> {
    keyframes
        .iter()
        .filter_map(|k| {
            let (v0, v1) = match k.value {
                ParamValue::Float(v) if v.is_finite() => (v, 0.0),
                ParamValue::Vec2(v) if v.x.is_finite() && v.y.is_finite() => (v.x, v.y),
                _ => return None,
            };
            Some(OrigKeyframeSnap { time: k.time.0, v0, v1, ease: interp_to_key_ease(k.interp) })
        })
        .collect()
}

fn capture_orig_keyframes(effects: &[EffectInstance]) -> BTreeMap<String, Vec<OrigKeyframeSnap>> {
    let mut out = BTreeMap::new();
    for (eff_id, param_id) in [
        ("motion", "scale"),
        ("motion", "position"),
        ("motion", "rotation"),
        ("opacity", "opacity"),
        ("volume", "level"),
    ] {
        if let Some(p) = effects.iter().find(|e| e.effect == eff_id).and_then(|e| e.param(param_id))
            && !p.keyframes.is_empty()
        {
            out.insert(param_id.to_string(), snap_keyframes(&p.keyframes));
        }
    }
    out
}

fn capture_orig_lumetri(effects: &[EffectInstance]) -> (Option<f64>, Option<f64>) {
    let Some(lumetri) = effects.iter().find(|e| e.effect == "lumetri") else {
        return (None, None);
    };
    let contrast = lumetri.param("contrast").and_then(|p| p.value.as_f64()).filter(|v| v.is_finite());
    let sat = lumetri.param("saturation").and_then(|p| p.value.as_f64()).filter(|v| v.is_finite());
    (contrast, sat)
}

fn graphic_item_to_edj_source(name: &str, width: u32, height: u32, rate: FrameRate) -> EdjSource {
    EdjSource {
        name: (!name.is_empty()).then(|| name.to_string()),
        kind: Some("graphic".to_string()),
        fps: Some(rate.as_f64()),
        dur: Some(0),
        w: Some(width),
        h: Some(height),
        alpha: Some(true),
        ..EdjSource::default()
    }
}

fn rebuild_sources(project: &Project, seq_fps: f64) -> (BTreeMap<String, EdjSource>, BTreeMap<ItemId, String>) {
    let mut sources: BTreeMap<String, EdjSource> = BTreeMap::new();
    let mut item_to_key: BTreeMap<ItemId, String> = BTreeMap::new();

    for (item_id, item) in &project.items {
        let (is_local_file, fallback_src) = match &item.kind {
            ItemKind::Media(mc) => {
                let has_meta_source = item.metadata.contains_key(META_SOURCE_JSON);
                let is_local = !has_meta_source && matches!(&mc.media, MediaRef::File { .. });
                (is_local, media_clip_to_edj_source(item, mc, seq_fps))
            }
            ItemKind::Graphic { width, height, rate } => {
                (false, graphic_item_to_edj_source(&item.name, *width, *height, *rate))
            }
            _ => continue,
        };
        let key = if let Some(k) = item.metadata.get(META_SRC_KEY) {
            k.clone()
        } else {
            allocate_source_key(&sources, &item.name, item_id.0, is_local_file)
        };
        let src = item
            .metadata
            .get(META_SOURCE_JSON)
            .and_then(|raw| serde_json::from_str::<EdjSource>(raw).ok())
            .unwrap_or(fallback_src);
        sources.insert(key.clone(), src);
        item_to_key.insert(*item_id, key);
    }

    (sources, item_to_key)
}

fn allocate_source_key(existing: &BTreeMap<String, EdjSource>, name: &str, fallback_id: u64, is_local_file: bool) -> String {
    let stem = if name.trim().is_empty() { format!("clip_{fallback_id}") } else { name.trim().to_string() };
    let base = if is_local_file && !stem.starts_with(LOCAL_PREFIX) {
        format!("{LOCAL_PREFIX}{stem}")
    } else {
        stem
    };
    let mut key = base.clone();
    let mut suffix = 1u32;
    while existing.contains_key(&key) {
        key = format!("{base}_{suffix}");
        suffix += 1;
    }
    key
}

fn media_clip_to_edj_source(item: &filmcraft_project::ProjectItem, mc: &MediaClip, seq_fps: f64) -> EdjSource {
    let file_path = match &mc.media {
        MediaRef::File { path } => Some(path.clone()),
        MediaRef::Generator(_) => None,
    };
    let is_local_file = file_path.is_some();
    let local_size = file_path
        .as_deref()
        .and_then(|p| mc.info.file_size.or_else(|| std::fs::metadata(p).ok().map(|m| m.len())));
    let fps = mc.info.video.as_ref().map(|v| v.frame_rate.as_f64()).unwrap_or(seq_fps);
    let is_still = mc.info.kind == MediaKind::Still;
    let is_audio = mc.info.kind == MediaKind::AudioOnly;
    let dur = if is_still {
        Some(0)
    } else if mc.info.duration > Tick::ZERO {
        Some(tick_to_frame(mc.info.duration, fps))
    } else {
        None
    };
    let w = mc
        .info
        .video
        .as_ref()
        .map(|v| v.width)
        .or(if is_audio || is_local_file { Some(0) } else { None });
    let h = mc
        .info
        .video
        .as_ref()
        .map(|v| v.height)
        .or(if is_audio || is_local_file { Some(0) } else { None });
    let alpha = mc.info.video.as_ref().and_then(|v| v.has_alpha.then_some(true));
    EdjSource {
        path: file_path.clone(),
        name: Some(item.name.clone()),
        fps: Some(fps),
        tc: mc.info.start_timecode,
        dur,
        w,
        h,
        alpha,
        local: is_local_file.then_some(true),
        local_path: file_path,
        local_size,
        media_kind: if is_still {
            Some("image".to_string())
        } else if is_audio {
            Some("audio".to_string())
        } else {
            None
        },
        ..EdjSource::default()
    }
}

#[allow(clippy::too_many_arguments)]
fn export_track_group(
    project: &Project,
    fc_tracks: &[Track],
    kind: TrackKind,
    seq: &Sequence,
    sidecar: Option<&EdjSidecar>,
    item_to_src_key: &BTreeMap<ItemId, String>,
    sources: &mut BTreeMap<String, EdjSource>,
    used_track_ids: &mut BTreeSet<String>,
    out_tracks: &mut BTreeMap<String, EdjTrack>,
) {
    let prefix = if kind == TrackKind::Video { 'V' } else { 'A' };
    let seq_fps = seq.settings.frame_rate.as_f64();

    for (idx, tr) in fc_tracks.iter().enumerate() {
        let tr_sc = sidecar.and_then(|s| s.tracks.get(&tr.id.0));
        let tid = match tr_sc {
            Some(sc) if !used_track_ids.contains(&sc.ct_track_id) => sc.ct_track_id.clone(),
            _ => next_free_track_id(prefix, idx + 1, used_track_ids),
        };
        used_track_ids.insert(tid.clone());

        let mut trans_by_to: BTreeMap<ClipId, &Transition> = BTreeMap::new();
        for t in &tr.transitions {
            if let Some(to_id) = t.to {
                trans_by_to.insert(to_id, t);
            }
        }

        let mut sorted_items = tr.items.clone();
        sorted_items.sort_by_key(|c| c.start);

        let mut edj_items: Vec<EdjItem> = Vec::with_capacity(sorted_items.len());
        let mut prev_clip_info: Option<(&TrackItem, Option<&EdjClipSidecar>, bool)> = None;
        for clip in &sorted_items {
            let src_key = resolve_clip_source_key(project, clip, item_to_src_key, sources, seq_fps);
            let src_entry = sources.get(&src_key);
            let src_fps = src_entry
                .and_then(|s| s.fps)
                .filter(|f| f.is_finite() && *f > 0.0)
                .unwrap_or(seq_fps);
            let src_dur = src_entry
                .filter(|s| s.media_kind.as_deref() != Some("image"))
                .and_then(|s| s.dur);
            let is_still = src_entry.is_some_and(|s| s.is_still() || s.is_design());
            let exact_sc = sidecar.and_then(|s| s.clips.get(&clip.id.0));
            let curr_rec = tick_to_frame(clip.start, seq_fps);

            let split_parent_sc = match (prev_clip_info, edj_items.last()) {
                (Some((prev_clip, prev_sc, prev_was_split)), Some(prev_item))
                    if is_split_continuation(
                        prev_clip,
                        prev_item,
                        prev_sc,
                        prev_was_split,
                        clip,
                        &src_key,
                        curr_rec,
                        exact_sc,
                        src_fps,
                        is_still,
                    ) =>
                {
                    Some(prev_sc)
                }
                _ => None,
            };
            let is_split = split_parent_sc.is_some();
            let resolved_sc = exact_sc.or_else(|| {
                resolve_fallback_sidecar(clip, &tid, &src_key, sidecar, split_parent_sc.flatten())
            });

            let mut item = clip_to_edj_item(clip, &tid, &src_key, seq, src_fps, src_dur, sidecar, exact_sc, resolved_sc);
            item.trans = trans_by_to.get(&clip.id).and_then(|t| transition_to_edj(t, seq_fps, kind));
            if is_split {
                if let Some(prev_item) = edj_items.last_mut() {
                    prev_item.fade_out = None;
                    prev_item.fade_in = prev_item.fade_in.map(|f| f.min(prev_item.len)).filter(|&f| f > 0);
                }
                item.fade_in = None;
                item.fade_out = item.fade_out.map(|f| f.min(item.len)).filter(|&f| f > 0);
            }
            edj_items.push(item);
            prev_clip_info = Some((clip, resolved_sc, is_split));
        }

        let name = if tr_sc.is_some_and(|sc| !sc.had_name) && tr.name == tid {
            None
        } else {
            Some(tr.name.clone())
        };
        let (hidden, enabled, mute) = match kind {
            TrackKind::Video => (
                if !tr.enabled { Some(true) } else { None },
                None,
                if tr.muted { Some(true) } else { None },
            ),
            TrackKind::Audio => (
                None,
                if !tr.enabled { Some(false) } else { None },
                if tr.muted { Some(true) } else { None },
            ),
        };

        out_tracks.insert(
            tid,
            EdjTrack {
                name,
                items: edj_items,
                mute,
                hidden,
                locked: if tr.locked { Some(true) } else { None },
                enabled,
                extra: tr_sc.map(|sc| sc.extra.clone()).unwrap_or_default(),
            },
        );
    }
}

fn next_free_track_id(prefix: char, preferred_num: usize, used: &BTreeSet<String>) -> String {
    let pref = format!("{prefix}{preferred_num}");
    if !used.contains(&pref) {
        return pref;
    }
    let mut n = 1usize;
    loop {
        let candidate = format!("{prefix}{n}");
        if !used.contains(&candidate) {
            return candidate;
        }
        n += 1;
    }
}

fn resolve_clip_source_key(
    project: &Project,
    clip: &TrackItem,
    item_to_src_key: &BTreeMap<ItemId, String>,
    sources: &mut BTreeMap<String, EdjSource>,
    seq_fps: f64,
) -> String {
    if let Some(k) = item_to_src_key.get(&clip.item) {
        return k.clone();
    }
    let pi_opt = project.item(clip.item);
    let is_local_file = pi_opt.is_some_and(|pi| {
        !pi.metadata.contains_key(META_SOURCE_JSON)
            && pi.as_media().is_some_and(|mc| matches!(mc.media, MediaRef::File { .. }))
    });
    let key = allocate_source_key(sources, &clip.name, clip.item.0, is_local_file);
    let src = pi_opt
        .and_then(|pi| match &pi.kind {
            ItemKind::Media(mc) => Some(media_clip_to_edj_source(pi, mc, seq_fps)),
            ItemKind::Graphic { width, height, rate } => Some(graphic_item_to_edj_source(&pi.name, *width, *height, *rate)),
            _ => None,
        })
        .unwrap_or_else(|| EdjSource { name: Some(clip.name.clone()), ..EdjSource::default() });
    sources.insert(key.clone(), src);
    key
}

/// Whole source frame for `EdjItem::in_frame`, flooring instead of rounding up if rounding would push a valid clip past `src_dur`.
fn whole_source_in(tick: Tick, src_fps: f64, len: i64, speed: f64, seq_fps: f64, src_dur: Option<i64>, freeze: bool) -> f64 {
    let mut f = tick_to_frame(tick, src_fps).max(0);
    if !freeze
        && let Some(dur) = src_dur.filter(|&d| d > 0)
        && seq_fps > 0.0
        && src_fps > 0.0
    {
        let rate = (src_fps / seq_fps) * if speed.is_finite() && speed > 0.0 { speed } else { 1.0 };
        let need = ((len as f64) * rate - 1e-6).ceil() as i64;
        let src_rate = fps_to_frame_rate(src_fps);
        let fd = src_rate.frame_duration().0 as f64;
        let exact_in = if fd > 0.0 { tick.0 as f64 / fd } else { f as f64 };
        if f + need > dur && exact_in + (len as f64) * rate <= dur as f64 + 1e-3 {
            f = src_rate.frame_at(tick).max(0);
        }
    }
    f as f64
}

fn extract_graphic_layers(clip: &TrackItem) -> (Vec<EffectInstance>, Option<filmcraft_project::graphic_design::GraphicMeta>) {
    let layers: Vec<EffectInstance> = clip.effects.iter().filter(|e| filmcraft_project::graphic::is_layer(e)).cloned().collect();
    let meta = clip.graphic.as_deref().filter(|m| !m.is_empty()).cloned();
    (layers, meta)
}

#[allow(clippy::too_many_arguments)]
fn is_split_continuation(
    prev_clip: &TrackItem,
    prev_item: &EdjItem,
    prev_sc: Option<&EdjClipSidecar>,
    prev_was_split: bool,
    curr_clip: &TrackItem,
    curr_src_key: &str,
    curr_rec: i64,
    curr_exact_sc: Option<&EdjClipSidecar>,
    src_fps: f64,
    is_still: bool,
) -> bool {
    if curr_exact_sc.is_some() || prev_item.src != curr_src_key {
        return false;
    }
    if (prev_clip.speed - curr_clip.speed).abs() > 1e-6
        || prev_clip.reverse != curr_clip.reverse
        || prev_clip.frame_hold.is_some() != curr_clip.frame_hold.is_some()
    {
        return false;
    }
    if curr_rec < prev_item.end() {
        return false;
    }
    let src_frame_ticks = fps_to_frame_rate(src_fps).frame_duration().0.max(1);
    let shortened = prev_was_split || prev_sc.is_some_and(|sc| prev_item.len < sc.item.len);
    if prev_clip.frame_hold.is_some() {
        return curr_rec == prev_item.end() && prev_clip.frame_hold == curr_clip.frame_hold && shortened;
    }
    if is_still && curr_clip.source_in == prev_clip.source_in {
        return curr_rec == prev_item.end() && shortened;
    }
    let speed = prev_clip.speed.abs();
    if prev_clip.reverse {
        let right_consumed = (curr_clip.duration.0 as f64 * speed).round() as i64;
        let expected_prev_in = curr_clip.source_in.0.saturating_add(right_consumed);
        prev_clip.source_in > curr_clip.source_in && (prev_clip.source_in.0 - expected_prev_in).abs() <= src_frame_ticks
    } else {
        let left_consumed = (prev_clip.duration.0 as f64 * speed).round() as i64;
        let expected_curr_in = prev_clip.source_in.0.saturating_add(left_consumed);
        curr_clip.source_in > prev_clip.source_in && (curr_clip.source_in.0 - expected_curr_in).abs() <= src_frame_ticks
    }
}

fn resolve_fallback_sidecar<'a>(
    clip: &TrackItem,
    tid: &str,
    src_key: &str,
    sidecar: Option<&'a EdjSidecar>,
    split_parent_sc: Option<&'a EdjClipSidecar>,
) -> Option<&'a EdjClipSidecar> {
    if let Some(sc) = split_parent_sc {
        return Some(sc);
    }
    let sc = sidecar?;
    if let Some(matched) = sc
        .clips
        .values()
        .find(|c| c.orig_tid == tid && c.item.src == src_key && c.orig_in_tick == clip.source_in.0)
    {
        return Some(matched);
    }
    sc.clip_fallbacks.get(&clip_fallback_key(tid, src_key))
}

#[allow(clippy::too_many_arguments)]
fn clip_to_edj_item(
    clip: &TrackItem,
    _tid: &str,
    src_key: &str,
    seq: &Sequence,
    src_fps: f64,
    src_dur: Option<i64>,
    sidecar: Option<&EdjSidecar>,
    exact_sc: Option<&EdjClipSidecar>,
    fallback_sc: Option<&EdjClipSidecar>,
) -> EdjItem {
    let seq_fps = seq.settings.frame_rate.as_f64();
    let rec = tick_to_frame(clip.start, seq_fps);
    let len = tick_to_frame(clip.duration, seq_fps).max(1);
    let snapped_in = whole_source_in(clip.source_in, src_fps, len, clip.speed, seq_fps, src_dur, clip.frame_hold.is_some());
    let (graphic_layers, graphic_meta) = extract_graphic_layers(clip);

    if let Some(clip_sc) = exact_sc {
        let mut item = clip_sc.item.clone();
        item.src = src_key.to_string();
        item.rec = rec;
        item.len = len;
        if clip.source_in.0 != clip_sc.orig_in_tick || item.in_frame.fract() != 0.0 {
            item.in_frame = snapped_in;
        }
        if (clip.speed - clip_sc.orig_speed).abs() > 1e-6 {
            item.speed = if (clip.speed - 1.0).abs() < 1e-6 { None } else { Some(clip.speed) };
        }
        if clip.reverse != clip_sc.orig_reverse {
            item.rev = if clip.reverse { Some(true) } else { None };
        }
        if clip.frame_hold.is_some() != clip_sc.orig_freeze {
            item.freeze = if clip.frame_hold.is_some() { Some(true) } else { None };
        }
        if clip.enabled != clip_sc.orig_enabled {
            item.enabled = if clip.enabled { None } else { Some(false) };
        }
        if (clip.gain_db - clip_sc.orig_gain_db).abs() > 1e-6 {
            let norm = item.norm_db.unwrap_or(0.0);
            let new_gain = round3(clip.gain_db - norm);
            item.gain_db = if new_gain.abs() < 1e-6 { None } else { Some(new_gain) };
        }
        if clip.link != clip_sc.orig_link {
            item.link = resolve_edj_link(clip.link, sidecar);
        }
        sync_edited_motion_opacity(clip, clip_sc, seq, src_fps, &mut item);
        sync_edited_grade(clip, Some(clip_sc), &mut item);
        item.graphic_layers = graphic_layers;
        item.graphic_meta = graphic_meta;
        return item;
    }

    let fb = fallback_sc;
    let mut item = EdjItem::new(src_key, rec, len, snapped_in);
    if let Some(fb_sc) = fb {
        item.grade = fb_sc.item.grade.clone();
        item.crop = fb_sc.item.crop.clone();
        item.flip = fb_sc.item.flip.clone();
        item.blend_mode = fb_sc.item.blend_mode.clone();
        item.color = fb_sc.item.color.clone();
        item.fade_in = fb_sc.item.fade_in;
        item.fade_out = fb_sc.item.fade_out;
        item.processing = fb_sc.item.processing.clone();
        item.extra = fb_sc.item.extra.clone();
        item.norm_db = fb_sc.item.norm_db;
    }
    if (clip.speed - 1.0).abs() > 1e-6 {
        item.speed = Some(clip.speed);
    }
    if clip.reverse {
        item.rev = Some(true);
    }
    if clip.frame_hold.is_some() {
        item.freeze = Some(true);
    }
    if !clip.enabled {
        item.enabled = Some(false);
    }
    let norm = item.norm_db.unwrap_or(0.0);
    let user_gain = round3(clip.gain_db - norm);
    if user_gain.abs() > 1e-6 {
        item.gain_db = Some(user_gain);
    }
    item.link = resolve_edj_link(clip.link, sidecar);
    extract_fresh_motion_opacity(clip, seq, src_fps, fb, &mut item);
    sync_edited_grade(clip, fb, &mut item);
    item.graphic_layers = graphic_layers;
    item.graphic_meta = graphic_meta;
    item
}

fn resolve_edj_link(link: Option<u64>, sidecar: Option<&EdjSidecar>) -> Option<EdjLink> {
    let id = link?;
    if let Some(orig) = sidecar.and_then(|s| s.links.get(&id)) {
        return Some(orig.clone());
    }
    Some(EdjLink::Str(format!("l{id}")))
}

fn keyframes_changed(param_name: &str, keyframes: &[Keyframe], clip_sc: &EdjClipSidecar) -> bool {
    let orig = clip_sc.orig_keys.get(param_name).map(Vec::as_slice).unwrap_or(&[]);
    let cur = snap_keyframes(keyframes);
    if cur.len() != orig.len() {
        return true;
    }
    cur.iter().zip(orig.iter()).any(|(a, b)| {
        a.time != b.time
            || a.ease != b.ease
            || (a.v0 - b.v0).abs() > 1e-4
            || (a.v1 - b.v1).abs() > 1e-4
    })
}

fn extract_scalar_keyframes(
    keyframes: &[Keyframe],
    src_fps: f64,
    map_val: impl Fn(f64) -> f64,
) -> Vec<EdjKey> {
    let mut out: Vec<EdjKey> = keyframes
        .iter()
        .filter_map(|k| {
            let v = k.value.as_f64().filter(|x| x.is_finite())?;
            let frame = tick_to_fractional_frame(k.time, src_fps);
            Some(EdjKey(frame, round3(map_val(v)), interp_to_key_ease(k.interp)))
        })
        .collect();
    out.sort_by(|a, b| a.0.total_cmp(&b.0));
    out
}

fn extract_position_keyframes(
    keyframes: &[Keyframe],
    src_fps: f64,
    w: f64,
    h: f64,
) -> (Vec<EdjKey>, Vec<EdjKey>) {
    let mut pan_keys = Vec::with_capacity(keyframes.len());
    let mut tilt_keys = Vec::with_capacity(keyframes.len());
    for k in keyframes {
        let Some(pos) = k.value.as_vec2().filter(|v| v.x.is_finite() && v.y.is_finite()) else {
            continue;
        };
        let frame = tick_to_fractional_frame(k.time, src_fps);
        let ease = interp_to_key_ease(k.interp);
        pan_keys.push(EdjKey(frame, round3(pos.x - w / 2.0), ease));
        tilt_keys.push(EdjKey(frame, round3(h / 2.0 - pos.y), ease));
    }
    pan_keys.sort_by(|a, b| a.0.total_cmp(&b.0));
    tilt_keys.sort_by(|a, b| a.0.total_cmp(&b.0));
    (pan_keys, tilt_keys)
}

fn set_or_prune_key_prop(item: &mut EdjItem, prop: KeyProp, keys: Vec<EdjKey>) {
    if keys.is_empty() {
        prune_key_prop(item, prop);
    } else {
        item.keys.get_or_insert_with(BTreeMap::new).insert(prop, keys);
    }
}

fn scale_to_edj_zoom(scale: f64, overscan: f64, item: &EdjItem) -> Option<f64> {
    let z = round3(scale / (100.0 * sanitize_scale_overscan(overscan)));
    let framing_uses_none = matches!(
        item.extra.get("frame").and_then(Value::as_str),
        Some("inset" | "fill")
    );
    if !framing_uses_none && (z - 1.0).abs() < 1e-6 { None } else { Some(z) }
}

fn restore_orig_key_prop(fb_sc: &EdjClipSidecar, item: &mut EdjItem, prop: KeyProp) {
    if let Some(orig_keys) = fb_sc.item.keys.as_ref().and_then(|m| m.get(&prop)) {
        set_or_prune_key_prop(item, prop, orig_keys.clone());
    }
}

fn sync_edited_motion_opacity(
    clip: &TrackItem,
    clip_sc: &EdjClipSidecar,
    seq: &Sequence,
    src_fps: f64,
    item: &mut EdjItem,
) {
    let w = f64::from(seq.settings.width);
    let h = f64::from(seq.settings.height);
    if let Some(motion) = clip.effect("motion") {
        if let Some(p) = motion.param("scale") {
            if let Some(scale) = p.value.as_f64()
                && (scale - clip_sc.orig_scale).abs() > 1e-4
            {
                item.zoom = scale_to_edj_zoom(scale, clip_sc.orig_scale_overscan, item);
            }
            if keyframes_changed("scale", &p.keyframes, clip_sc) {
                let keys = extract_scalar_keyframes(&p.keyframes, src_fps, |v| v / 100.0);
                set_or_prune_key_prop(item, KeyProp::Zoom, keys);
            }
        }
        if let Some(p) = motion.param("position") {
            if let Some(pos) = p.value.as_vec2()
                && pos.x.is_finite()
                && pos.y.is_finite()
            {
                if (pos.x - clip_sc.orig_pos[0]).abs() > 1e-3 {
                    let pan = round3(pos.x - w / 2.0);
                    item.pan = if pan.abs() < 1e-6 { None } else { Some(pan) };
                }
                if (pos.y - clip_sc.orig_pos[1]).abs() > 1e-3 {
                    let tilt = round3(h / 2.0 - pos.y);
                    item.tilt = if tilt.abs() < 1e-6 { None } else { Some(tilt) };
                }
            }
            if keyframes_changed("position", &p.keyframes, clip_sc) {
                let (pan_keys, tilt_keys) = extract_position_keyframes(&p.keyframes, src_fps, w, h);
                set_or_prune_key_prop(item, KeyProp::Pan, pan_keys);
                set_or_prune_key_prop(item, KeyProp::Tilt, tilt_keys);
            }
        }
        if let Some(p) = motion.param("rotation") {
            if let Some(rot) = p.value.as_f64()
                && (rot - clip_sc.orig_rot).abs() > 1e-4
            {
                let r = round3(-rot);
                item.rot = if r.abs() < 1e-6 { None } else { Some(r) };
            }
            if keyframes_changed("rotation", &p.keyframes, clip_sc) {
                let keys = extract_scalar_keyframes(&p.keyframes, src_fps, |v| -v);
                set_or_prune_key_prop(item, KeyProp::Rot, keys);
            }
        }
    }
    if let Some(op_eff) = clip.effect("opacity") {
        if let Some(p) = op_eff.param("opacity") {
            if let Some(op) = p.value.as_f64()
                && (op - clip_sc.orig_opacity).abs() > 1e-4
            {
                let o = round3((op / 100.0).clamp(0.0, 1.0));
                item.opacity = if (o - 1.0).abs() < 1e-6 { None } else { Some(o) };
            }
            if keyframes_changed("opacity", &p.keyframes, clip_sc) {
                let keys = extract_scalar_keyframes(&p.keyframes, src_fps, |v| (v / 100.0).clamp(0.0, 1.0));
                set_or_prune_key_prop(item, KeyProp::Opacity, keys);
            }
        }
        if let Some(p) = op_eff.param("blend")
            && let ParamValue::Choice(choice) = p.value
            && choice != clip_sc.orig_blend
        {
            item.blend_mode = choice_to_blend_mode(choice).map(str::to_string);
        }
    }
    if let Some(vol) = clip.effect("volume")
        && let Some(p) = vol.param("level")
        && keyframes_changed("level", &p.keyframes, clip_sc)
    {
        let keys = extract_scalar_keyframes(&p.keyframes, src_fps, |v| v);
        set_or_prune_key_prop(item, KeyProp::GainDb, keys);
    }
}

fn sync_edited_grade(clip: &TrackItem, clip_sc: Option<&EdjClipSidecar>, item: &mut EdjItem) {
    let Some(lumetri) = clip.effect("lumetri") else { return };
    if !lumetri.enabled {
        return;
    }
    let c_fc = lumetri.param("contrast").and_then(|p| p.value.as_f64()).filter(|v| v.is_finite());
    let s_fc = lumetri.param("saturation").and_then(|p| p.value.as_f64()).filter(|v| v.is_finite());
    let orig_c = clip_sc.and_then(|sc| sc.orig_lumetri_contrast).unwrap_or(0.0);
    let orig_s = clip_sc.and_then(|sc| sc.orig_lumetri_sat).unwrap_or(100.0);
    let c_changed = c_fc.is_some_and(|v| (v - orig_c).abs() > 1e-4);
    let s_changed = s_fc.is_some_and(|v| (v - orig_s).abs() > 1e-4);
    if !c_changed && !s_changed {
        return;
    }
    let grade = item.grade.get_or_insert_with(EdjGrade::default);
    if c_changed
        && let Some(v) = c_fc
    {
        grade.contrast = round3(1.0 + v / 100.0);
    }
    if s_changed
        && let Some(v) = s_fc
    {
        grade.sat = round3(v / 100.0);
    }
}

fn prune_key_prop(item: &mut EdjItem, prop: KeyProp) {
    if let Some(map) = item.keys.as_mut() {
        map.remove(&prop);
        if map.is_empty() {
            item.keys = None;
        }
    }
}

fn sync_fresh_scalar_keyframes(
    param_name: &str,
    keyframes: &[Keyframe],
    src_fps: f64,
    fb: Option<&EdjClipSidecar>,
    item: &mut EdjItem,
    prop: KeyProp,
    map_val: impl Fn(f64) -> f64,
) {
    if let Some(fb_sc) = fb
        && !keyframes_changed(param_name, keyframes, fb_sc)
    {
        restore_orig_key_prop(fb_sc, item, prop);
    } else if !keyframes.is_empty() {
        let keys = extract_scalar_keyframes(keyframes, src_fps, map_val);
        set_or_prune_key_prop(item, prop, keys);
    }
}

fn extract_fresh_motion_opacity(
    clip: &TrackItem,
    seq: &Sequence,
    src_fps: f64,
    fb: Option<&EdjClipSidecar>,
    item: &mut EdjItem,
) {
    let w = f64::from(seq.settings.width);
    let h = f64::from(seq.settings.height);
    if let Some(motion) = clip.effect("motion") {
        if let Some(p) = motion.param("scale") {
            if let Some(scale) = p.value.as_f64() {
                if let Some(fb_sc) = fb {
                    item.zoom = if (scale - fb_sc.orig_scale).abs() <= 1e-4 {
                        fb_sc.item.zoom
                    } else {
                        scale_to_edj_zoom(scale, fb_sc.orig_scale_overscan, item)
                    };
                } else if (scale - 100.0).abs() > 1e-4 {
                    item.zoom = Some(round3(scale / 100.0));
                }
            }
            sync_fresh_scalar_keyframes("scale", &p.keyframes, src_fps, fb, item, KeyProp::Zoom, |v| v / 100.0);
        }
        if let Some(p) = motion.param("position") {
            if let Some(pos) = p.value.as_vec2()
                && pos.x.is_finite()
                && pos.y.is_finite()
            {
                let pan = round3(pos.x - w / 2.0);
                let tilt = round3(h / 2.0 - pos.y);
                if pan.abs() > 1e-3 {
                    item.pan = Some(pan);
                }
                if tilt.abs() > 1e-3 {
                    item.tilt = Some(tilt);
                }
            }
            if let Some(fb_sc) = fb
                && !keyframes_changed("position", &p.keyframes, fb_sc)
            {
                restore_orig_key_prop(fb_sc, item, KeyProp::Pan);
                restore_orig_key_prop(fb_sc, item, KeyProp::Tilt);
            } else if !p.keyframes.is_empty() {
                let (pan_keys, tilt_keys) = extract_position_keyframes(&p.keyframes, src_fps, w, h);
                set_or_prune_key_prop(item, KeyProp::Pan, pan_keys);
                set_or_prune_key_prop(item, KeyProp::Tilt, tilt_keys);
            }
        }
        if let Some(p) = motion.param("rotation") {
            if let Some(rot) = p.value.as_f64()
                && rot.abs() > 1e-4
            {
                item.rot = Some(round3(-rot));
            }
            sync_fresh_scalar_keyframes("rotation", &p.keyframes, src_fps, fb, item, KeyProp::Rot, |v| -v);
        }
    }
    if let Some(op_eff) = clip.effect("opacity") {
        if let Some(p) = op_eff.param("opacity") {
            if let Some(op) = p.value.as_f64()
                && (op - 100.0).abs() > 1e-4
            {
                item.opacity = Some(round3((op / 100.0).clamp(0.0, 1.0)));
            }
            sync_fresh_scalar_keyframes("opacity", &p.keyframes, src_fps, fb, item, KeyProp::Opacity, |v| {
                (v / 100.0).clamp(0.0, 1.0)
            });
        }
        if let Some(p) = op_eff.param("blend")
            && let ParamValue::Choice(choice) = p.value
        {
            if let Some(fb_sc) = fb {
                if choice != fb_sc.orig_blend {
                    item.blend_mode = choice_to_blend_mode(choice).map(str::to_string);
                }
            } else if let Some(mode) = choice_to_blend_mode(choice) {
                item.blend_mode = Some(mode.to_string());
            }
        }
    }
    if let Some(vol) = clip.effect("volume")
        && let Some(p) = vol.param("level")
    {
        sync_fresh_scalar_keyframes("level", &p.keyframes, src_fps, fb, item, KeyProp::GainDb, |v| v);
    }
}

fn transition_to_edj(tr: &Transition, seq_fps: f64, track_kind: TrackKind) -> Option<EdjTransition> {
    let kind = match tr.effect.effect.as_str() {
        "cross_dissolve" | "film_dissolve" | "additive_dissolve" => TransType::Dissolve,
        "dip_to_black" => TransType::DipBlack,
        "dip_to_white" => TransType::DipWhite,
        "constant_power" | "constant_gain" | "exponential_fade" => TransType::Crossfade,
        _ => match track_kind {
            TrackKind::Video => TransType::Dissolve,
            TrackKind::Audio => TransType::Crossfade,
        },
    };
    let at = match tr.align {
        TransitionAlign::CenterAtCut => TransAlign::Center,
        TransitionAlign::StartAtCut => TransAlign::Start,
        TransitionAlign::EndAtCut => TransAlign::End,
    };
    let len = tick_to_frame(tr.duration, seq_fps).max(1);
    Some(EdjTransition { kind, len, at, extra: BTreeMap::new() })
}

fn rebuild_markers(markers: &[Marker], seq_fps: f64, sidecar: Option<&EdjSidecar>) -> Vec<EdjMarker> {
    let mut out: Vec<EdjMarker> = markers
        .iter()
        .map(|m| {
            let m_sc = sidecar.and_then(|s| s.markers.get(&m.id.0));
            let color = match m_sc {
                Some(sc) if sc.orig_label == m.color => sc.orig_color.clone(),
                _ => label_to_edj_color(m.color).to_string(),
            };
            let note = if m.comment.is_empty() {
                if m_sc.is_some_and(|sc| sc.orig_had_empty_note) {
                    Some(String::new())
                } else {
                    None
                }
            } else {
                Some(m.comment.clone())
            };
            let dur_frames = if m.duration > Tick::ZERO {
                let d = tick_to_frame(m.duration, seq_fps);
                if d > 1 { Some(d) } else { None }
            } else {
                None
            };
            EdjMarker {
                frame: tick_to_frame(m.start, seq_fps),
                name: m.name.clone(),
                color,
                note,
                dur: dur_frames,
                extra: m_sc.map(|sc| sc.extra.clone()).unwrap_or_default(),
            }
        })
        .collect();
    out.sort_by_key(|m| m.frame);
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::edj::{EdjTimeline, EdjTimelineHeader, EdjTrack};
    use serde_json::json;

    fn base_timeline() -> EdjTimeline {
        let mut sources = BTreeMap::new();
        sources.insert(
            "a".to_string(),
            EdjSource {
                name: Some("clip_a.mp4".to_string()),
                fps: Some(30.0),
                dur: Some(300),
                w: Some(1920),
                h: Some(1080),
                ..EdjSource::default()
            },
        );
        sources.insert(
            "ov".to_string(),
            EdjSource {
                name: Some("card.webm".to_string()),
                fps: Some(30.0),
                dur: Some(150),
                w: Some(1080),
                h: Some(1920),
                alpha: Some(true),
                ..EdjSource::default()
            },
        );
        let mut tracks = BTreeMap::new();
        tracks.insert("V1".to_string(), EdjTrack::default());
        tracks.insert("V2".to_string(), EdjTrack::default());
        tracks.insert("A1".to_string(), EdjTrack::default());
        EdjTimeline {
            edj_version: Some(2),
            timeline: EdjTimelineHeader {
                name: Some("WS-13 test".to_string()),
                fps: 30.0,
                width: Some(1080),
                height: Some(1920),
                duration: None,
                processing: None,
                extra: BTreeMap::new(),
            },
            sources,
            tracks,
            markers: Vec::new(),
            captions: None,
            extra: BTreeMap::new(),
        }
    }

    #[test]
    fn alpha_source_sets_has_alpha_and_exports_back() {
        let mut tl = base_timeline();
        tl.tracks.get_mut("V2").unwrap().items.push(EdjItem::new("ov", 0, 90, 0.0));
        let (project, _) = edj_to_project_with_seq(&tl, &BTreeMap::new(), "test").unwrap();

        let ov_item = project
            .items
            .values()
            .find(|it| it.metadata.get(META_SRC_KEY).map(String::as_str) == Some("ov"))
            .expect("ov media item");
        let ItemKind::Media(mc) = &ov_item.kind else { panic!("expected Media") };
        assert!(mc.info.video.as_ref().unwrap().has_alpha);

        let a_item = project
            .items
            .values()
            .find(|it| it.metadata.get(META_SRC_KEY).map(String::as_str) == Some("a"))
            .expect("a media item");
        let ItemKind::Media(mc_a) = &a_item.kind else { panic!("expected Media") };
        assert!(!mc_a.info.video.as_ref().unwrap().has_alpha);

        let rebuilt = media_clip_to_edj_source(ov_item, mc, 30.0);
        assert_eq!(rebuilt.alpha, Some(true));
    }

    #[test]
    fn blend_mode_imports_and_roundtrips_after_edit() {
        let mut tl = base_timeline();
        let mut item = EdjItem::new("ov", 0, 90, 0.0);
        item.blend_mode = Some("screen".to_string());
        tl.tracks.get_mut("V2").unwrap().items.push(item);

        let (mut project, seq_id) = edj_to_project_with_seq(&tl, &BTreeMap::new(), "test").unwrap();
        {
            let seq = project.item(seq_id).unwrap().as_sequence().unwrap();
            let v2_clip = &seq.video_tracks[1].items[0];
            let op = v2_clip.effect("opacity").expect("opacity effect");
            assert_eq!(op.param("blend").unwrap().value, ParamValue::Choice(8)); // Screen
        }

        // Unedited roundtrip keeps "screen".
        let exported = project_to_edj(&project, seq_id, None).unwrap();
        assert_eq!(exported.tracks["V2"].items[0].blend_mode.as_deref(), Some("screen"));

        // Editing blend choice in FilmCraft to Multiply (3) syncs back to "multiply".
        if let Some(ItemKind::Sequence(seq_arc)) = project.item_mut(seq_id).map(|i| &mut i.kind) {
            let seq = Arc::make_mut(seq_arc);
            seq.video_tracks[1].items[0]
                .effect_mut("opacity")
                .unwrap()
                .param_mut("blend")
                .unwrap()
                .value = ParamValue::Choice(3);
        }
        let exported2 = project_to_edj(&project, seq_id, None).unwrap();
        assert_eq!(exported2.tracks["V2"].items[0].blend_mode.as_deref(), Some("multiply"));
    }

    #[test]
    fn fade_in_and_fade_out_generate_video_and_audio_keyframes() {
        let mut tl = base_timeline();
        let mut v = EdjItem::new("a", 0, 90, 0.0);
        v.opacity = Some(0.8);
        v.fade_in = Some(15);
        v.fade_out = Some(15);
        tl.tracks.get_mut("V1").unwrap().items.push(v);

        let mut a = EdjItem::new("a", 0, 90, 0.0);
        a.fade_in = Some(10);
        a.fade_out = Some(20);
        tl.tracks.get_mut("A1").unwrap().items.push(a);

        let (project, seq_id) = edj_to_project_with_seq(&tl, &BTreeMap::new(), "test").unwrap();
        let seq = project.item(seq_id).unwrap().as_sequence().unwrap();

        let op_kfs = &seq.video_tracks[0].items[0].effect("opacity").unwrap().param("opacity").unwrap().keyframes;
        assert_eq!(op_kfs.len(), 4);
        assert_eq!(op_kfs[0].value.as_f64(), Some(0.0));
        assert!((op_kfs[1].value.as_f64().unwrap() - 80.0).abs() < 1e-6);
        assert!((op_kfs[2].value.as_f64().unwrap() - 80.0).abs() < 1e-6);
        assert_eq!(op_kfs[3].value.as_f64(), Some(0.0));

        let vol_kfs = &seq.audio_tracks[0].items[0].effect("volume").unwrap().param("level").unwrap().keyframes;
        assert_eq!(vol_kfs.len(), 4);
        assert_eq!(vol_kfs[0].value.as_f64(), Some(-60.0));
        assert_eq!(vol_kfs[1].value.as_f64(), Some(0.0));
        assert_eq!(vol_kfs[3].value.as_f64(), Some(-60.0));
    }

    #[test]
    fn asc_cdl_grade_crop_and_flip_bridge_to_effects() {
        let mut tl = base_timeline();
        let mut v = EdjItem::new("a", 0, 90, 0.0);
        v.grade = Some(EdjGrade {
            lift: [0.05, 0.0, -0.05],
            gamma: [1.0, 1.05, 0.95],
            gain: [1.2, 1.0, 0.9],
            offset: [0.05, 0.05, 0.05],
            contrast: 1.15,
            sat: 1.25,
            ..EdjGrade::default()
        });
        v.crop = Some(EdjCrop::Rect([0.1, 0.05, 0.1, 0.05]));
        v.flip = Some("h".to_string());
        tl.tracks.get_mut("V1").unwrap().items.push(v);

        let (project, seq_id) = edj_to_project_with_seq(&tl, &BTreeMap::new(), "test").unwrap();
        let clip = &project.item(seq_id).unwrap().as_sequence().unwrap().video_tracks[0].items[0];

        let lum = clip.effect("lumetri").expect("lumetri effect");
        assert!((lum.param("contrast").unwrap().value.as_f64().unwrap() - 15.0).abs() < 1e-4);
        assert!((lum.param("saturation").unwrap().value.as_f64().unwrap() - 125.0).abs() < 1e-4);
        assert!(lum.param("exposure").unwrap().value.as_f64().unwrap() > 0.1);
        assert!(lum.param("wheel_shadows").unwrap().value.as_vec2().is_some());

        let crop = clip.effect("crop").expect("crop effect");
        assert!((crop.param("left").unwrap().value.as_f64().unwrap() - 10.0).abs() < 1e-4);
        assert!((crop.param("top").unwrap().value.as_f64().unwrap() - 5.0).abs() < 1e-4);

        assert!(clip.effect("horizontal_flip").is_some());
    }

    #[test]
    fn plan_framing_and_fx_bridge_to_filmcraft_effects() {
        let mut tl = base_timeline();
        let mut v = EdjItem::new("a", 0, 90, 0.0);
        v.extra.insert("frame".to_string(), json!("letterbox"));
        v.extra.insert(
            "fx".to_string(),
            json!([
                { "type": "punch", "at": 0.5, "amount": 1.25 },
                { "type": "blur", "at": 1.0, "dur": 0.5, "amount": 0.5 },
                { "type": "flash", "at": 0.0, "dur": 0.2 }
            ]),
        );
        tl.tracks.get_mut("V1").unwrap().items.push(v);

        let (project, seq_id) = edj_to_project_with_seq(&tl, &BTreeMap::new(), "test").unwrap();
        let clip = &project.item(seq_id).unwrap().as_sequence().unwrap().video_tracks[0].items[0];

        let crop = clip.effect("crop").expect("letterbox crop");
        assert!(crop.param("top").unwrap().value.as_f64().unwrap() > 0.0);
        assert!(crop.param("bottom").unwrap().value.as_f64().unwrap() > 0.0);

        let scale_kfs = &clip.effect("motion").unwrap().param("scale").unwrap().keyframes;
        assert!(scale_kfs.len() >= 2, "punch should emit scale keyframes");
        assert!(clip.effect("gaussian_blur").is_some());
        assert!(clip.effect("brightness_contrast").is_some());
    }

    #[test]
    fn shake_fx_roundtrip_is_idempotent_without_zoom_compounding() {
        let mut tl = base_timeline();
        let mut c0 = EdjItem::new("a", 0, 90, 0.0);
        c0.extra.insert(
            "fx".to_string(),
            json!([{ "type": "shake", "at": 0.2, "dur": 0.3, "amount": 0.5 }]),
        );
        let mut c1 = EdjItem::new("a", 90, 90, 90.0);
        c1.zoom = Some(1.25);
        c1.extra.insert(
            "fx".to_string(),
            json!([{ "type": "shake", "at": 0.1, "dur": 0.4, "amount": 0.75 }]),
        );
        tl.tracks.get_mut("V1").unwrap().items.extend([c0, c1]);

        let mut cur = tl;
        for round in 0..3 {
            let (project, seq_id) = edj_to_project_with_seq(&cur, &BTreeMap::new(), "shake").unwrap();
            let seq = project.item(seq_id).unwrap().as_sequence().unwrap();
            let s0 = seq.video_tracks[0].items[0]
                .effect("motion")
                .unwrap()
                .param("scale")
                .unwrap()
                .value
                .as_f64()
                .unwrap();
            let s1 = seq.video_tracks[0].items[1]
                .effect("motion")
                .unwrap()
                .param("scale")
                .unwrap()
                .value
                .as_f64()
                .unwrap();
            assert!((s0 - 110.0).abs() < 1e-4, "round {round}: clip 0 scale compounded to {s0}");
            assert!((s1 - 141.25).abs() < 1e-4, "round {round}: clip 1 scale compounded to {s1}");

            let saved = project_to_edj(&project, seq_id, Some(&cur)).unwrap();
            assert_eq!(saved.tracks["V1"].items[0].zoom, None, "round {round}: clip 0 base zoom drifted");
            assert_eq!(saved.tracks["V1"].items[0].keys, None, "round {round}: clip 0 synthetic shake keys leaked");
            assert_eq!(saved.tracks["V1"].items[1].zoom, Some(1.25), "round {round}: clip 1 base zoom drifted");
            assert_eq!(saved.tracks["V1"].items[1].keys, None, "round {round}: clip 1 synthetic shake keys leaked");
            cur = saved;
        }

        // Editing scale on a shake clip saves base zoom (dividing out shake overscan) and stays idempotent on reload.
        let (mut project, seq_id) = edj_to_project_with_seq(&cur, &BTreeMap::new(), "shake-edit").unwrap();
        if let Some(ItemKind::Sequence(seq_arc)) = project.item_mut(seq_id).map(|i| &mut i.kind) {
            let seq = Arc::make_mut(seq_arc);
            seq.video_tracks[0].items[0]
                .effect_mut("motion")
                .unwrap()
                .param_mut("scale")
                .unwrap()
                .value = ParamValue::Float(132.0); // 1.2 base zoom * 1.1 shake overscan
        }
        let saved_after_edit = project_to_edj(&project, seq_id, Some(&cur)).unwrap();
        assert_eq!(saved_after_edit.tracks["V1"].items[0].zoom, Some(1.2));

        let (reloaded, reloaded_seq) = edj_to_project_with_seq(&saved_after_edit, &BTreeMap::new(), "shake-reload").unwrap();
        let reloaded_scale = reloaded
            .item(reloaded_seq)
            .unwrap()
            .as_sequence()
            .unwrap()
            .video_tracks[0]
            .items[0]
            .effect("motion")
            .unwrap()
            .param("scale")
            .unwrap()
            .value
            .as_f64()
            .unwrap();
        assert!((reloaded_scale - 132.0).abs() < 1e-4, "reloaded scale was {reloaded_scale}");
        let resaved = project_to_edj(&reloaded, reloaded_seq, Some(&saved_after_edit)).unwrap();
        assert_eq!(resaved.tracks["V1"].items[0].zoom, Some(1.2));
    }

    #[test]
    fn split_clip_keeps_fade_in_on_left_fade_out_on_right_and_does_not_double_fades_or_insets() {
        let mut tl = base_timeline();
        let mut v = EdjItem::new("a", 0, 90, 0.0);
        v.fade_in = Some(15);
        v.fade_out = Some(20);
        v.extra.insert("frame".to_string(), json!("inset"));
        tl.tracks.get_mut("V1").unwrap().items.push(v);

        let mut a = EdjItem::new("a", 0, 90, 0.0);
        a.fade_in = Some(10);
        a.fade_out = Some(18);
        tl.tracks.get_mut("A1").unwrap().items.push(a);

        let (mut project, seq_id) = edj_to_project_with_seq(&tl, &BTreeMap::new(), "split-test").unwrap();
        let fps = tl.fps();

        // Simulate FilmCraft razor split at frame 45 on both V1[0] and A1[0].
        let right_v_id = ClipId(project.alloc_id());
        let right_a_id = ClipId(project.alloc_id());
        {
            let seq = project.sequence_mut(seq_id).unwrap();
            let cut = frame_to_tick(45, fps);

            let mut right_v = seq.video_tracks[0].items[0].clone();
            seq.video_tracks[0].items[0].duration = cut;
            right_v.id = right_v_id;
            right_v.start = cut;
            right_v.duration = frame_to_tick(45, fps);
            right_v.source_in = Tick(right_v.source_in.0 + cut.0);
            seq.video_tracks[0].items.insert(1, right_v);

            let mut right_a = seq.audio_tracks[0].items[0].clone();
            seq.audio_tracks[0].items[0].duration = cut;
            right_a.id = right_a_id;
            right_a.start = cut;
            right_a.duration = frame_to_tick(45, fps);
            right_a.source_in = Tick(right_a.source_in.0 + cut.0);
            seq.audio_tracks[0].items.insert(1, right_a);
        }

        let exported = project_to_edj(&project, seq_id, Some(&tl)).unwrap();
        let v_items = &exported.tracks["V1"].items;
        assert_eq!(v_items.len(), 2);
        assert_eq!(v_items[0].fade_in, Some(15));
        assert_eq!(v_items[0].fade_out, None, "left split half must drop fade_out");
        assert_eq!(v_items[0].keys, None, "left split half must not duplicate fades into keys");
        assert_eq!(v_items[0].extra.get("frame"), Some(&json!("inset")));
        assert_eq!(v_items[0].zoom, None, "left split half must not write zoom on top of inset");

        assert_eq!(v_items[1].fade_in, None, "right split half must drop fade_in");
        assert_eq!(v_items[1].fade_out, Some(20));
        assert_eq!(v_items[1].keys, None, "right split half must not duplicate fades into keys");
        assert_eq!(v_items[1].extra.get("frame"), Some(&json!("inset")));
        assert_eq!(v_items[1].zoom, None, "right split half must not write zoom=0.75 on top of inset");

        let a_items = &exported.tracks["A1"].items;
        assert_eq!(a_items.len(), 2);
        assert_eq!(a_items[0].fade_in, Some(10));
        assert_eq!(a_items[0].fade_out, None, "left audio split half must drop fade_out");
        assert_eq!(a_items[0].keys, None);
        assert_eq!(a_items[1].fade_in, None, "right audio split half must drop fade_in");
        assert_eq!(a_items[1].fade_out, Some(18));
        assert_eq!(a_items[1].keys, None, "right audio split half must not duplicate fades into keys");

        // Reloading and splitting into 3 pieces keeps fade_in on piece 0, neither on piece 1, fade_out on piece 2.
        let (reloaded, r_seq_id) = edj_to_project_with_seq(&exported, &BTreeMap::new(), "split-reload").unwrap();
        let r_seq = reloaded.item(r_seq_id).unwrap().as_sequence().unwrap();
        assert_eq!(r_seq.video_tracks[0].items[0].effect("opacity").unwrap().param("opacity").unwrap().keyframes.len(), 2);
        assert_eq!(r_seq.video_tracks[0].items[1].effect("opacity").unwrap().param("opacity").unwrap().keyframes.len(), 2);
        assert!((r_seq.video_tracks[0].items[1].effect("motion").unwrap().param("scale").unwrap().value.as_f64().unwrap() - 75.0).abs() < 1e-4);

        // 3-way split on original project (split right half again at frame 70)
        let third_v_id = ClipId(project.alloc_id());
        {
            let seq = project.sequence_mut(seq_id).unwrap();
            let mid_len = frame_to_tick(25, fps);
            let mut third_v = seq.video_tracks[0].items[1].clone();
            seq.video_tracks[0].items[1].duration = mid_len;
            third_v.id = third_v_id;
            third_v.start = frame_to_tick(70, fps);
            third_v.duration = frame_to_tick(20, fps);
            third_v.source_in = Tick(third_v.source_in.0 + mid_len.0);
            seq.video_tracks[0].items.insert(2, third_v);
        }
        let exported3 = project_to_edj(&project, seq_id, Some(&tl)).unwrap();
        let v3 = &exported3.tracks["V1"].items;
        assert_eq!(v3.len(), 3);
        assert_eq!((v3[0].fade_in, v3[0].fade_out, v3[0].zoom), (Some(15), None, None));
        assert_eq!((v3[1].fade_in, v3[1].fade_out, v3[1].zoom), (None, None, None));
        assert_eq!((v3[2].fade_in, v3[2].fade_out, v3[2].zoom), (None, Some(20), None));
    }

    #[test]
    fn duplicate_clip_preserves_fades_insets_and_shake_without_doubling() {
        let mut tl = base_timeline();
        let mut v = EdjItem::new("a", 0, 90, 0.0);
        v.fade_in = Some(12);
        v.fade_out = Some(15);
        v.extra.insert("frame".to_string(), json!("inset"));
        v.extra.insert(
            "fx".to_string(),
            json!([{ "type": "shake", "at": 0.1, "dur": 0.3, "amount": 0.5 }]),
        );
        tl.tracks.get_mut("V1").unwrap().items.push(v);

        let mut a = EdjItem::new("a", 0, 90, 0.0);
        a.fade_in = Some(10);
        a.fade_out = Some(12);
        tl.tracks.get_mut("A1").unwrap().items.push(a);

        let (mut project, seq_id) = edj_to_project_with_seq(&tl, &BTreeMap::new(), "dup-test").unwrap();
        let fps = tl.fps();

        // Simulate FilmCraft duplicate (Option-drag / copy_items) placed immediately adjacent at rec = 90.
        let dup_v_id = ClipId(project.alloc_id());
        let dup_a_id = ClipId(project.alloc_id());
        {
            let seq = project.sequence_mut(seq_id).unwrap();
            let mut dup_v = seq.video_tracks[0].items[0].clone();
            dup_v.id = dup_v_id;
            dup_v.start = frame_to_tick(90, fps);
            seq.video_tracks[0].items.push(dup_v);

            let mut dup_a = seq.audio_tracks[0].items[0].clone();
            dup_a.id = dup_a_id;
            dup_a.start = frame_to_tick(90, fps);
            seq.audio_tracks[0].items.push(dup_a);
        }

        let exported = project_to_edj(&project, seq_id, Some(&tl)).unwrap();
        let v_items = &exported.tracks["V1"].items;
        assert_eq!(v_items.len(), 2);
        for (idx, it) in v_items.iter().enumerate() {
            assert_eq!(it.fade_in, Some(12), "V1[{idx}] fade_in");
            assert_eq!(it.fade_out, Some(15), "V1[{idx}] fade_out");
            assert_eq!(it.keys, None, "V1[{idx}] must not double fades or shake into keys");
            assert_eq!(it.extra.get("frame"), Some(&json!("inset")), "V1[{idx}] frame");
            assert_eq!(it.zoom, None, "V1[{idx}] must not write inset/shake scale into zoom");
        }

        let a_items = &exported.tracks["A1"].items;
        assert_eq!(a_items.len(), 2);
        for (idx, it) in a_items.iter().enumerate() {
            assert_eq!(it.fade_in, Some(10), "A1[{idx}] fade_in");
            assert_eq!(it.fade_out, Some(12), "A1[{idx}] fade_out");
            assert_eq!(it.keys, None, "A1[{idx}] must not double audio fades into keys");
        }

        // Reload -> Save again stays idempotent (75.0 inset * 1.1 shake = 82.5 scale on both clips).
        let (reloaded, r_seq_id) = edj_to_project_with_seq(&exported, &BTreeMap::new(), "dup-reload").unwrap();
        let r_seq = reloaded.item(r_seq_id).unwrap().as_sequence().unwrap();
        for (idx, clip) in r_seq.video_tracks[0].items.iter().enumerate() {
            let s = clip.effect("motion").unwrap().param("scale").unwrap().value.as_f64().unwrap();
            assert!((s - 82.5).abs() < 1e-4, "reloaded V1[{idx}] scale was {s}");
        }
        let resaved = project_to_edj(&reloaded, r_seq_id, Some(&exported)).unwrap();
        for (idx, it) in resaved.tracks["V1"].items.iter().enumerate() {
            assert_eq!(it.zoom, None, "resaved V1[{idx}] zoom");
            assert_eq!(it.keys, None, "resaved V1[{idx}] keys");
        }
    }
}

