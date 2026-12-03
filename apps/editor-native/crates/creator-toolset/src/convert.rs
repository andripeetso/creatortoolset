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
    EdjCaptions, EdjGrade, EdjItem, EdjKey, EdjLink, EdjMarker, EdjSource, EdjTimeline, EdjTimelineHeader, EdjTrack, EdjTransition, KeyEase, KeyProp,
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

#[derive(Clone, Debug, Serialize, Deserialize)]
struct EdjClipSidecar {
    item: EdjItem,
    orig_in_tick: i64,
    orig_speed: f64,
    orig_reverse: bool,
    orig_freeze: bool,
    orig_enabled: bool,
    orig_gain_db: f64,
    orig_link: Option<u64>,
    orig_scale: f64,
    orig_pos: [f64; 2],
    orig_rot: f64,
    orig_opacity: f64,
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
    for tr in edj.tracks.values() {
        for it in &tr.items {
            if !src_item_ids.contains_key(&it.src) {
                let stub = EdjSource { path: Some(it.src.clone()), ..EdjSource::default() };
                let id = add_media_item(project, &it.src, &stub, media_map.get(&it.src), fps, audio_used_srcs.contains(&it.src))?;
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
    used_on_audio: bool,
) -> Result<ItemId, ConvertError> {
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

    let src_fps = src.fps.filter(|f| f.is_finite() && *f > 0.0).unwrap_or(tl_fps);
    let rate = fps_to_frame_rate(src_fps);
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
            has_alpha: src.is_design(),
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

    let (effects, orig_scale, orig_pos, orig_rot, orig_opacity) = match kind {
        TrackKind::Video => build_video_effects(edj, it, src_fps),
        TrackKind::Audio => (build_audio_effects(it, src_fps), 100.0, [0.0, 0.0], 0.0, 100.0),
    };

    let orig_keys = capture_orig_keyframes(&effects);
    let (orig_lumetri_contrast, orig_lumetri_sat) = capture_orig_lumetri(&effects);

    let clip_sc = EdjClipSidecar {
        item: it.clone(),
        orig_in_tick: source_in.0,
        orig_speed: speed,
        orig_reverse: reverse,
        orig_freeze: freeze,
        orig_enabled: enabled,
        orig_gain_db: total_gain_db,
        orig_link: link_u64,
        orig_scale,
        orig_pos,
        orig_rot,
        orig_opacity,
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
        scale_to_frame: false,
        essential: None,
        multicam: None,
        time_interpolation: filmcraft_project::TimeInterpolation::default(),
        maintain_pitch: false,
        hold_filters: false,
        field_options: None,
        source_channels: Vec::new(),
        audio_stream: 0,
        graphic: None,
    }
}

fn build_video_effects(edj: &EdjTimeline, it: &EdjItem, src_fps: f64) -> (Vec<EffectInstance>, f64, [f64; 2], f64, f64) {
    let mut effects = effect::intrinsic_video();
    let w = f64::from(edj.width());
    let h = f64::from(edj.height());
    let scale = it.zoom.unwrap_or(1.0) * 100.0;
    let pos_x = w / 2.0 + it.pan.unwrap_or(0.0);
    let pos_y = h / 2.0 - it.tilt.unwrap_or(0.0);
    let rot = -it.rot.unwrap_or(0.0);
    let opacity = it.opacity.unwrap_or(1.0) * 100.0;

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

    if let Some(op_eff) = effects.iter_mut().find(|e| e.effect == "opacity")
        && let Some(p) = op_eff.param_mut("opacity")
    {
        p.value = ParamValue::Float(opacity);
        apply_scalar_keyframes(p, it, KeyProp::Opacity, src_fps, |v| v * 100.0);
    }

    if let Some(grade) = &it.grade
        && let Some(lumetri) = build_lumetri_from_grade(grade)
    {
        effects.push(lumetri);
    }

    (effects, scale, [pos_x, pos_y], rot, opacity)
}

fn build_audio_effects(it: &EdjItem, src_fps: f64) -> Vec<EffectInstance> {
    let mut effects = effect::intrinsic_audio();
    if let Some(vol) = effects.iter_mut().find(|e| e.effect == "volume")
        && let Some(p) = vol.param_mut("level")
    {
        apply_scalar_keyframes(p, it, KeyProp::GainDb, src_fps, |v| v);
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

fn build_lumetri_from_grade(grade: &EdjGrade) -> Option<EffectInstance> {
    let mut inst = find_effect("lumetri")?.instance();
    if let Some(p) = inst.param_mut("contrast") {
        p.value = ParamValue::Float(((grade.contrast - 1.0) * 100.0).clamp(-100.0, 100.0));
    }
    if let Some(p) = inst.param_mut("saturation") {
        p.value = ParamValue::Float((grade.sat * 100.0).clamp(0.0, 200.0));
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

fn rebuild_sources(project: &Project, seq_fps: f64) -> (BTreeMap<String, EdjSource>, BTreeMap<ItemId, String>) {
    let mut sources: BTreeMap<String, EdjSource> = BTreeMap::new();
    let mut item_to_key: BTreeMap<ItemId, String> = BTreeMap::new();

    for (item_id, item) in &project.items {
        let ItemKind::Media(mc) = &item.kind else { continue };
        let has_meta_source = item.metadata.contains_key(META_SOURCE_JSON);
        let is_local_file = !has_meta_source && matches!(&mc.media, MediaRef::File { .. });
        let key = if let Some(k) = item.metadata.get(META_SRC_KEY) {
            k.clone()
        } else {
            allocate_source_key(&sources, &item.name, item_id.0, is_local_file)
        };
        let src = item
            .metadata
            .get(META_SOURCE_JSON)
            .and_then(|raw| serde_json::from_str::<EdjSource>(raw).ok())
            .unwrap_or_else(|| media_clip_to_edj_source(item, mc, seq_fps));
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
    EdjSource {
        path: file_path.clone(),
        name: Some(item.name.clone()),
        fps: Some(fps),
        tc: mc.info.start_timecode,
        dur,
        w,
        h,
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

        let mut edj_items = Vec::with_capacity(sorted_items.len());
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
            let mut item = clip_to_edj_item(clip, &tid, &src_key, seq, src_fps, src_dur, sidecar);
            item.trans = trans_by_to.get(&clip.id).and_then(|t| transition_to_edj(t, seq_fps, kind));
            edj_items.push(item);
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
        .and_then(|pi| pi.as_media().map(|mc| media_clip_to_edj_source(pi, mc, seq_fps)))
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

fn clip_to_edj_item(
    clip: &TrackItem,
    tid: &str,
    src_key: &str,
    seq: &Sequence,
    src_fps: f64,
    src_dur: Option<i64>,
    sidecar: Option<&EdjSidecar>,
) -> EdjItem {
    let seq_fps = seq.settings.frame_rate.as_f64();
    let rec = tick_to_frame(clip.start, seq_fps);
    let len = tick_to_frame(clip.duration, seq_fps).max(1);
    let snapped_in = whole_source_in(clip.source_in, src_fps, len, clip.speed, seq_fps, src_dur, clip.frame_hold.is_some());

    if let Some(clip_sc) = sidecar.and_then(|s| s.clips.get(&clip.id.0)) {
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
        return item;
    }

    let fb = sidecar.and_then(|s| s.clip_fallbacks.get(&clip_fallback_key(tid, src_key)));
    let mut item = EdjItem::new(src_key, rec, len, snapped_in);
    if let Some(fb_sc) = fb {
        item.grade = fb_sc.item.grade.clone();
        item.crop = fb_sc.item.crop.clone();
        item.flip = fb_sc.item.flip.clone();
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
    extract_fresh_motion_opacity(clip, seq, src_fps, &mut item);
    sync_edited_grade(clip, fb, &mut item);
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
    snap_keyframes(keyframes) != orig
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
                let z = round3(scale / 100.0);
                item.zoom = if (z - 1.0).abs() < 1e-6 { None } else { Some(z) };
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
    if let Some(op_eff) = clip.effect("opacity")
        && let Some(p) = op_eff.param("opacity")
    {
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

fn extract_fresh_motion_opacity(clip: &TrackItem, seq: &Sequence, src_fps: f64, item: &mut EdjItem) {
    let w = f64::from(seq.settings.width);
    let h = f64::from(seq.settings.height);
    if let Some(motion) = clip.effect("motion") {
        if let Some(p) = motion.param("scale") {
            if let Some(scale) = p.value.as_f64()
                && (scale - 100.0).abs() > 1e-4
            {
                item.zoom = Some(round3(scale / 100.0));
            }
            if !p.keyframes.is_empty() {
                let keys = extract_scalar_keyframes(&p.keyframes, src_fps, |v| v / 100.0);
                set_or_prune_key_prop(item, KeyProp::Zoom, keys);
            }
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
            if !p.keyframes.is_empty() {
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
            if !p.keyframes.is_empty() {
                let keys = extract_scalar_keyframes(&p.keyframes, src_fps, |v| -v);
                set_or_prune_key_prop(item, KeyProp::Rot, keys);
            }
        }
    }
    if let Some(op_eff) = clip.effect("opacity")
        && let Some(p) = op_eff.param("opacity")
    {
        if let Some(op) = p.value.as_f64()
            && (op - 100.0).abs() > 1e-4
        {
            item.opacity = Some(round3((op / 100.0).clamp(0.0, 1.0)));
        }
        if !p.keyframes.is_empty() {
            let keys = extract_scalar_keyframes(&p.keyframes, src_fps, |v| (v / 100.0).clamp(0.0, 1.0));
            set_or_prune_key_prop(item, KeyProp::Opacity, keys);
        }
    }
    if let Some(vol) = clip.effect("volume")
        && let Some(p) = vol.param("level")
        && !p.keyframes.is_empty()
    {
        let keys = extract_scalar_keyframes(&p.keyframes, src_fps, |v| v);
        set_or_prune_key_prop(item, KeyProp::GainDb, keys);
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
