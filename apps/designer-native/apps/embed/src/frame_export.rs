//! Save one complete moving slide from the Design panel's Export section.

use std::sync::Arc;
use std::sync::mpsc::{self, Receiver, TryRecvError};

use egui::{Align, IdSalt, Layout, Ui, UiBuilder};
use figcraft_doc::{Document, NodeId};
use figcraft_ui_egui::{FigApp, RightTab, i18n::tr, widgets};

use crate::video::ExportSummary;

#[derive(Default)]
pub struct FrameExport {
    pub summary: ExportSummary,
    saving: Option<Save>,
}

impl FrameExport {
    pub fn show(&mut self, app: &mut FigApp, ui: &mut Ui) -> Option<egui::Response> {
        if let Some(save) = &mut self.saving
            && save.finished(app)
        {
            self.saving = None;
        }

        let state = &app.ui;
        if state.home || state.present.is_some() || state.motion_open || state.right_tab != RightTab::Design {
            return None;
        }
        let panel = state.right_panel_rect?;
        let ds = app.session.ds().ok()?;
        let frame = self.summary.selected(ds)?;
        // Follow the Export + as the inspector scrolls. These scopes match the pinned
        // right_panel and its nested UIs. The click test below exercises the real panel.
        let root = ui.scope_id();
        let panel_id = root.with(IdSalt::new(root.with("right_panel")));
        let child = IdSalt::new("child");
        let inspector = panel_id.with(child).with(child).with(child).with(child);
        let add = ui.ctx().read_response(inspector.with(("hdr", tr("Export"), 0usize)))?;
        if !add.enabled() || !add.interact_rect.contains_rect(add.rect) || !panel.contains_rect(add.rect) {
            return None;
        }
        let (slot, layout) = if state.mirrored {
            (panel.with_min_x(add.rect.right() + 4.0), Layout::left_to_right(Align::Center))
        } else {
            (panel.with_max_x(add.rect.left() - 4.0), Layout::right_to_left(Align::Center))
        };
        let slot = slot.with_min_y(add.rect.top()).with_max_y(add.rect.bottom());
        // Pressing Export closes the preview and removes its slider before the release.
        // Keep the button's identity independent of how many controls came before it.
        let id = egui::Id::unique(("frame_mp4", ds.uid, frame));
        let mut row = ui.new_child(UiBuilder::new().scope_id(id).max_rect(slot).layout(layout));
        let label = if self.saving.is_some() { "Exporting…" } else { "Frame as MP4" };
        let response = widgets::button(&mut row, label, false, self.saving.is_none()).on_hover_text(format!("Export {} as MP4", ds.doc.node(frame)?.name));
        if response.clicked() {
            self.saving = Some(Save::start(app, ui.ctx().clone(), ds.doc.clone(), frame));
        }
        Some(response)
    }
}

struct Save {
    result: Receiver<bool>,
}

impl Save {
    fn start(app: &mut FigApp, ctx: egui::Context, doc: Arc<Document>, frame: NodeId) -> Self {
        let name = doc.node(frame).map_or("Video", |n| &n.name).replace(['/', ':'], "-");
        let (send, result) = mpsc::channel();
        let file = if name.to_lowercase().ends_with(".mp4") { name } else { format!("{name}.mp4") };
        app.pick_save("Export MP4", &file, &["mp4"], move |app, path| {
            app.toast("Exporting MP4…");
            // Use the exact design the person selected, even if they keep editing during export.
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

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use egui::{Event, Pos2, Rect, vec2};
    use figcraft_doc::color::{Color, ImageScaleMode, Paint};
    use figcraft_engine::Session;
    use figcraft_format::video::{Clip, Player, test_clip};
    use figcraft_ui_egui::{DialogFuture, Services, framework};
    use serde_json::json;

    use super::*;

    struct SaveTo(std::path::PathBuf);
    impl Services for SaveTo {
        fn pick_save(&mut self, _: &str, name: &str, exts: &[&str]) -> DialogFuture {
            assert_eq!(exts, ["mp4"]);
            assert_eq!(name, "Cover.mp4");
            Box::pin(std::future::ready(Some(self.0.clone())))
        }
    }

    #[test]
    fn the_export_section_saves_the_whole_frame_including_graphics_outside_the_clip() {
        let mut session = Session::new();
        let mut make = |kind, x, y, width, height| {
            let made = session.execute("node.create", &json!({"type":kind, "x":x, "y":y, "width":width, "height":height})).unwrap();
            NodeId(made["id"].as_u64().unwrap())
        };
        let video = make("rectangle", 40, 60, 80, 80);
        let banner = make("rectangle", 0, 0, 160, 32);
        let frame = make("frame", 0, 0, 160, 200);
        let doc = session.doc_mut().unwrap();
        let (hash, ..) = figcraft_format::add_image(doc, test_clip(&[30, 220, 110]).unwrap()).unwrap();
        doc.get_mut(video).unwrap().fills = vec![Paint::image(hash, ImageScaleMode::Fill)];
        doc.get_mut(banner).unwrap().fills = vec![Paint::solid(Color::new(1.0, 0.0, 0.0, 1.0))];
        doc.get_mut(frame).unwrap().name = "Cover".into();
        doc.get_mut(frame).unwrap().fills = vec![Paint::solid(Color::WHITE)];
        let mut exports = FrameExport::default();
        session.execute("select.set", &json!({"ids":[video]})).unwrap();
        assert!(exports.summary.selected(session.ds().unwrap()).is_none(), "no MP4 shortcut for a loose movie");
        session.execute("node.reparent", &json!({"ids":[video, banner], "parent":frame})).unwrap();
        session.execute("select.set", &json!({"ids":[video]})).unwrap();
        assert_eq!(exports.summary.selected(session.ds().unwrap()), Some(frame));
        session.execute("select.set", &json!({"ids":[frame]})).unwrap();

        let folder = tempfile::tempdir().unwrap();
        let file = folder.path().join("Cover.mp4");
        let mut app = FigApp::new(session, Box::new(SaveTo(file.clone())));
        let ctx = framework::headless_context();
        let mut controls = crate::video_controls::VideoControls::default();
        let mut render = |app: &mut FigApp, exports: &mut FrameExport, height, events| {
            let mut button = None;
            let input = egui::RawInput { screen_rect: Some(Rect::from_min_size(Pos2::ZERO, vec2(1440.0, height))), events, ..Default::default() };
            app.before_input(&ctx);
            let mut out = ctx.run_ui(input, |ui| {
                app.ui(ui);
                controls.show(app, ui);
                button = exports.show(app, ui).map(|response| response.rect);
            });
            out.textures_delta.clear();
            button
        };
        render(&mut app, &mut exports, 1200.0, vec![]);
        render(&mut app, &mut exports, 1200.0, vec![]).expect("Frame as MP4 without adding a still export setting");
        app.session.execute("export.add", &json!({"ids":[frame]})).unwrap();
        let doc = app.session.ds().unwrap().doc.clone();
        assert!(render(&mut app, &mut exports, 720.0, vec![]).is_none(), "scrolled out of view");
        let wheel = Event::MouseWheel {
            unit: egui::MouseWheelUnit::Point,
            delta: vec2(0.0, -600.0),
            modifiers: Default::default(),
            phase: egui::TouchPhase::Move,
            source: egui::MouseWheelSource::Unknown,
        };
        let panel = app.ui.right_panel_rect.unwrap();
        render(&mut app, &mut exports, 720.0, vec![Event::PointerMoved(panel.center()), wheel]);
        for _ in 0..30 {
            render(&mut app, &mut exports, 720.0, vec![]);
        }
        let button = render(&mut app, &mut exports, 720.0, vec![]).expect("Frame as MP4 after scrolling to the Export section");
        assert!(app.ui.right_panel_rect.unwrap().contains_rect(button));
        let mut click = |pos| {
            for pressed in [true, false] {
                let event = Event::PointerButton { pos, button: egui::PointerButton::Primary, pressed, modifiers: Default::default() };
                render(&mut app, &mut exports, 720.0, vec![Event::PointerMoved(pos), event]);
            }
            render(&mut app, &mut exports, 720.0, vec![]);
        };
        click(ctx.read_response(egui::Id::unique(("video", video))).unwrap().rect.center());
        assert!(ctx.read_response(egui::Id::unique(("preview", video)).with("bar")).is_some());
        click(button.center());
        if let Some(save) = exports.saving.take() {
            assert!(save.result.recv_timeout(Duration::from_secs(10)).unwrap());
        }
        assert_eq!(app.session.selection(), &[frame]);
        assert!(Arc::ptr_eq(&doc, &app.session.ds().unwrap().doc), "the existing PNG setting is untouched");
        let clip = Clip::open(Arc::new(std::fs::read(file).unwrap())).unwrap();
        assert!((clip.timing().0 - 0.3).abs() < 0.01);
        let mut player = Player::new(clip).unwrap();
        for (time, bright) in [(0.05, false), (0.15, true)] {
            let picture = player.frame_at(time).unwrap();
            assert_eq!((picture.width, picture.height), (160, 200));
            let pixel = |x: usize, y: usize| &picture.rgba[(y * 160 + x) * 4..][..3];
            let red = pixel(80, 16);
            assert!(red[0] > 200 && red[1] < 40, "the banner stays red");
            assert!(pixel(80, 180).iter().all(|channel| *channel > 240), "the white background stays visible");
            assert_eq!(pixel(80, 100)[0] > 150, bright, "the video plays within the frame");
        }
    }
}
