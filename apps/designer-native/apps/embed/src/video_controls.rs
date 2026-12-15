//! In-place video previews. Only the canvas gets the buttons and the preview pixels. The design,
//! including the playhead the presenter or an export sees, never changes.

use std::collections::HashMap;
use std::sync::mpsc::{self, Receiver, TryRecvError};
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant};

use egui::{Align2, Color32, CursorIcon, Id, Rect, Sense, TextureHandle, Ui, Vec2, pos2, vec2};
use figcraft_doc::color::{PaintKind, Playhead};
use figcraft_doc::{Document, NodeId, NodeKind, geom};
use figcraft_engine::{DocState, ToolId};
use figcraft_render::View;
use figcraft_ui_egui::canvas::render_worker::{Job, Pixels, Worker};
use figcraft_ui_egui::icons::{self, Icon};
use figcraft_ui_egui::{FigApp, a11y, theme};

use crate::video;

struct Clip {
    id: NodeId,
    /// Position counted from the top, including strokes.
    paint: usize,
    bounds: geom::Rect,
    slide_bounds: geom::Rect,
    duration: f64,
    frame: f64,
    looping: bool,
}

impl Clip {
    fn frame_at(&self, seconds: f64) -> u64 {
        // The mean frame length is duration / sample count. Recover the integer count
        // before clamping, or the last seek of a looping clip can wrap to its first frame.
        let count = (self.duration / self.frame).round() as u64;
        ((seconds / self.frame).floor() as u64).min(count.saturating_sub(1))
    }
}

#[derive(Default)]
pub struct VideoControls {
    source: Option<(u64, NodeId, Weak<Document>)>,
    clips: Vec<Clip>,
    timings: HashMap<String, Option<(f64, f64)>>,
    active: Option<Preview>,
    saving: Option<Save>,
}

impl VideoControls {
    /// One control per layer. Keep timing by content hash so edits never churn the renderer's player cache.
    fn collect(&mut self, doc: &Document, id: NodeId) {
        let Some(node) = doc.node(id).filter(|node| video::visible(node, false)) else { return };
        if let Some((paint, image)) = video::videos(doc, node).next()
            && let Some(bounds) = video::bounds(doc, id)
        {
            let timing = self.timings.entry(image.image.clone()).or_insert_with(|| {
                let bytes = doc.images.get(&image.image)?.bytes()?;
                let (duration, frame) = figcraft_format::video::Clip::open(bytes)?.timing();
                (duration > 0.0 && frame > 0.0).then_some((duration, frame))
            });
            if let Some((duration, frame)) = *timing {
                let slide_bounds = doc.world_bounds(slide(doc, id)).unwrap_or(bounds).union(bounds);
                self.clips.push(Clip { id, paint, bounds, slide_bounds, duration, frame, looping: image.video.looping });
            }
        }
        for &child in &node.children {
            self.collect(doc, child);
        }
    }

    pub fn stop(&mut self) {
        self.active = None;
    }

    pub fn before_ui(&mut self, ctx: &egui::Context) {
        // Escape dismisses the preview without also clearing the canvas selection.
        if self.active.is_some() && ctx.input_mut(|i| i.consume_key(egui::Modifiers::NONE, egui::Key::Escape)) {
            self.stop();
        }
    }

    pub fn show(&mut self, app: &mut FigApp, ui: &mut Ui) {
        if let Some(save) = &mut self.saving
            && save.finished(app)
        {
            self.saving = None;
        }
        let Ok(ds) = app.session.ds() else {
            self.stop();
            self.source = None;
            self.clips.clear();
            self.timings.clear();
            return;
        };
        let state = &app.ui;
        if ds.doc.images.is_empty()
            || state.home
            || state.present.is_some()
            || state.export_preview
            || state.picker.is_some()
            || state.crop.is_some()
            || state.motion_open
            || ds.view.ui_hidden
            || ds.view.outlines
            || ds.text_edit.is_some()
            || ds.vector_edit.is_some()
            || ds.interaction.is_some()
            || app.canvas.placing.is_some()
            || !matches!(app.session.tool.tool, ToolId::Move | ToolId::Scale)
        {
            self.stop();
            return;
        }
        // Reuse page-space bounds across pans, zooms and playback. Switching designs or editing a
        // layer drops the old worker with its results, even when another page reuses the same ids.
        let root = ds.focused().unwrap_or(ds.page);
        let key = (ds.uid, root, Arc::downgrade(&ds.doc));
        if !self.source.as_ref().is_some_and(|(uid, page, doc)| *uid == key.0 && *page == root && doc.ptr_eq(&key.2)) {
            self.stop();
            self.clips.clear();
            self.timings.retain(|hash, _| ds.doc.images.contains_key(hash));
            self.collect(&ds.doc, root);
            self.source = Some(key);
        }
        if self.clips.is_empty() {
            return;
        }
        let mut canvas = app.canvas.rect.intersect(ui.clip_rect());
        if ds.view.rulers {
            canvas.min += Vec2::splat(20.0);
        }
        let controls = canvas.with_max_y(canvas.bottom() - ds.view.bottom_inset as f32);
        let screen = |b: geom::Rect| Rect::from_min_max(app.to_screen(b.x0, b.y0), app.to_screen(b.x1, b.y1)).intersect(canvas);
        let visible = |clip: &Clip| {
            let rect = screen(clip.bounds);
            (rect.width() >= 16.0 && rect.height() >= 16.0).then_some(rect)
        };
        let now = ui.input(|i| i.time);
        let mut bar = Rect::NOTHING;
        let mut picture = Rect::NOTHING;
        let mut export = None;
        if let Some(mut preview) = self.active.take()
            && let Some(clip) = self.clips.iter().find(|c| c.id == preview.id)
            && let Some(rect) = visible(clip)
        {
            picture = rect;
            bar = control_bar(screen(clip.slide_bounds), controls).unwrap_or(Rect::NOTHING);
            preview.advance(clip, now);
            preview.draw(app, ui, ds, clip, rect);
            let center = play_rect(rect.intersect(controls));
            let outside = ui.input(|i| i.pointer.any_pressed() && i.pointer.interact_pos().is_some_and(|p| !center.contains(p) && !bar.contains(p)));
            if center.is_positive() && play_button(ui, clip.id, center, preview.last_tick.is_some()) {
                preview.toggle(clip, now);
            }
            let action = if outside {
                Action::Close
            } else if bar.is_positive() {
                preview.controls(ui, clip, bar, now, self.saving.is_some())
            } else {
                Action::Keep
            };
            if action != Action::Close {
                if action == Action::Export {
                    preview.last_tick = None;
                    export = Some(clip.id);
                }
                self.active = Some(preview);
            }
        }
        for clip in &self.clips {
            let Some(rect) = visible(clip) else { continue };
            let center = play_rect(rect.intersect(controls));
            if center.is_positive() && !center.intersects(picture) && !center.intersects(bar) && play_button(ui, clip.id, center, false) {
                self.active = Some(Preview::new(ui.ctx(), clip.id, now));
            }
        }
        if let Some(id) = export {
            self.saving = Some(Save::start(app, ui.ctx().clone(), ds.doc.clone(), id));
        }
    }

    /// Put the playing pixels directly over the page texture, underneath selection handles
    /// and the floating toolbar. The full canvas remains visible on both sides of the toolbar.
    pub fn composite(&self, ctx: &egui::Context, shapes: &mut [egui::epaint::ClippedShape]) {
        let Some((preview, _)) = self.active.as_ref().and_then(|p| p.picture.as_ref()) else { return };
        let Some(at) = shapes.iter().rposition(|s| s.shape.texture_id() == preview.id()) else { return };
        let textures = ctx.tex_manager();
        let textures = textures.read();
        if let Some(page) = shapes[..at].iter().rposition(|s| textures.meta(s.shape.texture_id()).is_some_and(|t| t.name == "figcraft-canvas")) {
            shapes[page + 1..=at].rotate_right(1);
        }
    }
}

/// A clip's MP4 includes its slide's words and other layers. A loose clip can be saved on its own.
fn slide(doc: &Document, clip: NodeId) -> NodeId {
    doc.ancestors(clip).into_iter().rev().find(|id| doc.node(*id).is_some_and(|n| matches!(n.kind, NodeKind::Frame))).unwrap_or(clip)
}

struct Save {
    result: Receiver<bool>,
}

impl Save {
    fn start(app: &mut FigApp, ctx: egui::Context, doc: Arc<Document>, clip: NodeId) -> Self {
        let frame = slide(&doc, clip);
        let name = doc.node(frame).map_or("Video", |n| &n.name).replace(['/', ':'], "-");
        let (send, result) = mpsc::channel();
        let file = if name.to_lowercase().ends_with(".mp4") { name } else { format!("{name}.mp4") };
        app.pick_save("Export MP4", &file, &["mp4"], move |app, path| {
            app.toast("Exporting MP4…");
            // Use the exact design the person previewed, even if they keep editing during export.
            std::thread::spawn(move || {
                let saved = crate::video::mp4(&doc, frame, &|_, _| true).is_ok_and(|(bytes, _)| figcraft_format::write_file_atomic(&path, &bytes).is_ok());
                let _ = send.send(saved);
                ctx.request_repaint();
            });
        });
        Self { result }
    }

    fn finished(&mut self, app: &mut FigApp) -> bool {
        match self.result.try_recv() {
            Ok(true) => app.toast("Exported MP4"),
            Ok(false) => app.toast("Could not export MP4"),
            Err(TryRecvError::Disconnected) => {} // cancelled the Save dialog
            Err(TryRecvError::Empty) => return false,
        }
        true
    }
}

fn clock(seconds: f64, duration: f64) -> String {
    let tenths = if seconds == duration { (seconds * 10.0).round().max(1.0) as u64 } else { (seconds * 10.0).floor() as u64 };
    let s = tenths / 10;
    if duration < 10.0 { format!("0:{s:02}.{}", tenths % 10) } else { format!("{}:{:02}", s / 60, s % 60) }
}

fn button(ui: &Ui, rect: Rect, id: Id, label: &str) -> egui::Response {
    // Claim the drag too. Otherwise the canvas starts moving the layer on mouse-down.
    let response = ui.interact(rect, id, Sense::click_and_drag()).on_hover_cursor(CursorIcon::PointingHand);
    a11y::button(&response, label);
    response
}

fn pill(ui: &Ui, rect: Rect, hover: bool) {
    let bg = if hover { theme::ACCENT_ON } else { Color32::from_black_alpha(208) };
    ui.painter().rect(rect, rect.height() / 2.0, bg, (1.0, Color32::from_white_alpha(72)), egui::StrokeKind::Inside);
}

fn play_rect(rect: Rect) -> Rect {
    let edge = rect.width().min(rect.height());
    if edge < 16.0 {
        return Rect::NOTHING;
    }
    Rect::from_center_size(rect.center(), Vec2::splat((edge / 3.0).clamp(24.0, 44.0).min(edge)))
}

/// Keep the same click target for pause, without painting over the moving picture.
fn play_button(ui: &Ui, id: NodeId, rect: Rect, playing: bool) -> bool {
    let play = button(ui, rect, Id::unique(("video", id)), if playing { "Pause video" } else { "Play video" });
    if !playing {
        let hovered = play.hovered() || play.has_focus();
        pill(ui, rect, hovered);
        let glyph = Rect::from_center_size(rect.center(), rect.size() * 0.55);
        icons::paint(ui.painter(), glyph, Icon::Play, if hovered { theme::BRAND } else { Color32::WHITE });
    }
    let clicked = play.clicked();
    if clicked {
        ui.ctx().request_repaint();
    }
    clicked
}

#[derive(PartialEq)]
enum Action {
    Keep,
    Close,
    Export,
}

struct Preview {
    id: NodeId,
    at: f64,
    last_tick: Option<f64>,
    worker: Worker,
    requested: Option<(u64, geom::Point, Vec2, f64)>,
    picture: Option<(TextureHandle, View)>,
}

impl Preview {
    fn new(ctx: &egui::Context, id: NodeId, now: f64) -> Self {
        Self { id, at: 0.0, last_tick: Some(now), worker: Worker::new(ctx.clone()), requested: None, picture: None }
    }

    fn advance(&mut self, clip: &Clip, now: f64) {
        if let Some(last) = self.last_tick {
            self.at += (now - last).max(0.0);
            self.last_tick = Some(now);
            if self.at >= clip.duration {
                if clip.looping {
                    self.at %= clip.duration;
                } else {
                    self.at = clip.duration;
                    self.last_tick = None;
                }
            }
        }
    }

    fn toggle(&mut self, clip: &Clip, now: f64) {
        if self.at >= clip.duration {
            self.at = 0.0;
        }
        self.last_tick = self.last_tick.is_none().then_some(now);
    }

    /// Render just this patch of the page on the Designer's render thread. Rendering the layer
    /// alone would lose its crop mask and paint over any text or graphics in front of it.
    fn draw(&mut self, app: &FigApp, ui: &Ui, ds: &DocState, clip: &Clip, rect: Rect) {
        let frame = clip.frame_at(self.at);
        let origin = app.to_page(rect.min);
        let scale = ds.view.zoom * f64::from(ui.ctx().pixels_per_point());
        let key = (frame, origin, rect.size(), scale);
        if self.requested != Some(key) {
            let view = View {
                origin: (origin.x, origin.y),
                scale,
                width: (rect.width() * ui.ctx().pixels_per_point()).ceil() as u32,
                height: (rect.height() * ui.ctx().pixels_per_point()).ceil() as u32,
            };
            self.worker.submit(job(ds, clip, frame, view, ui.visuals().dark_mode));
            self.requested = Some(key);
        }
        if let Some(done) = self.worker.poll()
            && let Pixels::Whole(image) = done.image
        {
            let texture = if let Some((mut texture, _)) = self.picture.take() {
                texture.set(image, egui::TextureOptions::LINEAR);
                texture
            } else {
                ui.ctx().load_texture("Video preview", image, egui::TextureOptions::LINEAR)
            };
            self.picture = Some((texture, done.view));
        }
        if let Some((texture, view)) = &self.picture {
            let b = view.page_rect();
            let target = Rect::from_min_max(app.to_screen(b.x0, b.y0), app.to_screen(b.x1, b.y1));
            ui.painter().with_clip_rect(rect).image(texture.id(), target, Rect::from_min_max(pos2(0.0, 0.0), pos2(1.0, 1.0)), Color32::WHITE);
        }
        if self.last_tick.is_some() {
            ui.ctx().request_repaint_after(Duration::from_secs_f64(clip.frame - self.at % clip.frame));
        }
    }

    fn controls(&mut self, ui: &mut Ui, clip: &Clip, bar: Rect, now: f64, saving: bool) -> Action {
        let id = Id::unique(("preview", self.id));
        ui.interact(bar, id.with("bar"), Sense::click_and_drag());
        pill(ui, bar, false);
        let playing = self.last_tick.is_some();
        let (icon, label) = if playing { (Icon::Pause, "Pause video") } else { (Icon::Play, "Play video") };
        for (center, icon, label) in [(bar.left_center() + vec2(16.0, 0.0), icon, label), (bar.right_center() - vec2(16.0, 0.0), Icon::Close, "Close preview")]
        {
            let r = button(ui, Rect::from_center_size(center, Vec2::splat(30.0)), id.with(icon), label).on_hover_text(label);
            if r.hovered() || r.has_focus() {
                ui.painter().circle_filled(center, 13.0, Color32::from_white_alpha(48));
            }
            icons::paint(ui.painter(), Rect::from_center_size(center, Vec2::splat(16.0)), icon, Color32::WHITE);
            if r.clicked() {
                ui.ctx().request_repaint();
                if icon == Icon::Close {
                    return Action::Close;
                }
                self.toggle(clip, now);
            }
        }
        let save = Rect::from_center_size(bar.right_center() - vec2(55.0, 0.0), vec2(46.0, 26.0));
        let label = if saving { "Exporting MP4…" } else { "Export MP4 · For sound turn off Mute in Prototype" };
        let mp4 = button(ui, save, id.with("mp4"), label).on_hover_text(label);
        if mp4.hovered() || mp4.has_focus() {
            ui.painter().rect_filled(save, 6.0, Color32::from_white_alpha(48));
        }
        let color = if saving { Color32::LIGHT_GRAY } else { Color32::WHITE };
        icons::paint(ui.painter(), Rect::from_center_size(save.left_center() + vec2(9.0, 0.0), Vec2::splat(14.0)), Icon::Export, color);
        ui.painter().text(save.right_center() - vec2(4.0, 0.0), Align2::RIGHT_CENTER, if saving { "…" } else { "MP4" }, theme::semibold(11.0), color);
        let action = if !saving && mp4.clicked() { Action::Export } else { Action::Keep };
        let readout = if bar.width() >= 240.0 {
            format!("{} / {}", clock(self.at, clip.duration), clock(clip.duration, clip.duration))
        } else if bar.width() >= 190.0 {
            clock(self.at, clip.duration)
        } else {
            String::new()
        };
        let text = ui.painter().text(save.left_center() - vec2(6.0, 0.0), Align2::RIGHT_CENTER, readout, theme::regular(11.0), Color32::WHITE);
        let track = Rect::from_min_max(bar.min + vec2(32.0, 4.0), pos2(text.min.x - 8.0, bar.bottom() - 4.0));
        if track.width() < 24.0 {
            return action;
        }
        let mut row = ui.new_child(egui::UiBuilder::new().id_salt(id).max_rect(track).layout(egui::Layout::left_to_right(egui::Align::Center)));
        row.spacing_mut().slider_width = track.width();
        row.spacing_mut().slider_rail_height = 4.0;
        let style = row.visuals_mut();
        style.selection.bg_fill = theme::BRAND;
        style.widgets.inactive.bg_fill = Color32::from_white_alpha(96);
        style.widgets.inactive.fg_stroke = (2.0, Color32::WHITE).into();
        style.widgets.hovered.bg_fill = Color32::WHITE;
        style.widgets.active.bg_fill = theme::BRAND;
        let slider = egui::Slider::new(&mut self.at, 0.0..=clip.duration)
            .show_value(false)
            .smart_aim(false)
            .handle_shape(egui::style::HandleShape::Circle)
            .trailing_fill(true);
        let seek = row.add(slider).on_hover_text("Video position");
        a11y::slider(&seek, "Video position", Some(self.at), 0.0, clip.duration);
        if seek.changed() {
            ui.ctx().request_repaint();
        }
        action
    }
}

/// Keep the bar off the entire slide, including any text below the video.
/// When zoomed in too far for either side, the centre click and Escape still work.
fn control_bar(slide: Rect, canvas: Rect) -> Option<Rect> {
    let size = vec2(slide.width().clamp(254.0, 390.0).min(canvas.width()), 32.0);
    if size.x < 150.0 {
        return None;
    }
    let x = (slide.center().x - size.x / 2.0).min(canvas.right() - size.x).max(canvas.left());
    [slide.bottom() + 8.0, slide.top() - 24.0 - size.y].into_iter().map(|y| Rect::from_min_size(pos2(x, y), size)).find(|bar| canvas.contains_rect(*bar))
}

fn job(ds: &DocState, clip: &Clip, frame: u64, view: View, dark_sections: bool) -> Job {
    let mut doc = (*ds.doc).clone();
    if let Ok(node) = doc.get_mut(clip.id)
        && let Some(paint) = node.fills.iter_mut().chain(&mut node.strokes).rev().nth(clip.paint)
        && let PaintKind::Image(image) = &mut paint.kind
    {
        image.video.playhead = Some(Playhead { offset: (frame as f64 + 0.5) * clip.frame, playing: false });
    }
    Job {
        doc: Arc::new(doc),
        page: ds.page,
        uid: ds.uid,
        view,
        solo: ds.focused(),
        dark_sections,
        proof: ds.view.proof_srgb,
        zoom_preview: false,
        outline: false,
        outline_extras: Default::default(),
        outlined: Vec::new(),
        skip: Vec::new(),
        dots: None,
        highlighter_generation: None,
        live: Default::default(),
        at: Instant::now(),
    }
}

#[cfg(test)]
mod tests {
    use egui::{Event, Pos2};
    use figcraft_doc::color::{ImageScaleMode, Paint};
    use figcraft_engine::Session;
    use figcraft_ui_egui::{DialogFuture, Services, canvas::render_worker::render_now, framework};
    use serde_json::json;

    use super::*;

    fn design() -> (Session, NodeId, NodeId) {
        let mut session = Session::new();
        let mut rectangle = |x| {
            let made = session.execute("shape.rectangle", &json!({"x": x, "y": -90, "width": 300, "height": 180})).unwrap();
            NodeId(made["id"].as_u64().unwrap())
        };
        let (video, plain) = (rectangle(-310), rectangle(10));
        let doc = session.doc_mut().unwrap();
        let bytes = figcraft_format::video::test_clip(&[30, 220, 110]).unwrap();
        let (hash, ..) = figcraft_format::add_image(doc, bytes).unwrap();
        doc.get_mut(video).unwrap().fills = vec![Paint::image(hash, ImageScaleMode::Fill)];
        (session, video, plain)
    }

    #[test]
    fn seeking_to_the_end_of_a_loop_stays_on_its_last_picture() {
        let clip = Clip { id: NodeId(1), paint: 0, bounds: geom::Rect::ZERO, slide_bounds: geom::Rect::ZERO, duration: 1.12, frame: 0.04, looping: true };
        assert_eq!(clip.frame_at(0.0), 0);
        assert_eq!(clip.frame_at(1.079), 26);
        for seconds in [1.08, 1.119, 1.12, 1.121] {
            assert_eq!(clip.frame_at(seconds), 27);
        }
    }

    #[test]
    fn more_than_eight_clips_keep_their_timing_across_edits() {
        let (mut session, _, _) = design();
        for grey in 1..=8 {
            let made = session.execute("shape.rectangle", &json!({"x": 0, "y": 0, "width": 32, "height": 32})).unwrap();
            let id = NodeId(made["id"].as_u64().unwrap());
            let doc = session.doc_mut().unwrap();
            let bytes = figcraft_format::video::test_clip(&[grey * 24, 120]).unwrap();
            let (hash, ..) = figcraft_format::add_image(doc, bytes).unwrap();
            doc.get_mut(id).unwrap().fills = vec![Paint::image(hash, ImageScaleMode::Fill)];
        }
        let mut controls = VideoControls::default();
        for x in [0, 10] {
            session.execute("shape.rectangle", &json!({"x": x, "y": 0, "width": 1, "height": 1})).unwrap();
            let ds = session.ds().unwrap();
            controls.clips.clear();
            controls.collect(&ds.doc, ds.page);
            assert_eq!(controls.timings.len(), 9);
            assert_eq!(controls.clips.len(), 9);
            assert_eq!(controls.clips.iter().filter(|c| c.duration == 0.2).count(), 8);
        }
    }

    #[test]
    fn preview_extends_to_the_bottom_of_the_canvas_behind_the_toolbar() {
        let (session, video, _) = design();
        let mut app = FigApp::new(session, Box::new(figcraft_ui_egui::NoServices));
        let ctx = framework::headless_context();
        let canvas = Rect::from_min_size(Pos2::ZERO, vec2(800.0, 400.0));
        app.canvas.rect = canvas;
        let view = &mut app.session.ds_mut().unwrap().view;
        view.vw = 800.0;
        view.vh = 400.0;
        view.cx = 0.0;
        view.cy = -170.0;
        view.zoom = 1.0;
        view.bottom_inset = 60.0;
        let mut controls = VideoControls::default();
        let input = egui::RawInput { screen_rect: Some(canvas), ..Default::default() };
        ctx.run_ui(input.clone(), |ui| controls.show(&mut app, ui)).textures_delta.clear();
        let texture = |name| ctx.load_texture(name, egui::ColorImage::filled([1, 1], Color32::WHITE), Default::default());
        let page = texture("figcraft-canvas");
        let picture = texture("Video preview");
        let mut preview = Preview::new(&ctx, video, 0.0);
        preview.picture = Some((picture.clone(), View { origin: (-310.0, -90.0), scale: 1.0, width: 300, height: 180 }));
        controls.active = Some(preview);
        let mut out = ctx.run_ui(input, |ui| {
            ui.painter().image(page.id(), canvas, Rect::from_min_max(Pos2::ZERO, pos2(1.0, 1.0)), Color32::WHITE);
            ui.painter().rect_filled(Rect::from_min_max(pos2(200.0, 340.0), pos2(600.0, 388.0)), 8.0, Color32::BLACK);
            controls.show(&mut app, ui);
        });
        controls.composite(&ctx, &mut out.shapes);
        out.textures_delta.clear();
        let page = out.shapes.iter().position(|s| s.shape.texture_id() == page.id()).unwrap();
        let movie = &out.shapes[page + 1];
        assert_eq!(movie.shape.texture_id(), picture.id(), "toolbar paints after the movie");
        assert_eq!(movie.clip_rect.bottom(), canvas.bottom());
        let bar = ctx.read_response(Id::unique(("preview", video)).with("bar")).unwrap();
        assert!(bar.rect.bottom() <= 340.0);
    }

    #[test]
    fn controls_fit_below_or_above_the_slide_or_stay_hidden() {
        let canvas = Rect::from_min_size(pos2(260.0, 40.0), vec2(500.0, 400.0));
        for slide in [
            Rect::from_min_size(pos2(700.0, 60.0), vec2(50.0, 50.0)),
            Rect::from_min_size(pos2(700.0, 370.0), vec2(50.0, 50.0)),
            Rect::from_center_size(canvas.center(), vec2(400.0, 300.0)),
        ] {
            let bar = control_bar(slide, canvas).unwrap();
            assert!(canvas.contains_rect(bar));
            assert!(!bar.intersects(slide));
        }
        assert!(control_bar(canvas, canvas).is_none());
    }

    #[test]
    fn play_is_centred_at_every_zoom_and_paints_nothing_during_playback() {
        let ctx = framework::headless_context();
        for size in [vec2(20.0, 30.0), vec2(80.0, 64.0), vec2(300.0, 320.0)] {
            let video = Rect::from_min_size(pos2(40.0, 80.0), size);
            let center = play_rect(video);
            assert_eq!(center.center(), video.center());
            assert_eq!(center.width(), center.height());
            assert!(video.contains_rect(center));
            for playing in [false, true] {
                let input = egui::RawInput { events: vec![Event::PointerMoved(center.center())], ..Default::default() };
                let mut out = ctx.run_ui(input, |ui| {
                    play_button(ui, NodeId(1), center, playing);
                });
                out.textures_delta.clear();
                let painted = out.shapes.iter().any(|s| s.shape.visual_bounding_rect().intersects(video));
                assert_eq!(painted, !playing);
            }
        }
    }

    #[test]
    fn hidden_clips_are_skipped_and_a_non_looping_preview_holds_its_end() {
        let (mut session, video, plain) = design();
        let doc = session.doc_mut().unwrap();
        doc.get_mut(plain).unwrap().fills = doc.node(video).unwrap().fills.clone();
        doc.get_mut(plain).unwrap().visible = false;
        let PaintKind::Image(image) = &mut doc.get_mut(video).unwrap().fills[0].kind else { panic!() };
        image.video.looping = false;
        image.video.autoplay = false;
        let ds = session.ds().unwrap();
        let mut controls = VideoControls::default();
        controls.collect(&ds.doc, ds.page);
        let clips = &controls.clips;
        assert_eq!(clips.len(), 1);
        let clip = &clips[0];
        assert_eq!(clip.id, video);
        let mut preview = Preview::new(&egui::Context::default(), video, 0.0);
        preview.advance(clip, 1.0);
        assert_eq!(preview.at, clip.duration);
        assert!(preview.last_tick.is_none());
    }

    #[test]
    fn the_preview_moves_only_its_layer_and_never_changes_the_design() {
        let (mut session, video, other) = design();
        let doc = session.doc_mut().unwrap();
        doc.get_mut(other).unwrap().fills = doc.node(video).unwrap().fills.clone();
        let ds = session.ds().unwrap();
        let mut controls = VideoControls::default();
        controls.collect(&ds.doc, ds.page);
        let clips = &controls.clips;
        assert_eq!(clips.len(), 2);
        let clip = clips.iter().find(|c| c.id == video).unwrap();
        let view = View { origin: (-320.0, -100.0), scale: 1.0, width: 640, height: 200 };
        let done = render_now(&job(ds, clip, 1, view, false)).unwrap();
        let image = done.image.whole().unwrap();
        assert!(image[(160, 100)].r() > 180, "the chosen layer shows the bright second frame");
        assert!(image[(480, 100)].r() < 60, "the other copy stays on its dark first frame");
        let PaintKind::Image(fill) = &ds.doc.node(video).unwrap().fills[0].kind else { panic!() };
        assert_eq!(fill.video.playhead, None);
    }

    #[test]
    fn play_pause_seek_export_and_close_on_the_canvas_leave_the_selection_alone() {
        struct SaveTo(std::path::PathBuf);
        impl Services for SaveTo {
            fn pick_save(&mut self, _: &str, name: &str, exts: &[&str]) -> DialogFuture {
                assert_eq!(exts, ["mp4"]);
                assert!(name.ends_with(".mp4"));
                Box::pin(std::future::ready(Some(self.0.clone())))
            }
        }
        let file = std::env::temp_dir().join(format!("designer-preview-{}.mp4", std::process::id()));
        let (mut session, video, plain) = design();
        let made = session.execute("node.create", &json!({"type":"frame","width":340,"height":340,"x":-330,"y":-150})).unwrap();
        let slide = NodeId(made["id"].as_u64().unwrap());
        session.execute("node.reparent", &json!({"ids":[video], "parent":slide})).unwrap();
        let mut app = FigApp::new(session, Box::new(SaveTo(file.clone())));
        let ctx = framework::headless_context();
        let mut controls = VideoControls::default();
        let mut time = 0.0;
        let mut frame = |app: &mut FigApp, controls: &mut VideoControls, events| {
            time += 0.01;
            let input =
                egui::RawInput { screen_rect: Some(Rect::from_min_size(Pos2::ZERO, vec2(1440.0, 900.0))), time: Some(time), events, ..Default::default() };
            app.before_input(&ctx);
            let mut out = ctx.run_ui(input, |ui| {
                controls.before_ui(&ctx);
                app.ui(ui);
                controls.show(app, ui);
            });
            out.textures_delta.clear();
        };
        for _ in 0..3 {
            frame(&mut app, &mut controls, vec![]);
        }
        let doc = app.session.ds().unwrap().doc.clone();
        let selection = app.session.selection().to_vec();
        assert!(ctx.read_response(Id::unique(("video", plain))).is_none());
        let play = ctx.read_response(Id::unique(("video", video))).expect("a play button even before selection").rect.center();
        let bounds = video::bounds(&doc, video).unwrap();
        assert!(play.distance(app.to_screen(bounds.center().x, bounds.center().y)) < 0.1);
        let slide = doc.world_bounds(slide).unwrap();
        let slide = Rect::from_min_max(app.to_screen(slide.x0, slide.y0), app.to_screen(slide.x1, slide.y1));
        let id = Id::unique(("preview", video));
        let mut gesture = |start: Pos2, end: Pos2, controls: &mut VideoControls| {
            for pressed in [true, false] {
                let pos = if pressed { start } else { end };
                let button = Event::PointerButton { pos, button: egui::PointerButton::Primary, pressed, modifiers: Default::default() };
                frame(&mut app, controls, vec![Event::PointerMoved(pos), button]);
                if pressed && start != end {
                    frame(&mut app, controls, vec![Event::PointerMoved(end)]);
                }
            }
            frame(&mut app, controls, vec![]);
        };
        gesture(play, play, &mut controls);
        assert!(controls.active.as_ref().unwrap().last_tick.is_some());
        let bar = ctx.read_response(id.with("bar")).unwrap().rect;
        assert!(!bar.intersects(slide));
        gesture(play, play, &mut controls);
        assert!(controls.active.as_ref().unwrap().last_tick.is_none());
        gesture(play, play, &mut controls);
        assert!(controls.active.as_ref().unwrap().last_tick.is_some());
        let pause = ctx.read_response(id.with(Icon::Pause)).unwrap().rect.center();
        gesture(pause, pause, &mut controls);
        assert!(controls.active.as_ref().unwrap().last_tick.is_none());
        gesture(pause + vec2(45.0, 0.0), pause + vec2(145.0, 0.0), &mut controls);
        assert!(controls.active.as_ref().unwrap().at > 0.15, "the bar seeks while paused");
        let export = ctx.read_response(id.with("mp4")).unwrap().rect.center();
        gesture(export, export, &mut controls);
        if let Some(save) = controls.saving.take() {
            assert!(save.result.recv_timeout(Duration::from_secs(10)).unwrap());
        }
        let bytes = std::fs::read(&file).unwrap();
        std::fs::remove_file(file).unwrap();
        let movie = figcraft_format::video::Clip::open(Arc::new(bytes)).expect("a playable MP4");
        assert!((movie.timing().0 - 0.3).abs() < 0.01, "the whole clip even after a seek");
        let close = ctx.read_response(id.with(Icon::Close)).unwrap().rect.center();
        gesture(close, close, &mut controls);
        assert!(controls.active.is_none());
        assert!(Arc::ptr_eq(&doc, &app.session.ds().unwrap().doc));
        assert_eq!(selection, app.session.selection());
    }
}
