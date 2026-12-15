//! A frame of a design as a video: its layers drawn once per frame of the video, as a PNG export of the same frame
//! draws them, with the page's Motion timeline at that moment and the videos that fill its layers played from their
//! start. FigCraft's own `motion.export` needs keyframes and holds a video fill on its first picture; a slide with a
//! video behind its words has no keyframes and is nothing without the video playing.
//!
//! The host asks over the control channel ([`control`]): `designer.moving` for which frames move, `designer.video`
//! to draw one, asked again until it is done so the host can show how far it is.
//!
//! A movie on its way in is copied first as the Designer plays it ([`playable`]).
//!
//! An AI that builds a design from its shell has the same through `ct-designer` ([`cli`]): a movie's copy, a frame as
//! a video, and a frame at one moment of it to look at.

use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::ffi::{OsStr, OsString};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::task::{Poll, Waker};
use std::time::Duration;

use figcraft_doc::anim::motion;
use figcraft_doc::color::{ImagePaint, PaintKind};
use figcraft_doc::{Document, ExportSetting, Node, NodeId, NodeKind, geom};
use figcraft_engine::DocState;
use figcraft_engine::cmd::animation::LaidOutText;
use figcraft_engine::cmd::file::{drawn_layers, export_area, load};
use figcraft_format::video::Mp4Encoder;
use figcraft_render::Live;
use serde_json::{Value, json};

use crate::video_audio::{self, Mix};

/// How long a frame plays, and at how many pictures a second.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Length {
    pub ms: u32,
    pub fps: u32,
}

/// A hidden group hides its children too. A movie can reveal a layer that starts transparent.
pub(super) fn visible(node: &Node, animated: bool) -> bool {
    node.visible && (node.opacity > 0.0 || (animated && node.motion.animates(motion::AnimProperty::Opacity)))
}

/// Position in the paint stack, counted from the top, and the playable fill or stroke.
pub(super) fn videos<'a>(doc: &'a Document, node: &'a Node) -> impl Iterator<Item = (usize, &'a ImagePaint)> {
    node.fills.iter().chain(&node.strokes).rev().enumerate().filter_map(|(index, paint)| {
        let PaintKind::Image(image) = &paint.kind else { return None };
        (paint.visible && paint.opacity > 0.0 && figcraft_render::images::is_video(&image.image, doc.images.get(&image.image))).then_some((index, image))
    })
}

pub(super) fn bounds(doc: &Document, id: NodeId) -> Option<geom::Rect> {
    let mut area = doc.world_bounds(id)?;
    for parent in doc.ancestors(id) {
        if doc.node(parent).is_some_and(|n| n.clip && n.kind.is_frame_like()) {
            area = area.intersect(doc.world_bounds(parent)?);
        }
    }
    (area.area() > 0.0).then_some(area)
}

/// One walk of this slide, even on a page with many slides. Counting movies needs no video players.
#[derive(Default)]
struct Contents<'a> {
    animated: bool,
    narration_ms: u32,
    clips: Vec<&'a ImagePaint>,
}

impl<'a> Contents<'a> {
    fn of(doc: &'a Document, frame: NodeId) -> Self {
        let mut contents = Self::default();
        // A page soundtrack belongs to its slides, not loose shapes on the canvas.
        if doc.node(frame).is_some_and(|n| matches!(n.kind, NodeKind::Frame) && visible(n, true)) {
            contents.narration_ms = video_audio::tracks(doc, frame).map(|t| t.end_ms()).max().unwrap_or_default();
        }
        contents.visit(doc, frame, false);
        contents
    }

    fn visit(&mut self, doc: &'a Document, id: NodeId, moving_parent: bool) {
        let Some(node) = doc.node(id).filter(|node| visible(node, true)) else { return };
        self.animated |= !node.motion.is_empty() || crate::motion::moving(node);
        // A layer moving into its frame can start completely outside it.
        let moves = moving_parent || !node.motion.is_empty() || crate::motion::moving(node);
        let mut fills = videos(doc, node).peekable();
        if fills.peek().is_some() && (moves || bounds(doc, id).is_some()) {
            self.clips.extend(fills.map(|(_, image)| image));
        }
        for &child in &node.children {
            self.visit(doc, child, moves);
        }
    }
}

/// The inspector caches track presence by content hash. Export reads the selected snapshot independently.
pub(super) fn audio_status(doc: &Document, frame: NodeId, cache: &mut HashMap<String, bool>) -> Option<video_audio::Status> {
    let contents = Contents::of(doc, frame);
    let ms = plan(doc, frame, &contents)?.ms;
    Some(Mix::new(doc, frame, ms, &contents.clips, |hash| *cache.entry(hash.to_owned()).or_insert_with(|| has_audio(doc, hash))).status)
}

fn has_audio(doc: &Document, hash: &str) -> bool {
    doc.images.get(hash).and_then(|data| data.bytes()).is_some_and(|bytes| video_audio::has_track(&bytes))
}

/// Use the animation timeline or the longest video, extended through the last audible track.
/// Choosing to export without sound keeps the same pictures and duration.
fn plan(doc: &Document, frame: NodeId, contents: &Contents<'_>) -> Option<Length> {
    inherited_plan(doc, frame, contents).map(|base| crate::motion::timing(doc, frame, base))
}

fn inherited_plan(doc: &Document, frame: NodeId, contents: &Contents<'_>) -> Option<Length> {
    let page = doc.page_of(frame)?;
    let animated = contents.animated;
    if let Some(timeline) = doc.timelines.get(&page).filter(|_| animated) {
        return Some(Length { ms: timeline.duration_ms.max(contents.narration_ms), fps: timeline.fps });
    }
    let longest = contents
        .clips
        .iter()
        .filter_map(|image| figcraft_render::images::video_timing(&image.image, doc.images.get(&image.image)))
        .max_by(|a, b| a.0.total_cmp(&b.0));
    let Some((secs, per_frame)) = longest else {
        let timeline = doc.timelines.get(&page).copied().unwrap_or_default();
        let ms = if animated { timeline.duration_ms.max(contents.narration_ms) } else { contents.narration_ms };
        return (ms > 0).then_some(Length { ms, fps: timeline.fps });
    };
    let mut fps = (1.0 / per_frame).round().clamp(1.0, 240.0) as u32;
    // a phone's 60 a second is twice the pictures to draw, for a video no feed plays smoother than 30
    while fps > 30 {
        fps /= 2;
    }
    let ms = (secs * 1000.0).round().max(1.0) as u32;
    Some(Length { ms: ms.max(contents.narration_ms), fps })
}

/// How long `frame` plays; `None` for a still.
pub fn length(doc: &Document, frame: NodeId) -> Option<Length> {
    plan(doc, frame, &Contents::of(doc, frame))
}

/// A layer and its outermost frame share one slide. A loose movie has no slide.
pub(super) fn slide(doc: &Document, layer: NodeId) -> Option<NodeId> {
    doc.ancestors(layer).into_iter().rev().chain([layer]).find(|id| doc.node(*id).is_some_and(|n| matches!(n.kind, NodeKind::Frame)))
}

/// Name the files on the Export button before a save or a render. Count the same top-level
/// frames as the saved slide list, once per edit, never once per playback frame.
#[derive(Default)]
pub struct ExportSummary {
    key: Option<(u64, NodeId, u64)>,
    frames: HashSet<NodeId>,
    moving: HashSet<NodeId>,
    selection: Vec<NodeId>,
    selected: Vec<NodeId>,
}

impl ExportSummary {
    fn refresh(&mut self, ds: &DocState) -> Option<()> {
        let key = (ds.uid, ds.page, ds.revision);
        if self.key != Some(key) {
            if ds.interaction.is_some() {
                return None;
            }
            self.frames.clear();
            self.moving.clear();
            self.selection.clear();
            for id in ds.doc.top_frames(ds.page) {
                if ds.doc.node(id).is_some_and(|node| matches!(node.kind, NodeKind::Frame)) {
                    self.frames.insert(id);
                    let contents = Contents::of(&ds.doc, id);
                    if contents.animated || !contents.clips.is_empty() || contents.narration_ms > 0 {
                        self.moving.insert(id);
                    }
                }
            }
            self.key = Some(key);
        }
        Some(())
    }

    pub fn for_design(&mut self, ds: &DocState) -> Option<Value> {
        let path = ds.path.as_ref()?;
        self.refresh(ds)?;
        let mut summary = json!({"path": path, "frames": self.frames.len(), "videos": self.moving.len()});
        // Selection changes don't advance the document revision. A section contributes its
        // slides, a layer its containing slide, and a loose backdrop nothing (even on its own).
        if !ds.selection.is_empty() && self.selection != ds.selection {
            self.selection.clone_from(&ds.selection);
            let selected = &mut self.selected;
            selected.clear();
            for &id in &ds.selection {
                if ds.doc.node(id).is_some_and(|n| matches!(n.kind, NodeKind::Section { .. })) {
                    selected.extend(ds.doc.frames_in(id));
                } else if let Some(frame) = ds.doc.top_level_frame(id) {
                    selected.push(frame);
                }
            }
            selected.retain(|id| self.frames.contains(id));
            selected.sort_unstable();
            selected.dedup();
        }
        if !ds.selection.is_empty() {
            summary["selectedVideos"] = json!(self.selected.iter().filter(|id| self.moving.contains(id)).count());
            summary["selected"] = json!(self.selected);
        }
        Some(summary)
    }

    /// Only offer a single MP4 when the whole selection belongs to one moving slide.
    pub fn selected(&mut self, ds: &DocState) -> Option<NodeId> {
        let (&first, rest) = ds.selection.split_first()?;
        let frame = slide(&ds.doc, first)?;
        self.refresh(ds)?;
        (self.moving.contains(&frame) && rest.iter().all(|&id| slide(&ds.doc, id) == Some(frame))).then_some(frame)
    }
}

/// A presentation can wait for a click. A movie has no click, so its clips play from the start.
/// Only copy the document when a layer needs that change, once for the entire render.
fn for_export(doc: &Document, frame: NodeId) -> Cow<'_, Document> {
    let mut copy = Cow::Borrowed(doc);
    // A narration tail holds the video's last picture. A longer animation can still
    // intentionally loop a video. Apply the same playback flags to the mixer below.
    let narration = video_audio::tracks(doc, frame).map(|t| t.end_ms()).max().unwrap_or_default();
    let hold = |image: &ImagePaint| {
        narration > 0
            && image.video.looping
            && figcraft_render::images::video_timing(&image.image, doc.images.get(&image.image))
                .is_some_and(|(seconds, _)| seconds * 1000.0 < f64::from(narration))
    };
    for id in doc.subtree(frame) {
        let Some(node) = doc.node(id) else { continue };
        if !node.fills.iter().chain(&node.strokes).any(|p| matches!(&p.kind, PaintKind::Image(i) if !i.video.autoplay || hold(i))) {
            continue;
        }
        if let Ok(node) = copy.to_mut().get_mut(id) {
            for paint in node.fills.iter_mut().chain(&mut node.strokes) {
                if let PaintKind::Image(image) = &mut paint.kind {
                    image.video.autoplay = true;
                    if hold(image) {
                        image.video.looping = false;
                    }
                }
            }
        }
    }
    copy
}

/// `frame` as it shows `secs` into its video: the page's timeline at that moment when keyframes move its layers
/// (`animated`), and the videos that fill its layers played that far. Its own area, as its PNG has it.
fn picture(doc: &Document, frame: NodeId, animated: bool, secs: f64) -> Result<figcraft_render::Pixmap, String> {
    scaled_picture(doc, frame, animated, secs, 1.0)
}

pub fn preview(doc: &Document, frame: NodeId, animated: bool, secs: f64, scale: f64) -> Result<figcraft_render::Pixmap, String> {
    scaled_picture(&for_export(doc, frame), frame, animated, secs, scale)
}

fn scaled_picture(doc: &Document, frame: NodeId, animated: bool, secs: f64, scale: f64) -> Result<figcraft_render::Pixmap, String> {
    let page = doc.page_of(frame).ok_or("this frame is not in the document")?;
    let setting = ExportSetting::default();
    let area = export_area(doc, &[frame], &setting).ok_or("this frame has nothing to draw")?;
    let moved = if animated {
        let mut at = motion::evaluate_measured(doc, page, secs * 1000.0, &LaidOutText);
        crate::motion::evaluate(&mut at, frame, secs * 1000.0)?;
        Some(at)
    } else {
        None
    };
    let at = moved.as_ref().unwrap_or(doc);
    let live = Live { time: secs, pointer: None };
    let mut picture = figcraft_render::render_area_at(at, &drawn_layers(at, &[frame], &setting), area, scale, live)
        .ok_or_else(|| format!("the frame could not be drawn {secs} seconds in"))?;
    figcraft_render::to_srgb(&mut picture, at.color_profile);
    Ok(picture)
}

/// `frame` as a PNG of the moment `secs` into its video: what one picture of [`mp4`] shows, to look at.
pub fn still(doc: &Document, frame: NodeId, secs: f64) -> Result<Vec<u8>, String> {
    let animated = Contents::of(doc, frame).animated;
    figcraft_render::encode_png(&picture(&for_export(doc, frame), frame, animated, secs.max(0.0))?)
}

pub fn preview_audio(doc: &Document, frame: NodeId, ms: u32) -> Result<Vec<u8>, String> {
    let contents = Contents::of(doc, frame);
    Mix::new(doc, frame, ms, &contents.clips, |hash| has_audio(doc, hash)).mix(doc, None, ms)
}

/// `frame` as an H.264 MP4 at its own size, with what it holds: `{ms, fps, frames, width, height, audio}`. `progress` hears
/// (pictures drawn, pictures in all) after each one, and stops the work by answering `false`.
pub fn mp4(doc: &Document, frame: NodeId, progress: &dyn Fn(u32, u32) -> bool) -> Result<(Vec<u8>, Value), String> {
    let source = doc;
    let doc = for_export(doc, frame);
    let contents = Contents::of(&doc, frame);
    let Length { ms, fps } = plan(&doc, frame, &contents).ok_or("nothing in this frame moves")?;
    let count = ((f64::from(ms) * f64::from(fps) / 1000.0).round() as u32).max(1);
    let mut video: Option<Mp4Encoder> = None;
    for i in 0..count {
        let picture = picture(&doc, frame, contents.animated, f64::from(i) / f64::from(fps))?;
        let encoder = match &mut video {
            Some(encoder) => encoder,
            None => video.insert(Mp4Encoder::new(picture.width(), picture.height(), fps)?),
        };
        encoder.push(&figcraft_render::to_rgba8(&picture))?;
        if !progress(i + 1, count) {
            return Err("The video was stopped.".into());
        }
    }
    let video = video.ok_or("the video has no pictures")?;
    let (width, height) = video.size();
    let bytes = video.finish(u64::from(ms))?;
    let mix = Mix::new(&doc, frame, ms, &contents.clips, |hash| has_audio(&doc, hash));
    let bytes = mix.render(source, bytes, ms)?;
    Ok((bytes, json!({"ms": ms, "fps": fps, "frames": count, "width": width, "height": height, "audio": mix.status.included})))
}

/// The videos of one export being drawn on a thread of their own.
#[derive(Default)]
struct Job {
    /// Which of the videos is being drawn (from 1), of how many.
    video: AtomicU32,
    videos: AtomicU32,
    /// How many of its pictures are drawn, of how many.
    drawn: AtomicU32,
    of: AtomicU32,
    stop: AtomicBool,
    ended: Mutex<Option<Result<Value, String>>>,
}

/// The exports being drawn, by the folder each writes its videos to.
static JOBS: Mutex<Option<HashMap<PathBuf, Arc<Job>>>> = Mutex::new(None);

/// Each of `frames` that moves, as `<folder>/<its id>.mp4`, from the document read once: `{videos: [{id, path, ms,
/// fps, frames, width, height}]}`.
fn draw(document: &Path, frames: &[NodeId], folder: &Path, job: &Job) -> Result<Value, String> {
    let (doc, _) = load(&document.to_string_lossy()).map_err(|e| e.to_string())?;
    let moving: Vec<NodeId> = frames.iter().copied().filter(|frame| length(&doc, *frame).is_some()).collect();
    job.videos.store(moving.len() as u32, Ordering::Relaxed);
    let mut videos = Vec::new();
    for (n, frame) in moving.iter().enumerate() {
        job.drawn.store(0, Ordering::Relaxed);
        job.of.store(0, Ordering::Relaxed);
        job.video.store(n as u32 + 1, Ordering::Relaxed);
        let (bytes, mut info) = mp4(&doc, *frame, &|drawn, of| {
            job.drawn.store(drawn, Ordering::Relaxed);
            job.of.store(of, Ordering::Relaxed);
            !job.stop.load(Ordering::Relaxed)
        })?;
        let path = folder.join(format!("{}.mp4", frame.0));
        std::fs::write(&path, bytes).map_err(|e| format!("the video could not be written: {e}"))?;
        info["id"] = json!(frame.0);
        info["path"] = json!(path);
        videos.push(info);
    }
    Ok(json!({"videos": videos}))
}

fn path_of(params: &Value, key: &str) -> Result<PathBuf, String> {
    params.get(key).and_then(Value::as_str).filter(|path| !path.is_empty()).map(PathBuf::from).ok_or_else(|| format!("`{key}`: a path"))
}

fn frames_of(params: &Value) -> Result<Vec<NodeId>, String> {
    let ids = params.get("ids").and_then(Value::as_array).ok_or("`ids`: the frames' ids")?;
    ids.iter().map(|id| id.as_u64().map(NodeId).ok_or_else(|| "`ids`: the frames' ids".to_string())).collect()
}

/// The control channel's own methods, answered here instead of by the Designer's window; `None` for any other.
///
/// - `designer.moving {document, ids}` → `{frames: [{id, ms, fps}]}`: which of these frames of the saved document
///   move, and for how long.
/// - `designer.video {document, ids, folder}` → `{done: false, video, videos, drawn, of}` while the frames among
///   `ids` that move are drawn (which video of how many, how many of its pictures of how many), then once
///   `{done: true, videos: [{id, path, ms, …}]}` with each MP4 in `folder`. The first call starts it, reading the
///   document once for all of them; `stop: true` ends it early.
pub fn control(method: &str, params: &Value) -> Option<Result<Value, String>> {
    match method {
        "designer.poster" => Some((|| {
            let (doc, _) = load(&path_of(params, "document")?.to_string_lossy()).map_err(|e| e.to_string())?;
            let frame = NodeId(params["frame"].as_u64().ok_or("Missing frame")?);
            let Some(ms) = crate::motion::poster(&doc, frame) else { return Ok(json!({"drawn": false})) };
            let bytes = still(&doc, frame, f64::from(ms) / 1000.0)?;
            figcraft_format::write_file_atomic(&path_of(params, "path")?, &bytes).map_err(|e| e.to_string())?;
            Ok(json!({"drawn": true, "ms": ms}))
        })()),
        "designer.moving" => Some((|| {
            let (doc, _) = load(&path_of(params, "document")?.to_string_lossy()).map_err(|e| e.to_string())?;
            let mut tracks = HashMap::new();
            let moving = frames_of(params)?.into_iter().filter_map(|id| {
                let Length { ms, fps } = length(&doc, id)?;
                let mut frame = json!({"id": id.0, "ms": ms, "fps": fps});
                if let Some(ms) = crate::motion::poster(&doc, id) {
                    frame["poster"] = json!(ms);
                }
                if params["checkAudio"] == true {
                    frame["audio"] = json!(audio_status(&doc, id, &mut tracks)?.included);
                }
                Some(frame)
            });
            Ok(json!({"frames": moving.collect::<Vec<_>>()}))
        })()),
        "designer.video" => Some((|| {
            let folder = path_of(params, "folder")?;
            let mut jobs = JOBS.lock().unwrap_or_else(PoisonError::into_inner);
            let jobs = jobs.get_or_insert_default();
            if params.get("stop").and_then(Value::as_bool) == Some(true) {
                if let Some(job) = jobs.remove(&folder) {
                    job.stop.store(true, Ordering::Relaxed);
                }
                return Ok(json!({"done": true, "stopped": true}));
            }
            if let Some(job) = jobs.get(&folder).cloned() {
                let Some(ended) = job.ended.lock().unwrap_or_else(PoisonError::into_inner).take() else {
                    let at = |count: &AtomicU32| count.load(Ordering::Relaxed);
                    return Ok(json!({"done": false, "video": at(&job.video), "videos": at(&job.videos), "drawn": at(&job.drawn), "of": at(&job.of)}));
                };
                jobs.remove(&folder);
                let mut said = ended?;
                said["done"] = json!(true);
                return Ok(said);
            }
            let (document, frames) = (path_of(params, "document")?, frames_of(params)?);
            let job = Arc::new(Job::default());
            let (working, to) = (Arc::clone(&job), folder.clone());
            std::thread::Builder::new()
                .name("designer-video".into())
                .spawn(move || {
                    // a panic in the engine must still end the job, or the host would ask about it for ever
                    let ended = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| draw(&document, &frames, &to, &working)))
                        .unwrap_or_else(|_| Err("The video could not be drawn.".into()));
                    *working.ended.lock().unwrap_or_else(PoisonError::into_inner) = Some(ended);
                })
                .map_err(|e| e.to_string())?;
            jobs.insert(folder, job);
            Ok(json!({"done": false, "video": 0, "videos": 0, "drawn": 0, "of": 0}))
        })()),
        _ => None,
    }
}

/// How long a copy made for the Designer is kept: it reads a file within moments of being given it.
const COPY_KEPT: Duration = Duration::from_secs(600);

/// Where those copies wait.
fn copies() -> PathBuf {
    std::env::temp_dir().join("creator-toolset-designer-movies")
}

/// A new Designer can start while another host is still importing a converted movie.
pub fn sweep() {
    let Ok(entries) = std::fs::read_dir(copies()) else { return };
    for entry in entries.flatten() {
        let since = entry.metadata().and_then(|about| about.modified()).ok().and_then(|at| at.elapsed().ok());
        if since.is_some_and(|since| since >= COPY_KEPT) {
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
}

/// Whether `path` names a movie as a phone or a camera writes them.
pub fn is_movie(path: &Path) -> bool {
    path.extension().and_then(OsStr::to_str).is_some_and(|ext| ["mp4", "mov", "m4v"].iter().any(|movie| ext.eq_ignore_ascii_case(movie)))
}

/// One run of the system's own converter: `source` copied to `copy` within `preset`'s size, H.264, upright, its sound
/// kept; `more` are its other arguments. False where there is no converter (anything but a Mac) and for a file it
/// can't read.
fn avconvert(source: &Path, copy: &Path, preset: &str, more: &[String]) -> bool {
    Command::new("/usr/bin/avconvert")
        .arg("--source")
        .arg(source)
        .arg("--output")
        .arg(copy)
        .args(["--preset", preset, "--replace"])
        .args(more)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|status| status.success())
}

/// A video file's picture size, as the Designer reads it.
fn size_of(movie: &Path) -> Option<(u32, u32)> {
    std::fs::read(movie).ok().and_then(|bytes| figcraft_format::video::size(&bytes))
}

/// The copy of the movie at `source` the Designer is given, written to `copy`.
/// At most 1080p: a frame is 1080 wide, and the Designer keeps a video whole in the document and in
/// memory. But a movie filmed lying down comes out 1080 high, and filling a tall frame stretches that soft. When it
/// had more, it is copied again with up to 4K kept: about four times the bytes, and half as slow again to export.
fn convert(source: &Path, copy: &Path) -> bool {
    const LARGE: &str = "Preset3840x2160";
    if !avconvert(source, copy, "Preset1920x1080", &[]) {
        return false;
    }
    if size_of(copy).is_some_and(|(w, h)| w > h && (h == 1080 || w == 1920)) {
        // only the converter knows a movie's size upright: a moment of it copied large says whether there was more
        let probe = copy.with_extension("probe.mp4");
        let had_more = avconvert(source, &probe, LARGE, &["--duration".into(), "0.1".into()]) && size_of(&probe).is_some_and(|(_, h)| h > 1080);
        let _ = std::fs::remove_file(&probe);
        // beside the copy, then over it: the smaller one stays when the larger can't be made
        let large = copy.with_extension("large.mp4");
        if had_more && avconvert(source, &large, LARGE, &[]) {
            let _ = std::fs::rename(&large, copy);
        }
        let _ = std::fs::remove_file(&large);
    }
    true
}

/// A movie as the Designer takes it. A phone films HEVC, lying on its side and often in 4K; the Designer plays H.264
/// and keeps a video whole in the document and in memory. So the system's own converter makes a copy (H.264,
/// upright, at most 1080p, its sound kept), under the movie's own name since a layer is named after its file, and
/// that copy is what the Designer is given. A file that is no movie, and a movie the converter can't read, is given
/// as it is: the Designer says itself why it can't play one.
pub fn playable(path: &Path) -> PathBuf {
    static NEXT: AtomicU32 = AtomicU32::new(0);
    if !is_movie(path) {
        return path.to_path_buf();
    }
    sweep();
    let folder = copies().join(format!("{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
    let copy = folder.join(format!("{}.mp4", path.file_stem().unwrap_or_default().to_string_lossy()));
    let converted = std::fs::create_dir_all(&folder).is_ok() && convert(path, &copy);
    if converted {
        return copy;
    }
    let _ = std::fs::remove_dir_all(&folder);
    path.to_path_buf()
}

/// `work` on a thread of its own, as a future: the window keeps drawing while a movie is copied.
fn on_thread<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> impl Future<Output = T> {
    let slot = Arc::new(Mutex::new((None::<T>, None::<Waker>)));
    let theirs = Arc::clone(&slot);
    std::thread::spawn(move || {
        let made = work();
        let mut slot = theirs.lock().unwrap_or_else(PoisonError::into_inner);
        slot.0 = Some(made);
        if let Some(waker) = slot.1.take() {
            waker.wake();
        }
    });
    std::future::poll_fn(move |cx| {
        let mut slot = slot.lock().unwrap_or_else(PoisonError::into_inner);
        match slot.0.take() {
            Some(made) => Poll::Ready(made),
            None => {
                slot.1 = Some(cx.waker().clone());
                Poll::Pending
            }
        }
    })
}

/// Each of `paths` as the Designer takes it ([`playable`]), off the asking thread when one of them is a movie.
pub async fn playable_all(paths: Vec<PathBuf>) -> Vec<PathBuf> {
    if !paths.iter().any(|path| is_movie(path)) {
        return paths;
    }
    on_thread(move || paths.iter().map(|path| playable(path)).collect()).await
}

/// What follows `--name` on a command line, by name.
type Flags = HashMap<String, Vec<OsString>>;

/// A command line's one file and its `--name value` pairs; `known` are the names it takes.
fn parsed(args: &[OsString], known: &[&str]) -> Result<(PathBuf, Flags), String> {
    let (mut file, mut flags, mut rest) = (None, Flags::new(), args.iter());
    while let Some(arg) = rest.next() {
        match arg.to_str().and_then(|arg| arg.strip_prefix("--")) {
            Some(name) if known.contains(&name) => {
                let value = rest.next().ok_or_else(|| format!("--{name} needs a value"))?;
                flags.entry(name.to_string()).or_default().push(value.clone());
            }
            Some(name) => return Err(format!("--{name} is not one of --{}", known.join(", --"))),
            None if file.is_none() => file = Some(PathBuf::from(arg)),
            None => return Err(format!("{} is one file too many", Path::new(arg).display())),
        }
    }
    Ok((file.ok_or("name the file to read")?, flags))
}

/// `--name`'s value as seconds, when it is given.
fn seconds(flags: &Flags, name: &str) -> Result<Option<f64>, String> {
    let Some(given) = flags.get(name).and_then(|values| values.last()) else { return Ok(None) };
    let secs = given.to_str().and_then(|secs| secs.parse::<f64>().ok()).filter(|secs| secs.is_finite() && *secs >= 0.0);
    secs.map(Some).ok_or_else(|| format!("--{name}: seconds, such as 2.5"))
}

/// avconvert can trim with an edit list. The picture decoder reads the samples before the cut
/// while the audio decoder starts at the cut. Encode the requested interval on both tracks.
fn trim(source: &Path, out: &Path, start: f64, duration: Option<f64>) -> Result<(), String> {
    let io = |e| format!("Could not trim the movie: {e}");
    let temp = tempfile::Builder::new().suffix(".mp4").tempfile_in(out.parent().unwrap_or(Path::new("."))).map_err(io)?;
    let mut cmd = video_audio::ffmpeg();
    cmd.args(["-nostdin", "-v", "error", "-y", "-ss", &start.to_string(), "-i"]).arg(source);
    if let Some(seconds) = duration {
        cmd.args(["-t", &seconds.to_string()]);
    }
    // Match the upright 1080p and landscape 4K bounds of a full import, without upscaling.
    let scale = "scale='min(iw,if(gt(iw,ih),3840,1080))':'min(ih,if(gt(iw,ih),2160,1920))':force_original_aspect_ratio=decrease:force_divisible_by=2";
    let result = cmd
        .args(["-map", "0:v:0", "-map", "0:a:0?", "-vf", scale, "-c:v", "libx264", "-crf", "17", "-pix_fmt", "yuv420p", "-c:a", "aac"])
        .arg(temp.path())
        .output()
        .map_err(io)?;
    if !result.status.success() || size_of(temp.path()).is_none() {
        return Err(format!("Could not trim the movie. {}", String::from_utf8_lossy(&result.stderr).trim()));
    }
    temp.persist(out).map_err(|e| io(e.error))?;
    Ok(())
}

fn movie_command(args: &[OsString]) -> Result<Value, String> {
    let (file, flags) = parsed(args, &["out", "start", "duration"])?;
    let out = flags.get("out").and_then(|values| values.last()).map(PathBuf::from).ok_or("--out: where the copy goes, such as clip.mp4")?;
    let start = seconds(&flags, "start")?.unwrap_or_default();
    let duration = seconds(&flags, "duration")?;
    if !file.is_file() {
        return Err(format!("{} is not a file", file.display()));
    }
    // the converter writes over what is at --out: never over the person's own footage
    if out.canonicalize().is_ok_and(|out| file.canonicalize().is_ok_and(|file| file == out)) {
        return Err(format!("--out names the movie itself: give the copy another name, {} stays as it is", file.display()));
    }
    if start > 0.0 || duration.is_some() {
        trim(&file, &out, start, duration)?;
    } else if !convert(&file, &out) {
        return Err(format!("{} could not be converted: the converter is the Mac's own, and reads MP4, MOV and M4V files", file.display()));
    }
    Ok(json!({"path": out}))
}

fn video_command(args: &[OsString]) -> Result<Value, String> {
    let (file, flags) = parsed(args, &["frame", "out", "at", "font"])?;
    for font in flags.get("font").into_iter().flatten() {
        let bytes = std::fs::read(font).map_err(|e| format!("{}: {e}", Path::new(font).display()))?;
        if figcraft_text::load_font_bytes(bytes).is_empty() {
            return Err(format!("{} is not a font file", Path::new(font).display()));
        }
    }
    // words are laid out in this computer's fonts too, as the Designer's window lays them out
    figcraft_text::scan_system_fonts_on_demand();
    let (doc, _) = load(&file.to_string_lossy()).map_err(|e| e.to_string())?;
    let Some(frame) = flags.get("frame").and_then(|values| values.last()) else {
        // A section is a board for arranging slides, never one movie of the entire board.
        let layers = doc
            .pages
            .iter()
            .copied()
            .flat_map(|page| std::iter::once(page).chain(doc.sections_in(page)))
            .filter_map(|id| doc.node(id))
            .flat_map(|parent| &parent.children)
            .filter(|id| !doc.node(**id).is_some_and(|node| matches!(node.kind, NodeKind::Section { .. })));
        let moving = layers.filter_map(|id| {
            let Length { ms, fps } = length(&doc, *id)?;
            Some(json!({"id": id.0, "name": doc.node(*id)?.name, "ms": ms, "fps": fps}))
        });
        return Ok(json!({"frames": moving.collect::<Vec<_>>()}));
    };
    let frame = frame.to_str().and_then(|id| id.parse().ok()).map(NodeId).ok_or("--frame: a frame's id, as `ct-designer info` lists them")?;
    let out = flags.get("out").and_then(|values| values.last()).map(PathBuf::from);
    let out = out.ok_or("--out: the file to write, .mp4 for the video, or .png with --at for one moment of it")?;
    let (bytes, mut info) = match seconds(&flags, "at")? {
        Some(at) => (still(&doc, frame, at)?, json!({"at": at})),
        None => mp4(&doc, frame, &|_, _| true)?,
    };
    std::fs::write(&out, bytes).map_err(|e| format!("{}: {e}", out.display()))?;
    info["path"] = json!(out);
    Ok(info)
}

/// What `ct-designer` does beside FigCraft's own command line, for an AI that builds a design with video in it from
/// its shell: `args` as the program got them after its own name; `None` for any other subcommand. Each answers one
/// line of JSON, or says why not and returns 1.
///
/// - `movie <file> --out <copy.mp4> [--start <seconds>] [--duration <seconds>]`: a movie, or a part of it, copied as
///   the Designer plays it ([`playable`]).
/// - `video <document>`: the frames that move, and how long each plays.
/// - `video <document> --frame <id> --out <file.mp4>`: that frame as a video.
/// - `video <document> --frame <id> --at <seconds> --out <file.png>`: that frame at one moment of it.
///
/// `video` takes `--font <file>` any number of times: a font the document's words are set in, loaded first.
pub fn cli(args: &[OsString], out: &mut dyn Write, err: &mut dyn Write) -> Option<i32> {
    let run = match args.first().and_then(|subcommand| subcommand.to_str()) {
        Some("sequence") => crate::motion::sequence::cli,
        Some("animate") => crate::motion::cli,
        Some("movie") => movie_command,
        Some("video") => video_command,
        _ => return None,
    };
    Some(match run(&args[1..]) {
        Ok(said) => {
            let _ = writeln!(out, "{said}");
            0
        }
        Err(why) => {
            let _ = writeln!(err, "error: {why}");
            1
        }
    })
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::time::Duration;

    use figcraft_doc::color::{ImageScaleMode, Paint};
    use figcraft_engine::Session;
    use figcraft_format::video::{Clip, Player, test_clip};
    use serde_json::json;

    use super::{Length, cli, control, is_movie, length, mp4, playable, playable_all, size_of};

    fn words(args: &[&str]) -> Vec<std::ffi::OsString> {
        args.iter().map(std::ffi::OsString::from).collect()
    }

    /// A layer filled with a video of three grey pictures (dark, light, middle) at 10 a second, and a plain one.
    fn design() -> (Session, figcraft_doc::NodeId, figcraft_doc::NodeId) {
        let mut session = Session::new();
        let mut rect = |x: f64| {
            let made = session.execute("shape.rectangle", &json!({"x": x, "y": 0, "width": 32, "height": 32})).expect("a rectangle");
            figcraft_doc::NodeId(made["id"].as_u64().expect("its id"))
        };
        let (video, plain) = (rect(0.0), rect(100.0));
        let doc = session.doc_mut().expect("a document");
        let (hash, ..) = figcraft_format::add_image(doc, test_clip(&[30, 220, 120]).expect("a clip")).expect("the clip in the document");
        doc.get_mut(video).expect("the layer").fills = vec![Paint::image(hash, ImageScaleMode::Fill)];
        (session, video, plain)
    }

    /// The red of the middle pixel of each picture of an MP4, one per `step` seconds.
    fn greys(mp4: Vec<u8>, step: f64, count: usize) -> Vec<u8> {
        let mut player = Player::new(Clip::open(Arc::new(mp4)).expect("an MP4 that plays")).expect("a player");
        (0..count)
            .map(|i| {
                let picture = player.frame_at(i as f64 * step + step / 2.0).expect("a picture");
                picture.rgba[((picture.height / 2 * picture.width + picture.width / 2) * 4) as usize]
            })
            .collect()
    }

    #[test]
    fn export_tracks_the_selection_through_sections_and_ignores_loose_backdrops() {
        let (mut session, video, backdrop) = design();
        session.ds_mut().unwrap().path = Some("slides.figcraft".into());
        let mut frame = |x| session.execute("node.create", &json!({"type":"frame","width":32,"height":32,"x":x,"y":0})).unwrap()["id"].clone();
        let (movie, still, _other) = (frame(0), frame(50), frame(150));
        session.execute("node.reparent", &json!({"ids":[video],"parent":movie})).unwrap();
        let row = session.execute("object.wrapInSection", &json!({"ids":[movie,still]})).unwrap()["id"].clone();
        session.execute("object.wrapInSection", &json!({"ids":[row]})).unwrap();
        let mut summary = super::ExportSummary::default();
        let mut pick = |ids| {
            session.execute("select.set", &json!({"ids":ids})).unwrap();
            summary.for_design(session.ds().unwrap()).unwrap()
        };
        let selected = pick(json!([row, backdrop]));
        assert_eq!(selected["frames"], 3);
        assert_eq!(selected["selected"], json!([movie, still]));
        assert_eq!(selected["selectedVideos"], 1);
        assert_eq!(pick(json!([video]))["selected"], json!([movie]));
        assert_eq!(pick(json!([still]))["selectedVideos"], 0);
        assert_eq!(pick(json!([backdrop]))["selected"], json!([]));
        assert!(pick(json!([])).get("selected").is_none());
    }

    #[test]
    fn a_click_to_play_video_inside_a_slide_is_offered_and_exported_as_a_movie() {
        let (mut session, video, _) = design();
        let slide = session.execute("node.create", &json!({"type":"frame","width":32,"height":32,"x":0,"y":0})).unwrap();
        let frame = figcraft_doc::NodeId(slide["id"].as_u64().unwrap());
        session.ds_mut().unwrap().path = Some("slides.figcraft".into());
        let mut summary = super::ExportSummary::default();
        let counts = |summary: &mut super::ExportSummary, session: &Session| summary.for_design(session.ds().unwrap()).unwrap();
        assert_eq!(counts(&mut summary, &session)["videos"], 0, "the loose clip is outside the slide");
        session.execute("node.reparent", &json!({"ids":[video], "parent":frame})).unwrap();
        session.execute("proto.videoPlayback", &json!({"ids":[video], "autoplay":false})).unwrap();
        let count = counts(&mut summary, &session);
        assert_eq!((count["frames"].as_u64(), count["videos"].as_u64()), (Some(1), Some(1)));
        let doc = session.doc().unwrap();
        let (bytes, info) = mp4(doc, frame, &|_, _| true).unwrap();
        assert_eq!(info["ms"], 300);
        let seen = greys(bytes, 0.1, 3);
        assert!(seen[0] < 60 && seen[1] > 180, "the exported clip plays without a click: {seen:?}");
        let super::PaintKind::Image(image) = &doc.node(video).unwrap().fills[0].kind else { panic!() };
        assert!(!image.video.autoplay, "presentation preferences stay as set");
        session.execute("node.set", &json!({"id":video, "props":{"visible":false}})).unwrap();
        assert_eq!(counts(&mut summary, &session)["videos"], 0);
    }

    #[test]
    fn transparent_and_clipped_video_does_not_turn_a_still_into_a_movie() {
        let (mut session, video, _) = design();
        let slide = session.execute("node.create", &json!({"type":"frame","width":32,"height":32,"x":0,"y":0})).unwrap();
        let frame = figcraft_doc::NodeId(slide["id"].as_u64().unwrap());
        session.execute("node.reparent", &json!({"ids":[video], "parent":frame})).unwrap();
        session.ds_mut().unwrap().path = Some("slides.figcraft".into());
        let mut summary = super::ExportSummary::default();
        let mut check = |session: &Session, moves: bool| {
            let ds = session.ds().unwrap();
            assert_eq!(summary.for_design(ds).unwrap()["videos"], usize::from(moves));
            assert_eq!(length(&ds.doc, frame).is_some(), moves);
        };
        for id in [video, frame] {
            session.execute("node.set", &json!({"id":id,"props":{"opacity":0}})).unwrap();
            check(&session, false);
            session.execute("node.set", &json!({"id":id,"props":{"opacity":1}})).unwrap();
            check(&session, true);
        }
        session.doc_mut().unwrap().get_mut(frame).unwrap().clip = true;
        session.execute("node.set", &json!({"id":video,"props":{"x":32}})).unwrap();
        check(&session, false);
        session.execute("node.set", &json!({"id":video,"props":{"x":31}})).unwrap();
        check(&session, true);
        session.execute("node.set", &json!({"id":video,"props":{"opacity":0}})).unwrap();
        session.execute("motion.keyframe", &json!({"ids":[video], "property":"Opacity", "time":100, "value":{"Scalar":1.0}})).unwrap();
        check(&session, true);
    }

    #[test]
    fn sound_follows_export_settings_and_layer_visibility() {
        let (mut session, video, _) = design();
        let audio = |session: &Session| {
            let doc = session.doc().unwrap();
            super::Mix::new(doc, video, 300, &super::Contents::of(doc, video).clips, |_| true).status.included
        };
        assert!(audio(&session), "prototype mute defaults do not silence an MP4");
        let set = |session: &mut Session, mode| {
            session.execute("node.set", &json!({"id":video, "props":{"pluginData":{(super::video_audio::SETTING):mode}}})).unwrap();
        };
        set(&mut session, "prototype");
        assert!(!audio(&session));
        session.execute("proto.videoPlayback", &json!({"ids":[video], "mute":false})).unwrap();
        assert!(audio(&session));
        set(&mut session, "silent");
        assert!(!audio(&session));
        set(&mut session, "all");
        assert!(audio(&session));
        session.execute("node.set", &json!({"id":video, "props":{"opacity":0}})).unwrap();
        assert!(!audio(&session));
    }

    #[test]
    fn muting_the_last_voice_persists_across_save_and_reopen() {
        let (mut session, video, other) = design();
        let frame = figcraft_doc::NodeId(session.execute("node.create", &json!({"type":"frame","width":160,"height":32})).unwrap()["id"].as_u64().unwrap());
        let fills = session.doc().unwrap().node(video).unwrap().fills.clone();
        session.doc_mut().unwrap().get_mut(other).unwrap().fills = fills;
        session.execute("node.reparent", &json!({"ids":[video,other],"parent":frame})).unwrap();
        let status = |doc: &figcraft_doc::Document| super::Mix::new(doc, frame, 300, &super::Contents::of(doc, frame).clips, |_| true).status;
        let change = |s: &mut Session, params| {
            let before = s.journal.len();
            s.execute("proto.videoPlayback", &params).unwrap();
            super::video_audio::remember_mutes(s, before).unwrap();
        };
        change(&mut session, json!({"ids":[video], "loop":false}));
        assert!(status(session.doc().unwrap()).included, "changing Loop does not adopt default mutes");
        session.execute("proto.videoPlayback", &json!({"ids":[video], "mute":false})).unwrap();
        assert_eq!(status(session.doc().unwrap()).mode, super::video_audio::Mode::Prototype);
        change(&mut session, json!({"ids":[video], "mute":true}));
        assert!(!status(session.doc().unwrap()).included);
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("mixed.figcraft");
        session.execute("file.save", &json!({"path":path})).unwrap();
        let (reopened, _) = super::load(&path.to_string_lossy()).unwrap();
        assert!(!status(&reopened).included);
        session.execute("node.set", &json!({"id":frame, "props":{"pluginData":{(super::video_audio::SETTING):"all"}}})).unwrap();
        change(&mut session, json!({"ids":[video], "mute":false}));
        change(&mut session, json!({"ids":[video], "mute":true}));
        assert!(status(session.doc().unwrap()).included, "a saved export choice wins");
    }

    #[test]
    fn narration_makes_a_still_exportable_without_keyframes() {
        let (mut session, _, loose) = design();
        let frame = figcraft_doc::NodeId(session.execute("node.create", &json!({"type":"frame","width":32,"height":32})).unwrap()["id"].as_u64().unwrap());
        let folder = tempfile::tempdir().unwrap();
        let wav = folder.path().join("voice.wav");
        std::fs::write(&wav, figcraft_format::audio::test_wav(1000, 8000)).unwrap();
        let track = session.execute("motion.audio", &json!({"path":wav, "start":300})).unwrap()["id"].clone();
        session.ds_mut().unwrap().path = Some("slides.figcraft".into());
        let mut summary = super::ExportSummary::default();
        assert_eq!(summary.for_design(session.ds().unwrap()).unwrap()["videos"], 1);
        assert_eq!(length(session.doc().unwrap(), frame).unwrap().ms, 1300);
        assert_eq!(length(session.doc().unwrap(), loose), None);
        session.execute("motion.audioUpdate", &json!({"id":track,"trimIn":200,"trimOut":600})).unwrap();
        assert_eq!(length(session.doc().unwrap(), frame).unwrap().ms, 700);
        session.execute("motion.audioUpdate", &json!({"id":track,"volume":0})).unwrap();
        assert_eq!(length(session.doc().unwrap(), frame), None);
        assert_eq!(summary.for_design(session.ds().unwrap()).unwrap()["videos"], 0);
    }

    #[test]
    #[ignore = "requires ffmpeg on PATH"]
    fn exported_sound_outlasts_the_video_on_its_last_picture() {
        let (mut session, video, _) = design();
        let frame =
            figcraft_doc::NodeId(session.execute("node.create", &json!({"type":"frame","x":0,"y":0,"width":32,"height":32})).unwrap()["id"].as_u64().unwrap());
        session.execute("node.reparent", &json!({"ids":[video],"parent":frame})).unwrap();
        let folder = tempfile::tempdir().unwrap();
        let wav = folder.path().join("voice.wav");
        std::fs::write(&wav, figcraft_format::audio::test_wav(1000, 8000)).unwrap();
        session.execute("motion.audio", &json!({"path":wav})).unwrap();
        let (bytes, info) = mp4(session.doc().unwrap(), frame, &|_, _| true).unwrap();
        assert_eq!(info["ms"], 1000);
        assert_eq!(info["audio"], true);
        let seen = greys(bytes, 0.1, 10);
        assert!(seen[0] < 60 && seen[1] > 180 && seen[2..].iter().all(|v| v.abs_diff(120) < 24), "{seen:?}");
    }

    #[test]
    fn a_video_fill_plays_through_the_exported_video() {
        let (session, video, plain) = design();
        let doc = session.doc().expect("a document");
        assert_eq!(length(doc, video), Some(Length { ms: 300, fps: 10 }));
        assert_eq!(length(doc, plain), None, "a still stays a picture");
        assert!(mp4(doc, plain, &|_, _| true).is_err());

        let (bytes, info) = mp4(doc, video, &|_, _| true).expect("the video");
        assert_eq!(info, json!({"ms": 300, "fps": 10, "frames": 3, "width": 32, "height": 32, "audio": false}));
        let seen = greys(bytes, 0.1, 3);
        // not the first picture three times: each is the clip's own, within what the encoder loses
        for (seen, clip) in seen.iter().zip([30u8, 220, 120]) {
            assert!(seen.abs_diff(clip) < 24, "{seen} for the clip's {clip}");
        }
    }

    #[test]
    fn keyframes_play_for_the_pages_timeline() {
        let (mut session, _, plain) = design();
        session.execute("motion.timeline", &json!({"duration": 200, "fps": 10})).expect("a timeline");
        for (time, opacity) in [(0, 1.0), (200, 0.0)] {
            session
                .execute("motion.keyframe", &json!({"ids": [plain.0], "property": "Opacity", "time": time, "value": {"Scalar": opacity}}))
                .expect("a keyframe");
        }
        let doc = session.doc().expect("a document");
        assert_eq!(length(doc, plain), Some(Length { ms: 200, fps: 10 }));
        let (bytes, _) = mp4(doc, plain, &|_, _| true).expect("the video");
        let seen = greys(bytes, 0.1, 2);
        assert!(seen[1] > seen[0].saturating_add(8), "the layer fades towards the white behind it: {seen:?}");

        // a video under keyframes: as long as the video, until the person sets the timeline
        let (mut session, video, _) = design();
        session.execute("motion.keyframe", &json!({"ids": [video.0], "property": "Opacity", "time": 0})).expect("a keyframe");
        assert_eq!(length(session.doc().expect("a document"), video), Some(Length { ms: 300, fps: 10 }));
        session.execute("motion.timeline", &json!({"duration": 200, "fps": 20})).expect("a timeline");
        assert_eq!(length(session.doc().expect("a document"), video), Some(Length { ms: 200, fps: 20 }));
    }

    #[test]
    fn a_loose_clip_exports_even_with_autoplay_off_but_a_hidden_one_does_not() {
        let (mut session, video, _) = design();
        session.execute("proto.videoPlayback", &json!({"id": video.0, "autoplay": false})).expect("autoplay off");
        assert_eq!(length(session.doc().expect("a document"), video), Some(Length { ms: 300, fps: 10 }));
        session.doc_mut().expect("a document").get_mut(video).expect("the layer").visible = false;
        assert_eq!(length(session.doc().expect("a document"), video), None);
    }

    #[test]
    fn a_movie_is_copied_as_the_designer_plays_it_and_anything_else_is_given_as_it_is() {
        let folder = std::env::temp_dir().join(format!("designer-movie-{}", std::process::id()));
        std::fs::create_dir_all(&folder).expect("a folder");
        let (movie, picture, broken) = (folder.join("First steps.MOV"), folder.join("cover.png"), folder.join("broken.mp4"));
        std::fs::write(&movie, test_clip(&[30, 220, 120]).expect("a clip")).expect("the movie");
        std::fs::write(&broken, b"not a movie").expect("a file");
        assert!(is_movie(&movie) && is_movie(&broken) && !is_movie(&picture) && !is_movie(&folder.join("loop.webm")));
        assert_eq!(playable(&picture), picture);
        assert_eq!(playable(&broken), broken, "what the converter can't read goes in as it is");
        // only where the system has the converter: a Mac
        if std::path::Path::new("/usr/bin/avconvert").exists() {
            let copies = pollster::block_on(playable_all(vec![picture.clone(), movie.clone()]));
            assert_eq!(copies[0], picture);
            assert_ne!(copies[1], movie);
            assert_eq!(copies[1].file_name().and_then(|name| name.to_str()), Some("First steps.mp4"), "the layer keeps the movie's name");
            super::sweep(); // another Designer starting before the drop has reached the canvas
            // let go on the canvas, as a drop is: a layer whose video plays
            let mut session = Session::new();
            session.execute("file.import", &json!({"path": copies[1], "x": 0, "y": 0})).expect("the copy on the canvas");
            let doc = session.doc().expect("a document");
            let layers = &doc.node(doc.pages[0]).expect("the page").children;
            assert!(layers.iter().any(|layer| length(doc, *layer).is_some()), "the Designer plays it");
            let _ = std::fs::remove_dir_all(copies[1].parent().expect("its folder"));
            // from a shell: a part of it, where the AI says
            let (part, mut out, mut err) = (folder.join("part.mp4"), Vec::new(), Vec::new());
            let asked = words(&["movie", &movie.to_string_lossy(), "--out", &part.to_string_lossy(), "--duration", "0.2"]);
            assert_eq!(cli(&asked, &mut out, &mut err), Some(0), "{}", String::from_utf8_lossy(&err));
            assert!(Clip::open(Arc::new(std::fs::read(&part).expect("the part"))).is_some());
            // never over the movie itself: that would be the person's footage gone
            let kept = std::fs::read(&movie).expect("the movie");
            let (mut out, mut err) = (Vec::new(), Vec::new());
            let over = words(&["movie", &movie.to_string_lossy(), "--out", &movie.to_string_lossy(), "--duration", "0.1"]);
            assert_eq!(cli(&over, &mut out, &mut err), Some(1));
            assert!(String::from_utf8_lossy(&err).contains("stays as it is"), "{}", String::from_utf8_lossy(&err));
            assert_eq!(std::fs::read(&movie).expect("the movie"), kept);

            // filmed lying down with more than 1080p: more is kept, since a tall frame stretches it; upright: 1080p
            for ((w, h), copied) in [((2560, 1440), (2560, 1440)), ((1440, 2560), (1080, 1920)), ((1280, 720), (1280, 720))] {
                let filmed = folder.join(format!("filmed-{w}.mp4"));
                let mut video = figcraft_format::video::Mp4Encoder::new(w, h, 10).expect("an encoder");
                for grey in [40u8, 200] {
                    video.push(&vec![grey; (w * h * 4) as usize]).expect("a picture");
                }
                std::fs::write(&filmed, video.finish(200).expect("the movie")).expect("written");
                let copy = playable(&filmed);
                assert_eq!(size_of(&copy), Some(copied), "{w} × {h}");
                let _ = std::fs::remove_dir_all(copy.parent().expect("its folder"));
            }
        }
        let _ = std::fs::remove_dir_all(&folder);
    }

    #[test]
    fn the_command_line_draws_a_frame_as_a_video_and_at_one_moment_of_it() {
        let (mut session, video, _) = design();
        let folder = std::env::temp_dir().join(format!("designer-cli-{}", std::process::id()));
        std::fs::create_dir_all(&folder).expect("a folder");
        let (document, clip, moment) = (folder.join("design.figcraft"), folder.join("frame.mp4"), folder.join("moment.png"));
        session.execute("file.save", &json!({"path": document})).expect("saved");
        let (id, document) = (video.0.to_string(), document.to_string_lossy().to_string());
        let ask = |rest: &[&str]| {
            let (mut out, mut err) = (Vec::new(), Vec::new());
            let code = cli(&words(&[&["video", &document], rest].concat()), &mut out, &mut err);
            (code, String::from_utf8_lossy(&out).to_string(), String::from_utf8_lossy(&err).to_string())
        };
        // which frames move, and for how long
        let (code, said, _) = ask(&[]);
        assert_eq!(code, Some(0));
        let said: serde_json::Value = serde_json::from_str(&said).expect("JSON");
        assert_eq!(said["frames"].as_array().map(Vec::len), Some(1), "the still is not among them");
        assert_eq!((said["frames"][0]["id"].clone(), said["frames"][0]["ms"].clone()), (json!(video.0), json!(300)));
        // the frame as a video
        let (code, _, why) = ask(&["--frame", &id, "--out", &clip.to_string_lossy()]);
        assert_eq!(code, Some(0), "{why}");
        assert_eq!(greys(std::fs::read(&clip).expect("the video"), 0.1, 3).len(), 3);
        // one moment of it: the clip's second picture, not the first every PNG export shows
        let (code, _, why) = ask(&["--frame", &id, "--at", "0.15", "--out", &moment.to_string_lossy()]);
        assert_eq!(code, Some(0), "{why}");
        let seen = figcraft_render::images::decode(&std::fs::read(&moment).expect("the PNG")).expect("a picture");
        let grey = seen.pixel(16, 16).expect("its middle").red();
        assert!(grey.abs_diff(220) < 24, "{grey} for the clip's 220");
        // what is asked wrong says why, and any other subcommand is FigCraft's own
        let (code, _, why) = ask(&["--frame", &id, "--speed", "2"]);
        assert_eq!(code, Some(1));
        assert!(why.contains("--speed"), "{why}");
        assert_eq!(cli(&words(&["export", &document]), &mut Vec::new(), &mut Vec::new()), None);
        let _ = std::fs::remove_dir_all(&folder);
    }

    #[test]
    fn the_host_asks_until_every_video_of_the_export_is_written() {
        let (mut session, video, plain) = design();
        let folder = std::env::temp_dir().join(format!("designer-video-{}", std::process::id()));
        std::fs::create_dir_all(&folder).expect("a folder");
        let document = folder.join("design.figcraft");
        session.execute("file.save", &json!({"path": document})).expect("saved");

        let moving = control("designer.moving", &json!({"document": document, "ids": [video.0, plain.0]})).expect("ours").expect("an answer");
        assert_eq!(moving, json!({"frames": [{"id": video.0, "ms": 300, "fps": 10}]}));

        // every frame is named; the one that moves is drawn, the still is left a picture
        let ask = json!({"document": document, "ids": [plain.0, video.0], "folder": folder});
        let mut answer = control("designer.video", &ask).expect("ours").expect("started");
        for _ in 0..600 {
            if answer["done"] == json!(true) {
                break;
            }
            assert!(answer["video"].as_u64() <= answer["videos"].as_u64().max(Some(1)), "{answer}");
            std::thread::sleep(Duration::from_millis(50));
            answer = control("designer.video", &ask).expect("ours").expect("an answer");
        }
        let out = folder.join(format!("{}.mp4", video.0));
        let drawn = json!({"id": video.0, "path": out, "ms": 300, "fps": 10, "frames": 3, "width": 32, "height": 32, "audio": false});
        assert_eq!(answer, json!({"done": true, "videos": [drawn]}));
        assert_eq!(greys(std::fs::read(&out).expect("the file"), 0.1, 3).len(), 3);
        assert!(control("engine.execute", &json!({})).is_none(), "the Designer's own methods are not answered here");
        let _ = std::fs::remove_dir_all(&folder);
    }
}
