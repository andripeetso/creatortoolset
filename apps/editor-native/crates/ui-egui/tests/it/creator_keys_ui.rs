//! The Creator Toolset keys, as the Mac app starts the editor: Q, W and E at the playhead from a plain key press.

use egui_kittest::Harness;
use filmcraft_engine::Session;
use filmcraft_ui_egui::FilmcraftApp;
use serde_json::json;

use crate::support::{Drive, build, builder, demo_session, driver, start, with_snapshots};

driver!(Driver);

#[test]
fn embedded_editor_keeps_its_tools_in_both_appearances() {
    let (tx, rx) = std::sync::mpsc::channel();
    let mut app = FilmcraftApp::new(demo_session()).with_control(rx);
    app.creator.enabled = true;
    app.creator.embedded = true;
    app.session.prefs.appearance.animations = false;
    app.session.prefs.appearance.highlight_color = "#db2777".into();
    let workspace = filmcraft_ui_egui::dock::find(&app.workspaces, "Creator Toolset").unwrap();
    app.set_workspace(&workspace);
    let harness = build(with_snapshots(builder().with_size(egui::vec2(1392.0, 846.0))), app);
    let mut d = start(Driver { harness, tx });
    for theme in ["light", "dark"] {
        d.ok("ui.set", json!({"theme": theme}));
        d.frames(3);
        let tokens = d.harness.state().tokens;
        assert_eq!(tokens.kind == filmcraft_ui_egui::theme::ThemeKind::Light, theme == "light");
        assert!(tokens.focus.r() > tokens.focus.b());
        let [x, _, w, _] = d.element("menu.Help").unwrap();
        assert!(x + w <= d.element("creator_bar.captions").unwrap()[0]);
        for tool in ["captions", "design", "workspace"] {
            assert!(d.has(&format!("creator_bar.{tool}")));
        }
        d.snapshot(&format!("embedded-{theme}"), None);
    }
    d.harness.set_size(egui::vec2(480.0, 680.0));
    d.frames(3);
    let [x, _, w, _] = d.element("menu.compact").unwrap();
    assert!(x + w <= d.element("creator_bar.captions").unwrap()[0]);
    let [left, top, width, height] = d.element("panel.CreatorLibrary").unwrap();
    for id in ["creator_library.search", "creator_library.search_btn", "creator_library.view"] {
        let [x, y, w, h] = d.element(id).unwrap();
        assert!(x >= left && x + w <= left + width && y >= top && y + h <= top + height, "{id} is clipped");
    }
    d.snapshot("embedded-compact", None);
    let grid = d.harness.state().creator.library_grid;
    d.click_settle("creator_library.view", 3);
    assert_ne!(d.harness.state().creator.library_grid, grid);
    d.click_settle("creator_bar.workspace", 3);
    assert!(d.has("creator_bar.ws.Editing"));
}

fn creator() -> Harness<'static, FilmcraftApp> {
    let mut session = Session::default();
    session.execute("file.openDemoProject", json!({})).unwrap();
    session.shortcuts.start_with(filmcraft_engine::shortcuts::CREATOR_PRESET);
    let mut harness = Harness::builder().with_size(egui::vec2(1600.0, 1000.0)).with_step_dt(1.0 / 60.0).build_eframe(move |cc| {
        filmcraft_ui_egui::framework::install_headless(&cc.egui_ctx);
        let mut app = FilmcraftApp::new(session);
        app.creator.enabled = true;
        app.creator.embedded = true;
        if let Some(w) = filmcraft_ui_egui::dock::find(&app.workspaces, "Creator Toolset") {
            app.set_workspace(&w);
        }
        app
    });
    harness.step();
    harness
}

fn v1(h: &Harness<'static, FilmcraftApp>) -> Vec<(i64, i64)> {
    let seq = h.state().session.active_sequence().unwrap();
    seq.video_tracks[0].items.iter().map(|i| (i.start.0, i.end().0)).collect()
}

#[test]
fn q_w_e_cut_and_trim_at_the_playhead() {
    for key in [egui::Key::Q, egui::Key::W, egui::Key::E] {
        let mut h = creator();
        let (start, end) = v1(&h)[1];
        let mid = start + (end - start) / 2;
        h.state_mut().session.set_playhead(filmcraft_time::Tick(mid));
        h.step();
        let before = v1(&h);
        h.key_press(key);
        h.step();
        h.step();
        assert_ne!(v1(&h), before, "{key:?} changed V1 (status: {})", h.state().ui.status);
    }
}

/// The tools are on DaVinci Resolve's keys: A Selection, B Blade, T Trim, R Rate Stretch.
#[test]
fn tools_are_on_resolve_keys() {
    use filmcraft_ui_egui::state::Tool;
    let mut h = creator();
    for (key, tool) in [(egui::Key::B, Tool::Razor), (egui::Key::A, Tool::Selection), (egui::Key::T, Tool::Ripple), (egui::Key::R, Tool::RateStretch)] {
        h.key_press(key);
        h.step();
        assert_eq!(h.state().ui.tool, tool, "{key:?}");
    }
}
