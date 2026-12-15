use super::*;
use crate::video;
use egui::{Color32, ColorImage, Id, Sense, TextureHandle, Ui, pos2, vec2};
use figcraft_ui_egui::FigApp;
use std::sync::{Arc, mpsc};
use std::time::{Duration, Instant};

type Stamp = (u64, u64, NodeId, u32);
type Preview = mpsc::Receiver<(Stamp, Result<ColorImage, String>)>;
struct PictureJob {
    doc: Arc<Document>,
    stamp: Stamp,
    resolution: f64,
    ctx: egui::Context,
    send: mpsc::Sender<(Stamp, Result<ColorImage, String>)>,
}
// The panel only submits after consuming its pending result. While a
// render is underway scrubbing updates the next time without queuing frames.
fn renderer() -> mpsc::Sender<PictureJob> {
    let (tx, rx) = mpsc::channel::<PictureJob>();
    std::thread::spawn(move || {
        for PictureJob { doc, stamp, resolution, ctx, send } in rx {
            let result = video::preview(&doc, stamp.2, true, f64::from(stamp.3) / 1000., resolution)
                .map(|p| ColorImage::from_rgba_premultiplied([p.width() as usize, p.height() as usize], p.data()));
            if send.send((stamp, result)).is_ok() {
                ctx.request_repaint()
            }
        }
    });
    tx
}

struct Stroke {
    at: Instant,
    samples: Vec<(Point, f64)>,
}
impl Stroke {
    fn push(&mut self, p: Point) {
        if self.samples.last().is_none_or(|(q, _)| q.distance(p) > 1.) {
            self.samples.push((p, self.at.elapsed().as_secs_f64() * 1000.))
        }
    }
    fn command(&self, frame: NodeId, start: u32, width: f64, colour: &str) -> Option<Value> {
        let mut path = BezPath::new();
        let mut dist = 0.;
        let mut keys = vec![];
        let mut previous = None::<Point>;
        for &(point, ms) in &self.samples {
            if let Some(p) = previous {
                path.line_to(point);
                dist += p.distance(point);
            } else {
                path.move_to(point)
            }
            keys.push(Key { ms: ms + start as f64, value: dist, ease: Ease::Linear });
            previous = Some(point)
        }
        if dist == 0. {
            return None;
        }
        for k in &mut keys {
            k.value /= dist
        }
        Some(json!({"op":"draw","name":"Drawing","node":frame,"path":path.to_svg(),"keys":keys,"width":width,"colour":colour}))
    }
}

type Match = mpsc::Receiver<((u64, u64, NodeId, NodeId), Result<Value, String>)>;
type Audio = mpsc::Receiver<Result<Vec<u8>, String>>;
type Export = mpsc::Receiver<Result<(), String>>;
pub struct Panel {
    exporting: Option<Export>,
    preparing: Option<(u64, Audio)>,
    player: Option<(u64, super::sound::Player)>,
    auto: bool,
    snap: bool,
    loop_selection: bool,
    key_editor: Option<(NodeId, u64, String)>,
    key_values: Option<((NodeId, u64, u32), [f64; 5])>,
    portrait: bool,
    hold: u32,
    open: bool,
    source: Option<(u64, NodeId)>,
    start: u32,
    duration: u32,
    stagger: u32,
    ink: [u8; 3],
    width: f64,
    clock: Option<Instant>,
    time: f64,
    texture: Option<(Stamp, TextureHandle)>,
    pending: Option<Preview>,
    renderer: Option<mpsc::Sender<PictureJob>>,
    failed: Option<Stamp>,
    matching: Option<Match>,
    drawing: bool,
    stroke: Option<Stroke>,
    copy: Option<NodeId>,
    word: Option<(NodeId, usize, usize)>,
    attach: Option<NodeId>,
    tracking: bool,
    source_in: u32,
    rate: f64,
    length: u32,
    stored: Option<u32>,
    stretch: bool,
    bar_drag: Option<(NodeId, f64, f64)>,
    error: Option<String>,
}
impl Default for Panel {
    fn default() -> Self {
        Self {
            exporting: None,
            preparing: None,
            player: None,
            auto: true,
            snap: false,
            loop_selection: false,
            key_editor: None,
            key_values: None,
            portrait: false,
            hold: 3000,
            open: false,
            source: None,
            start: 0,
            duration: 550,
            stagger: 120,
            ink: [236, 73, 48],
            width: 7.,
            clock: None,
            time: 0.,
            texture: None,
            pending: None,
            renderer: None,
            failed: None,
            matching: None,
            drawing: false,
            stroke: None,
            copy: None,
            word: None,
            attach: None,
            tracking: false,
            source_in: 0,
            rate: 1.,
            length: 0,
            stored: None,
            stretch: false,
            bar_drag: None,
            error: None,
        }
    }
}

fn swatch(ink: [u8; 3]) -> String {
    format!("#{:02x}{:02x}{:02x}", ink[0], ink[1], ink[2])
}

impl Panel {
    pub fn show(&mut self, app: &mut FigApp, ui: &mut Ui) {
        if let Some(export) = &self.exporting {
            match export.try_recv() {
                Ok(result) => {
                    self.exporting = None;
                    app.toast(result.err().unwrap_or_else(|| "Exported movie".into()))
                }
                Err(mpsc::TryRecvError::Disconnected) => self.exporting = None,
                Err(mpsc::TryRecvError::Empty) => {}
            }
        }
        let Ok(ds) = app.session.ds() else {
            self.close();
            return;
        };
        if app.ui.home || app.ui.present.is_some() || app.ui.export_preview || ds.view.ui_hidden || app.ui.crop.is_some() {
            self.close();
            return;
        }
        let ids: Vec<_> = ds
            .selection
            .iter()
            .flat_map(|&id| if ds.doc.node(id).is_some_and(|n| matches!(n.kind, NodeKind::Section { .. })) { ds.doc.frames_in(id) } else { vec![id] })
            .collect();
        let Some(id) = ids.first().copied() else {
            self.close();
            return;
        };
        let Some(frame) = video::slide(&ds.doc, id) else {
            self.close();
            return;
        };
        let doc = ds.doc.clone();
        if self.source != Some((ds.uid, frame)) {
            let open = self.open;
            let auto = self.auto;
            let copy = if self.source.is_some_and(|(uid, _)| uid == ds.uid) { self.copy } else { None };
            *self = Self {
                open,
                auto,
                renderer: self.renderer.take(),
                exporting: self.exporting.take(),
                source: Some((ds.uid, frame)),
                copy,
                ..Default::default()
            };
        }
        if let Some(t) = &ds.text_edit
            && t.anchor != t.caret
        {
            self.word = Some((t.id, t.anchor.min(t.caret), t.anchor.max(t.caret)))
        }
        let canvas = app.canvas.rect;
        if !canvas.is_positive() {
            return;
        }
        let ctx = ui.ctx().clone();
        if !self.open {
            if ds.interaction.is_some() || app.ui.picker.is_some() {
                return;
            }
            egui::Area::new(Id::unique("Animate selection")).fixed_pos(canvas.right_top() + vec2(-112., 12.)).movable(false).show(&ctx, |ui| {
                if ui.button("▶  Animate").on_hover_text("Animate the selection and play this slide").clicked() {
                    self.open = true;
                    self.stored = None;
                }
            });
            return;
        }
        let length =
            video::length(&doc, frame).map_or_else(|| doc.node(frame).and_then(Motion::read).and_then(|m| m.duration).unwrap_or(2000), |l| l.ms).max(1);
        if self.stored != Some(length) {
            self.length = length;
            self.stored = Some(length)
        }
        let stamp = (ds.uid, ds.revision, frame, id);
        let mut edits = vec![];
        let mut focus = None;
        let mut more = false;
        let mut save = None;
        let mut sequence = false;
        let mut selected_movie = false;
        let page = ds.page;
        let mut open = true;
        let window = egui::Window::new("Animate slide")
            .id(Id::unique("ct-motion"))
            .open(&mut open)
            .default_pos(canvas.right_top() + vec2(-362., 12.))
            .default_width(336.)
            .resizable(true)
            .max_height((canvas.height() - 24.).max(220.))
            .vscroll(true);
        let controls = |ui: &mut Ui| {
            ui.set_min_width(292.);
            self.preview(ui, doc.clone(), stamp, length, &mut edits);
            self.audio(ui, &doc, frame, ds.revision, length);
            if let Some(e) = &self.error {
                ui.colored_label(ui.visuals().error_fg_color, e);
            }
            ui.horizontal_wrapped(|ui| {
                ui.label("Slide");
                ui.add(egui::DragValue::new(&mut self.length).range(1..=u32::MAX).speed(10).suffix(" ms"));
                ui.checkbox(&mut self.stretch, "Stretch");
                if ui.add_enabled(self.length != length, egui::Button::new("Apply")).clicked() {
                    if self.stretch {
                        for layer in doc.subtree(frame) {
                            if doc.node(layer).and_then(span).is_some() {
                                edits.push(json!({"op":"retime","node":layer,"rate":self.length as f64/length as f64}))
                            }
                        }
                    }
                    edits.push(json!({"op":"set","node":frame,"values":{"duration":self.length}}));
                }
                if ui.button("Set poster").clicked() {
                    edits.push(json!({"op":"set","node":frame,"values":{"poster":self.time.round() as u32}}))
                }
            });
            ui.separator();
            let n = doc.node(id).unwrap();
            ui.strong(if ids.len() == 1 { n.name.clone() } else { format!("{} layers", ids.len()) });
            ui.horizontal_wrapped(|ui| {
                ui.label("Start");
                ui.add(egui::DragValue::new(&mut self.start).speed(5).suffix(" ms"));
                ui.label("Length");
                ui.add(egui::DragValue::new(&mut self.duration).range(1..=u32::MAX).speed(5).suffix(" ms"));
                if ids.len() > 1 {
                    ui.label("Stagger");
                    ui.add(egui::DragValue::new(&mut self.stagger).suffix(" ms"));
                }
            });
            ui.horizontal_wrapped(|ui|{
                    for name in ["Fade","Slide","Pop","Zoom","Drift","Rotate","Grow"]{
                        if ui.button(name).clicked(){
                            for (i,target) in ids.iter().enumerate(){
                                edits.push(json!({"op":"move","kind":name,"start":self.start.saturating_add(self.stagger.saturating_mul(i as u32)),"duration":self.duration,"node":target}));
                            }
                        }
                    }
                });
            if ids.len() == 2
                && ids.iter().all(|i| doc.node(*i).is_some_and(|n| matches!(n.kind, NodeKind::Frame)))
                && ui.button("Animate first slide to second").clicked()
            {
                edits.push(json!({"command":"motion.fromStates","params":{"from":id,"to":ids[1],"time":self.start,"duration":self.duration}}));
            }
            ui.separator();
            ui.horizontal(|ui| {
                ui.strong("Ink");
                ui.color_edit_button_srgb(&mut self.ink);
                ui.add(egui::DragValue::new(&mut self.width).range(0.1..=f64::INFINITY).speed(0.5).suffix(" px"));
                if ui.selectable_label(self.drawing, "Draw").on_hover_text("Draw on the preview to replay your gesture").clicked() {
                    self.drawing = !self.drawing;
                    self.tracking = false;
                    self.clock = None;
                }
            });
            if let Some(t) = n.kind.text() {
                ui.horizontal_wrapped(|ui| {
                    if ui.selectable_label(self.word.is_none_or(|w| w.0 != id), "All text").clicked() {
                        self.word = None
                    }
                    let mut pos = 0;
                    for word in t.characters.split_inclusive(char::is_whitespace) {
                        let end = pos + word.trim_end().chars().count();
                        if end > pos && ui.selectable_label(self.word == Some((id, pos, end)), word.trim_end()).clicked() {
                            self.word = Some((id, pos, end))
                        }
                        pos += word.chars().count();
                    }
                });
            }
            let range = self.word.filter(|w| w.0 == id).map(|(_, a, b)| [a, b]);
            ui.horizontal_wrapped(|ui| {
                for name in ["Underline", "Circle", "Highlight", "Arrow", "Strike", "Emphasis"] {
                    if ui.button(name).clicked() {
                        let mut p =
                            json!({"op":"mark","kind":name,"node":id,"range":range,"start":self.start,"duration":self.duration,"colour":swatch(self.ink)});
                        if name != "Highlight" {
                            p["width"] = json!(self.width)
                        }
                        edits.push(p);
                    }
                }
            });
            if matches!(n.kind, NodeKind::Vector { .. }) {
                ui.horizontal_wrapped(|ui| {
                    for (label, op) in [("Draw on", "reveal"), ("Erase", "erase")] {
                        if ui.button(label).clicked() {
                            edits.push(json!({"op":op,"node":id,"start":self.start,"duration":self.duration}))
                        }
                    }
                    if ui.button("Apply ink").clicked() {
                        edits.push(json!({"command":"node.set","params":{"ids":[id],"props":{"stroke":swatch(self.ink),"strokeWeight":self.width}}}));
                    }
                    if ui.button("Attach").clicked() {
                        self.attach = Some(id)
                    }
                    if let Some(a) = Motion::read(n).and_then(|m| m.anchor) {
                        if a.resolve(&doc, frame).is_none() {
                            ui.label("Choose a new target");
                        }
                        if ui.button("Detach").clicked() {
                            edits.push(json!({"op":"detach","node":id}))
                        }
                    }
                });
            }
            if let Some(mark) = self.attach {
                ui.horizontal(|ui| {
                    if id == mark {
                        ui.label("Select the target layer");
                    } else if ui.button("Attach here").clicked() {
                        edits.push(json!({"op":"bind","node":mark,"target":id,"range":range}));
                        self.attach = None;
                    }
                    if ui.button("Cancel").clicked() {
                        self.attach = None
                    }
                });
            }
            ui.horizontal_wrapped(|ui| {
                if ui.button("Copy motion").clicked() {
                    self.copy = Some(id)
                }
                if let Some(source) = self.copy
                    && source != id
                    && ui.button("Paste motion").clicked()
                {
                    edits.push(json!({"op":"copy","node":id,"source":source}));
                }
                if ui.selectable_label(self.tracking, "Track point").on_hover_text("Pick the feature in the preview at the start time").clicked() {
                    self.tracking = !self.tracking;
                    self.drawing = false;
                    self.time = self.start as f64;
                    self.clock = None;
                }
                if ui.button("Clear motion").clicked() {
                    edits.push(json!({"op":"clear","node":id}))
                }
            });
            if video::videos(&doc, n).next().is_some() {
                ui.collapsing("Video timing", |ui| {
                    ui.horizontal_wrapped(|ui| {
                        ui.label("Source");
                        ui.add(egui::DragValue::new(&mut self.source_in).speed(10).suffix(" ms"));
                        ui.label("Speed");
                        ui.add(egui::DragValue::new(&mut self.rate).range(0.0..=f64::INFINITY).speed(0.05).suffix("×"));
                        for name in ["Play", "Freeze", "Reset"] {
                            if ui.button(name).clicked() {
                                let a = self.source_in as f64;
                                let b = if name == "Freeze" { a } else { a + self.duration as f64 * self.rate };
                                let keys = commands::segment(self.start, self.duration, a, b, Ease::Linear);
                                edits.push(json!({"op":"set","node":id,"values":{"source":if name=="Reset"{Value::Null}else{json!(keys)}}}));
                            }
                        }
                    });
                });
            }
            ui.separator();
            ui.horizontal_wrapped(|ui| {
                ui.strong("Timing");
                if ui.button("Keyframes").clicked() {
                    more = true
                }
                ui.checkbox(&mut self.snap, "Snap");
                if span(n).is_some() && ui.button("Start at playhead").clicked() {
                    edits.push(json!({"op":"sync","node":id,"ms":self.time.round()}));
                }
            });
            ui.collapsing("Path and video keys", |ui| {
                self.keys(ui, n, ds.revision, &mut edits);
            });
            for layer in doc.subtree(frame) {
                let Some(n) = doc.node(layer) else { continue };
                if let Some((lo, hi)) = span(n) {
                    self.row(ui, n, (lo, hi), length, &mut edits, &mut focus);
                }
            }
            ui.horizontal_wrapped(|ui| {
                if ui.button("Undo").clicked() {
                    focus = Some(json!({"command":"edit.undo","params":{}}))
                }
                if ui.button("Redo").clicked() {
                    focus = Some(json!({"command":"edit.redo","params":{}}))
                }
                if ui.button("Export poster").clicked() {
                    save = Some(poster(&doc, frame).map(f64::from).unwrap_or(self.time))
                }
            });
            ui.collapsing("Movie export", |ui| {
                ui.horizontal(|ui| {
                    ui.label("Still length");
                    ui.add(egui::DragValue::new(&mut self.hold).range(1..=u32::MAX).speed(25).suffix(" ms"));
                    ui.checkbox(&mut self.portrait, "Fit 9:16");
                });
                sequence = ui
                    .add_enabled(self.exporting.is_none(), egui::Button::new(if self.exporting.is_none() { "Export whole page" } else { "Exporting movie…" }))
                    .clicked();
                selected_movie = ui.add_enabled(self.exporting.is_none(), egui::Button::new("Export selected slides")).clicked();
            });
        };
        window.show(&ctx, controls);
        if sequence || selected_movie {
            let only = selected_movie.then(|| ids.iter().filter_map(|&id| video::slide(&doc, id)).collect::<Vec<_>>());
            let (send, receive) = mpsc::channel();
            self.exporting = Some(receive);
            let (hold, portrait) = (self.hold, self.portrait);
            let doc = doc.clone();
            app.pick_save("Export movie", "Slides.mp4", &["mp4"], move |_, path| {
                std::thread::spawn(move || {
                    let _ = send.send(super::sequence::movie(&doc, page, &path, hold, portrait, only.as_deref()));
                    ctx.request_repaint();
                });
            });
        }
        if let Some(ms) = save {
            let doc = doc.clone();
            app.pick_save("Export poster", "Slide.png", &["png"], move |app, path| {
                match video::still(&doc, frame, ms / 1000.).and_then(|bytes| figcraft_format::write_file_atomic(&path, &bytes).map_err(|e| e.to_string())) {
                    Ok(()) => app.toast("Exported poster"),
                    Err(e) => app.toast(e),
                }
            });
        }
        if let Some(f) = focus {
            app.run(f["command"].as_str().unwrap(), f["params"].clone());
        }
        if !edits.is_empty() {
            self.error = commands::apply(&mut app.session, &edits, "Animate slide").err();
            if self.error.is_none() {
                if edits.iter().any(|e| e["op"] != "set" && e["op"] != "sync") {
                    self.time = self.start.min(length) as f64;
                    self.clock = self.auto.then(Instant::now);
                } else {
                    self.clock = None;
                }
                self.player = None;
                self.preparing = None;
            }
        }
        if more {
            figcraft_ui_egui::motion::set_open(app, true);
            app.ui.motion.playhead_ms = self.time;
            open = false
        }
        if !open {
            self.close()
        }
    }
    fn close(&mut self) {
        self.open = false;
        self.renderer = None;
        self.player = None;
        self.preparing = None;
        self.clock = None;
        self.pending = None;
        self.failed = None;
        self.matching = None;
        self.texture = None;
        self.stroke = None;
    }

    fn preview(&mut self, ui: &mut Ui, doc: Arc<Document>, (uid, rev, frame, id): (u64, u64, NodeId, NodeId), length: u32, edits: &mut Vec<Value>) {
        if let Some(t) = self.clock {
            let next = self.time + t.elapsed().as_secs_f64() * 1000.;
            self.clock = Some(Instant::now());
            let end = f64::from(length);
            let a = f64::from(self.start);
            let b = (a + f64::from(self.duration)).min(end);
            if self.player.is_some() && next >= end {
                self.player = None;
                self.time = end;
                self.clock = None;
            } else if self.loop_selection && self.player.is_none() && b > a {
                self.time = a + (next - a).max(0.) % (b - a);
            } else {
                self.time = next % end;
            }
            ui.ctx().request_repaint_after(Duration::from_millis(16));
        }
        self.time = self.time.min(length as f64);
        let n = doc.node(frame).unwrap();
        let scale = (ui.available_width() as f64 / n.width).min(245. / n.height);
        let size = vec2((n.width * scale) as f32, (n.height * scale) as f32);
        let stamp = (uid, rev, frame, self.time.round() as u32);
        if let Some(rx) = &self.pending {
            match rx.try_recv() {
                Ok((key, result)) => {
                    self.pending = None;
                    if (key.0, key.1, key.2) == (uid, rev, frame) {
                        match result {
                            Ok(image) => self.texture = Some((key, ui.ctx().load_texture("Slide", image, egui::TextureOptions::LINEAR))),
                            Err(e) => {
                                self.failed = Some(key);
                                self.error = Some(e);
                                self.clock = None;
                            }
                        }
                    }
                }
                Err(mpsc::TryRecvError::Disconnected) => self.pending = None,
                Err(mpsc::TryRecvError::Empty) => {}
            }
        }
        if self.pending.is_none() && self.failed != Some(stamp) && self.texture.as_ref().is_none_or(|(k, _)| *k != stamp) && n.width > 0. && n.height > 0. {
            let (tx, rx) = mpsc::channel();
            self.pending = Some(rx);
            let ctx = ui.ctx().clone();
            let resolution = (scale * ctx.pixels_per_point() as f64).min(1.);
            let job = PictureJob { doc: doc.clone(), stamp, resolution, ctx, send: tx };
            if self.renderer.get_or_insert_with(renderer).send(job).is_err() {
                self.renderer = None;
                self.pending = None;
                self.error = Some("The preview worker stopped".into());
            }
        }
        if let Some(rx) = &self.matching {
            match rx.try_recv() {
                Ok((key, result)) => {
                    self.matching = None;
                    if key == (uid, rev, frame, id) {
                        match result {
                            Ok(op) => edits.push(op),
                            Err(e) => self.error = Some(e),
                        }
                    } else {
                        self.error = Some("Selection or slide changed. Track the point again.".into())
                    }
                }
                Err(mpsc::TryRecvError::Disconnected) => self.matching = None,
                Err(mpsc::TryRecvError::Empty) => {
                    ui.horizontal(|ui| {
                        ui.spinner();
                        ui.label("Tracking point…");
                    });
                }
            }
        }
        let (area, _) = ui.allocate_exact_size(vec2(ui.available_width(), size.y), Sense::hover());
        let rect = egui::Rect::from_center_size(area.center(), size);
        let r = ui.interact(rect, Id::unique("motion_drawing"), Sense::click_and_drag());
        ui.painter().rect_filled(area, 5., ui.visuals().faint_bg_color);
        if let Some((_, t)) = &self.texture {
            ui.painter().image(t.id(), rect, egui::Rect::from_min_max(pos2(0., 0.), pos2(1., 1.)), Color32::WHITE);
        }
        if self.tracking || self.drawing {
            r.clone().on_hover_cursor(egui::CursorIcon::Crosshair);
        }
        if let Some(pos) = r.interact_pointer_pos() {
            let at = (rect.clamp(pos) - rect.min) / scale as f32;
            let point = Point::new(at.x as f64, at.y as f64);
            if self.tracking && r.clicked() {
                let p = json!({"op":"track","node":id,"point":[point.x,point.y],"start":self.start,"duration":self.duration});
                let (tx, rx) = mpsc::channel();
                self.matching = Some(rx);
                let ctx = ui.ctx().clone();
                std::thread::spawn(move || {
                    let result = super::tracking::track(&doc, frame, &p).map(|(x, y)| json!({"op":"set","node":id,"values":{"x":x,"y":y}}));
                    if tx.send(((uid, rev, frame, id), result)).is_ok() {
                        ctx.request_repaint()
                    }
                });
                self.tracking = false;
            } else if self.drawing {
                if r.drag_started() {
                    self.stroke = Some(Stroke { at: Instant::now(), samples: vec![] });
                    self.clock = None
                }
                if let Some(stroke) = self.stroke.as_mut() {
                    stroke.push(point)
                }
            }
        }
        if let Some(stroke) = &self.stroke {
            let points = stroke.samples.iter().map(|(p, _)| rect.min + vec2(p.x as f32, p.y as f32) * scale as f32).collect();
            let [r, g, b] = self.ink;
            ui.painter().add(egui::Shape::line(points, egui::Stroke::new((self.width * scale) as f32, Color32::from_rgb(r, g, b))));
        }
        if r.drag_stopped()
            && let Some(stroke) = self.stroke.take()
            && let Some(p) = stroke.command(frame, self.start, self.width, &swatch(self.ink))
        {
            edits.push(p)
        }
        ui.horizontal(|ui| {
            if ui.button(if self.clock.is_some() { "Pause" } else { "Play" }).clicked() {
                self.clock = if self.clock.is_none() { Some(Instant::now()) } else { None }
            }
            ui.spacing_mut().slider_width = (ui.available_width() - 106.).max(88.);
            if ui.add(egui::Slider::new(&mut self.time, 0.0..=f64::from(length)).show_value(false)).changed() {
                self.clock = None
            }
            if ui.add(egui::DragValue::new(&mut self.time).range(0.0..=length as f64).fixed_decimals(0).suffix(" ms")).changed() {
                self.clock = None;
            }
        });
    }

    fn row(&mut self, ui: &mut Ui, n: &Node, (lo, hi): (f64, f64), length: u32, edits: &mut Vec<Value>, focus: &mut Option<Value>) {
        ui.horizontal(|ui| {
            if ui.add_sized([95., 21.], egui::Button::new(&n.name).truncate()).clicked() {
                *focus = Some(json!({"command":"select.set","params":{"ids":[n.id]}}))
            }
            let (rail, _) = ui.allocate_exact_size(vec2(ui.available_width(), 20.), Sense::hover());
            let x = |ms: f64| rail.left() + rail.width() * (ms / length as f64) as f32;
            let bar = egui::Rect::from_min_max(pos2(x(lo), rail.top()), pos2(x(hi).max(x(lo) + 8.), rail.bottom())).intersect(rail);
            ui.painter().rect_filled(rail, 4., ui.visuals().faint_bg_color);
            if !bar.is_positive() {
                return;
            }
            let response = ui
                .interact(bar, Id::unique(("motion_bar", n.id.0)), Sense::drag())
                .on_hover_text(format!("{lo:.0}–{hi:.0} ms · Drag to move or drag either end to stretch"));
            if response.drag_started() {
                let handle = (bar.width() / 3.).min(9.);
                let origin = ui.input(|i| i.pointer.press_origin()).unwrap_or(bar.center());
                let resize = if hi <= lo {
                    0.
                } else if origin.x < bar.left() + handle {
                    -1.
                } else if origin.x > bar.right() - handle {
                    1.
                } else {
                    0.
                };
                self.bar_drag = Some((n.id, 0., resize));
            }
            let mut display = bar;
            if let Some((id, delta, resize)) = &mut self.bar_drag
                && *id == n.id
            {
                *delta += f64::from(response.drag_delta().x / rail.width()) * f64::from(length);
                let at = if *resize > 0. { hi } else { lo };
                let d = if self.snap { ((at + *delta) / 50.).round() * 50. - at } else { *delta };
                let (rate, shift) = retiming(lo, hi, d, *resize);
                display.min.x = x(lo * rate + shift);
                display.max.x = x(hi * rate + shift);
                if response.drag_stopped() {
                    edits.push(json!({"op":"retime","node":id,"shift":shift,"rate":rate}));
                    self.bar_drag = None;
                }
            }
            let painter = ui.painter().with_clip_rect(rail);
            painter.rect_filled(display, 4., ui.visuals().selection.bg_fill);
            painter.vline(display.left() + 4., display.y_range(), (1., Color32::WHITE));
            painter.vline(display.right() - 4., display.y_range(), (2., Color32::WHITE));
            painter.vline(x(self.time), rail.y_range(), (1., ui.visuals().text_color()));
        });
    }
}

fn retiming(lo: f64, hi: f64, delta: f64, edge: f64) -> (f64, f64) {
    if hi > lo && edge > 0. {
        let rate = (hi - lo + delta).max(1.) / (hi - lo);
        (rate, lo * (1. - rate))
    } else if hi > lo && edge < 0. {
        let rate = (hi - lo - delta.max(-lo)).max(1.) / (hi - lo);
        (rate, hi * (1. - rate))
    } else {
        (1., delta.max(-lo))
    }
}

impl Panel {
    fn audio(&mut self, ui: &mut Ui, doc: &Arc<Document>, frame: NodeId, rev: u64, length: u32) {
        if self.clock.is_none() || self.player.as_ref().is_some_and(|(r, _)| *r != rev) {
            self.player = None;
        }
        if let Some((r, rx)) = &self.preparing {
            if *r != rev {
                self.preparing = None;
            } else {
                match rx.try_recv() {
                    Ok(result) => {
                        self.preparing = None;
                        match result.and_then(|bytes| super::sound::Player::start(&bytes)) {
                            Ok(player) => {
                                self.error = None;
                                self.player = Some((rev, player));
                                self.time = 0.;
                                self.clock = Some(Instant::now())
                            }
                            Err(e) => self.error = Some(e),
                        }
                    }
                    Err(mpsc::TryRecvError::Disconnected) => self.preparing = None,
                    Err(mpsc::TryRecvError::Empty) => {}
                }
            }
        }
        ui.horizontal_wrapped(|ui| {
            if self.preparing.is_some() {
                if ui.button("Cancel sound preview").clicked() {
                    self.preparing = None;
                }
            } else if self.player.is_none() && ui.button("Play with sound").on_hover_text("Play the full slide once with its export mix").clicked() {
                self.clock = None;
                let (tx, rx) = mpsc::channel();
                let ctx = ui.ctx().clone();
                self.preparing = Some((rev, rx));
                let doc = doc.clone();
                std::thread::spawn(move || {
                    if tx.send(video::preview_audio(&doc, frame, length)).is_ok() {
                        ctx.request_repaint()
                    }
                });
            }
            ui.checkbox(&mut self.auto, "Auto preview");
            ui.checkbox(&mut self.loop_selection, "Loop range").on_hover_text("Loop Start through Length during silent playback");
        });
    }

    fn keys(&mut self, ui: &mut Ui, n: &Node, rev: u64, edits: &mut Vec<Value>) {
        let m = Motion::read(n).unwrap_or_default();
        let ms = self.time.round();
        let stamp = (n.id, rev, ms as u32);
        if self.key_values.as_ref().is_none_or(|(k, _)| *k != stamp) {
            self.key_values =
                Some((stamp, [sample(&m.x, ms, 0.), sample(&m.y, ms, 0.), sample(&m.from, ms, 0.), sample(&m.to, ms, 1.), sample(&m.source, ms, ms)]));
        }
        let (_, values) = self.key_values.as_mut().unwrap();
        for (idx, (key, label, curve)) in [
            ("x", "X offset", &m.x),
            ("y", "Y offset", &m.y),
            ("from", "Stroke start", &m.from),
            ("to", "Stroke end", &m.to),
            ("source", "Source time", &m.source),
        ]
        .into_iter()
        .enumerate()
        {
            if (key == "from" || key == "to") && !matches!(n.kind, NodeKind::Vector { .. }) {
                continue;
            }
            if key == "source" && m.link.is_none() && m.source.is_empty() && !n.fills.iter().chain(&n.strokes).any(|p| matches!(&p.kind, PaintKind::Image(_))) {
                continue;
            }
            ui.horizontal_wrapped(|ui| {
                ui.label(label);
                let value = &mut values[idx];
                let i = curve.partition_point(|k| k.ms < ms);
                let exists = curve.get(i).is_some_and(|k| k.ms == ms);
                if ui.add_enabled(i > 0, egui::Button::new("‹")).on_hover_text("Previous key").clicked() {
                    self.clock = None;
                    self.time = curve[i - 1].ms
                }
                let speed = if key == "to" || key == "from" { 0.01 } else { 1. };
                let r = ui.add(egui::DragValue::new(value).speed(speed));
                if r.has_focus() || r.dragged() {
                    self.clock = None;
                }
                let mut next = curve.clone();
                let set = ui.button(if exists { "Update" } else { "Add key" }).clicked();
                let remove = exists && ui.button("Remove").clicked();
                if remove {
                    next.remove(i);
                } else if set {
                    if exists {
                        next[i].value = *value
                    } else {
                        next.insert(i, Key { ms, value: *value, ease: Ease::Linear });
                    }
                }
                if set || remove {
                    edits.push(json!({"op":"set","node":n.id,"values":{(key):next}}));
                }
                let j = i + usize::from(exists);
                if ui.add_enabled(j < curve.len(), egui::Button::new("›")).on_hover_text("Next key").clicked() {
                    self.clock = None;
                    self.time = curve[j].ms
                }
            });
        }
        ui.collapsing("Edit time, value and easing", |ui| {
            if self.key_editor.as_ref().is_none_or(|(id, r, _)| *id != n.id || *r != rev) {
                let keys = json!({"x":m.x,"y":m.y,"from":m.from,"to":m.to,"source":m.source});
                self.key_editor = Some((n.id, rev, serde_json::to_string_pretty(&keys).unwrap_or_default()));
            }
            let (_, _, text) = self.key_editor.as_mut().unwrap();
            ui.add(egui::TextEdit::multiline(text).code_editor().desired_rows(6).desired_width(ui.available_width()));
            if ui.button("Apply curves").clicked() {
                match serde_json::from_str::<Value>(text) {
                    Ok(v) => edits.push(json!({"op":"set","node":n.id,"values":v})),
                    Err(e) => self.error = Some(e.to_string()),
                }
            }
        });
    }
}

#[test]
fn timing_handles_keep_the_other_edge_fixed() {
    for (edge, a, b) in [(-1., 300., 600.), (0., 300., 700.), (1., 200., 700.)] {
        let (rate, shift) = retiming(200., 600., 100., edge);
        assert_eq!((200. * rate + shift, 600. * rate + shift), (a, b));
    }
}

#[test]
fn opening_and_scrubbing_a_slide_leave_its_document_alone() {
    let mut session = figcraft_engine::Session::new();
    let f = session.execute("node.create", &json!({"type":"frame","width":160,"height":200})).unwrap()["id"].clone();
    let id = session.execute("node.create", &json!({"type":"rectangle","parent":f,"width":100,"height":50})).unwrap()["id"].clone();
    commands::apply(&mut session, &[json!({"op":"move","kind":"Fade","node":id})], "Fade").unwrap();
    session.execute("select.set", &json!({"ids":[id]})).unwrap();
    let saved = session.doc().unwrap().clone();
    let host = crate::host::Host::new(None);
    let mut app = FigApp::new(session, Box::new(host));
    app.ui.home = false;
    app.canvas.rect = egui::Rect::from_min_size(pos2(0., 0.), vec2(900., 800.));
    let ctx = egui::Context::default();
    let mut panel = Panel { open: true, ..Default::default() };
    for time in [0., 200., 400.] {
        panel.time = time;
        let mut output = ctx.run_ui(egui::RawInput::default(), |ui| panel.show(&mut app, ui));
        output.textures_delta.clear();
        assert!(panel.open && panel.stored.is_some());
        assert_eq!(panel.time, time);
    }
    assert_eq!(app.session.doc().unwrap(), &saved);
}
