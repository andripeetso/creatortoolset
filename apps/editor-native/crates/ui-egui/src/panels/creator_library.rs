//! Native Media Library & Local Ingest panel for Creator Toolset.
//!
//! Provides debounced workspace Media Library search (`CreatorUiEvent::LibrarySearch`), click-to-preview
//! in the Source monitor or drop-to-timeline (`CreatorUiEvent::LibraryDrop`), and an amber local-ingest
//! banner (`CreatorUiEvent::IngestLocal`) whenever unsynced local files exist in the active timeline.

use std::path::Path;

use egui::{Color32, CornerRadius, Margin, Rect, RichText, Sense, Stroke, vec2};
use filmcraft_creator_toolset::LibraryClipMeta;
use serde_json::{Value, json};

use crate::FilmcraftApp;
use crate::creator::{self, CreatorUiEvent};
use crate::dock::PanelKind;
use crate::icons::{self, Icon};
use crate::theme::Tokens;

/// Debounce delay (seconds) before pushing an automatic `LibrarySearch` after typing.
const SEARCH_DEBOUNCE_S: f64 = 0.28;

/// Grid tile width (points); the thumbnail is 16:9 above the clip's name.
const TILE_W: f32 = 112.0;
/// Fixed list row height (points) for virtualized scrolling.
const ROW_H: f32 = 46.0;

enum LibraryAction {
    Search(String),
    LoadMore(String),
    IngestLocal,
    OpenInSource { path: String, version_id: String },
    DropClip { version_id: String },
}

/// Draw the Media Library panel inside `rect`.
pub fn show(app: &mut FilmcraftApp, ui: &mut egui::Ui, rect: Rect) {
    for (path, img) in app.creator.library_thumbs.drain_ready() {
        app.insert_thumb_image(ui.ctx(), &thumb_tex_name(&path), img);
    }

    let t = app.tokens;
    let mut child = ui.new_child(egui::UiBuilder::new().max_rect(rect.shrink2(vec2(8.0, 6.0))));
    let ui = &mut child;

    let mut action: Option<LibraryAction> = None;

    if let Some(act) = draw_search_bar(app, ui, &t) {
        action = Some(act);
    }

    let local_count = creator::cached_local_source_count(&app.session, &mut app.creator);
    if local_count > 0 && !app.creator.read_only && draw_local_ingest_banner(app, ui, local_count) {
        action = Some(LibraryAction::IngestLocal);
    }

    ui.add_space(4.0);
    if let Some(act) = draw_items_list(app, ui, &t) {
        action = Some(act);
    }

    if let Some(act) = action {
        apply_action(app, act);
    }
}

fn thumb_tex_name(path: &str) -> String {
    format!("thumb-lib-{path}")
}

fn draw_search_bar(app: &mut FilmcraftApp, ui: &mut egui::Ui, t: &Tokens) -> Option<LibraryAction> {
    let mut trigger = None;
    let now = app.now();

    ui.horizontal_wrapped(|ui| {
        let width = ui.available_width();
        let remaining = width - 2.0 * (26.0 + ui.spacing().item_spacing.x);
        // In a narrow dock, keep both buttons together on a second row.
        let edit_w = if remaining < 48.0 { width } else { remaining };
        let resp = ui.add_sized(
            vec2(edit_w, 24.0),
            egui::TextEdit::singleline(&mut app.creator.library_query).id_salt("creator-library-search").hint_text("Search media library…").text_color(t.text),
        );
        app.auto.add("creator_library.search", resp.rect, "Search media library");

        let enter_pressed = resp.lost_focus() && ui.input(|i| i.key_pressed(egui::Key::Enter));
        if resp.changed() {
            app.creator.library_search_pending_since = Some(now);
        }
        if enter_pressed {
            app.creator.library_search_pending_since = None;
            app.creator.library_last_dispatched = app.creator.library_query.clone();
            app.creator.library_initialized = true;
            trigger = Some(LibraryAction::Search(app.creator.library_query.clone()));
        }

        let btn = ui.add_sized(vec2(26.0, 24.0), egui::Button::new("").fill(t.control_surface)).on_hover_text("Search");
        icons::paint(ui.painter(), btn.rect.shrink(5.0), Icon::Search, if btn.hovered() { t.text } else { t.text_dim });
        app.auto.add("creator_library.search_btn", btn.rect, "Search");
        if btn.clicked() {
            app.creator.library_search_pending_since = None;
            app.creator.library_last_dispatched = app.creator.library_query.clone();
            app.creator.library_initialized = true;
            trigger = Some(LibraryAction::Search(app.creator.library_query.clone()));
        }

        let (view_icon, view_tip) = if app.creator.library_grid { (Icon::ListView, "List view") } else { (Icon::IconView, "Thumbnail view") };
        let view = ui.add_sized(vec2(26.0, 24.0), egui::Button::new("").fill(t.control_surface)).on_hover_text(view_tip);
        icons::paint(ui.painter(), view.rect.shrink(5.0), view_icon, if view.hovered() { t.text } else { t.text_dim });
        app.auto.add("creator_library.view", view.rect, view_tip);
        if view.clicked() {
            app.creator.library_grid = !app.creator.library_grid;
        }
    });

    if trigger.is_none() {
        if let Some(since) = app.creator.library_search_pending_since {
            if now - since >= SEARCH_DEBOUNCE_S {
                app.creator.library_search_pending_since = None;
                if app.creator.library_last_dispatched != app.creator.library_query {
                    app.creator.library_last_dispatched = app.creator.library_query.clone();
                    app.creator.library_initialized = true;
                    trigger = Some(LibraryAction::Search(app.creator.library_query.clone()));
                }
            } else {
                ui.ctx().request_repaint_after(std::time::Duration::from_millis(80));
            }
        } else if !app.creator.library_initialized && app.creator.enabled && app.creator.library_items.is_empty() && !app.creator.library_loading {
            app.creator.library_initialized = true;
            app.creator.library_last_dispatched = app.creator.library_query.clone();
            trigger = Some(LibraryAction::Search(app.creator.library_query.clone()));
        }
    }

    ui.add_space(6.0);
    trigger
}

fn draw_local_ingest_banner(app: &mut FilmcraftApp, ui: &mut egui::Ui, local_count: usize) -> bool {
    let mut clicked = false;
    let bg = Color32::from_rgb(0x3a, 0x26, 0x10);
    let border = Color32::from_rgb(0xd9, 0x77, 0x06);
    let amber = Color32::from_rgb(0xfb, 0xbf, 0x24);

    let frame = egui::Frame::new().fill(bg).stroke(Stroke::new(1.0, border)).corner_radius(CornerRadius::same(5)).inner_margin(Margin::symmetric(8, 6));
    frame.show(ui, |ui| {
        ui.set_width(ui.available_width());
        ui.horizontal_wrapped(|ui| {
            ui.label(RichText::new(format!("Local clips ({local_count}) — Process & ingest")).size(11.5).strong().color(amber));
            ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                let btn = egui::Button::new(RichText::new("Process & ingest").size(11.0).strong().color(Color32::BLACK)).fill(amber);
                let resp = ui.add(btn);
                app.auto.add("creator_library.ingest_local", resp.rect, "Process & ingest");
                if resp.clicked() {
                    clicked = true;
                }
            });
        });
    });
    ui.add_space(4.0);
    clicked
}

fn visible_items(app: &FilmcraftApp) -> Vec<LibraryClipMeta> {
    if !app.creator.library_items.is_empty() {
        return app.creator.library_items.clone();
    }
    if app.creator.library_query.trim().is_empty()
        && let Some(sess) = &app.creator.session
        && !sess.library_clips.is_empty()
    {
        return sess.library_clips.clone();
    }
    Vec::new()
}

fn draw_items_list(app: &mut FilmcraftApp, ui: &mut egui::Ui, t: &Tokens) -> Option<LibraryAction> {
    let items = visible_items(app);
    let mut action = None;

    if app.creator.library_loading {
        let r = ui.label(RichText::new("Searching media library…").size(11.5).color(t.text_dim));
        app.auto.add("creator_library.loading", r.rect, "Searching media library");
        ui.add_space(4.0);
    } else if let Some(err_msg) = app.creator.library_error.clone() {
        ui.horizontal_wrapped(|ui| {
            let r = ui.label(RichText::new(format!("Search failed: {err_msg}")).size(11.5).color(Color32::from_rgb(0xfb, 0xbf, 0x24)));
            app.auto.add("creator_library.error", r.rect, &err_msg);
            let retry = ui.add(egui::Button::new(RichText::new("Retry").size(10.5).color(t.text)).fill(t.control_surface));
            app.auto.add("creator_library.retry", retry.rect, "Retry");
            if retry.clicked() {
                action = Some(match app.creator.library_next.clone() {
                    Some(cursor) if !items.is_empty() => LibraryAction::LoadMore(cursor),
                    _ => LibraryAction::Search(app.creator.library_query.clone()),
                });
            }
        });
        ui.add_space(4.0);
    }

    if items.is_empty() && !app.creator.library_loading {
        if app.creator.library_error.is_some() {
            return action;
        }
        let msg = if app.creator.library_query.trim().is_empty() {
            "Search your workspace media library to preview or drop clips."
        } else {
            "No matching clips in the media library."
        };
        let r = ui.label(RichText::new(msg).size(11.5).color(t.text_dim));
        app.auto.add("creator_library.empty", r.rect, msg);
        return action;
    }

    let mut near_end = false;
    if app.creator.library_grid {
        let cols = ((ui.available_width() + 6.0) / (TILE_W + 6.0)).floor().max(1.0) as usize;
        let row_h = TILE_W * 9.0 / 16.0 + 36.0;
        let row_count = items.len().div_ceil(cols);
        egui::ScrollArea::vertical().id_salt("creator-library-scroll").auto_shrink([false, false]).show_rows(ui, row_h, row_count, |ui, row_range| {
            near_end = row_range.end + 4 >= row_count;
            for row in row_range {
                let start = row * cols;
                let end = (start + cols).min(items.len());
                ui.horizontal(|ui| {
                    ui.spacing_mut().item_spacing.x = 6.0;
                    for (col, item) in items[start..end].iter().enumerate() {
                        if let Some(act) = draw_item_tile(app, ui, t, start + col, item) {
                            action = Some(act);
                        }
                    }
                });
                ui.add_space(6.0);
            }
        });
    } else {
        egui::ScrollArea::vertical().id_salt("creator-library-scroll").auto_shrink([false, false]).show_rows(ui, ROW_H, items.len(), |ui, row_range| {
            near_end = row_range.end + 8 >= items.len();
            for idx in row_range {
                if let Some(act) = draw_item_row(app, ui, t, idx, &items[idx]) {
                    action = Some(act);
                }
                ui.add_space(4.0);
            }
        });
    }
    if action.is_none()
        && near_end
        && !app.creator.library_loading
        && app.creator.library_error.is_none()
        && let Some(cursor) = app.creator.library_next.clone()
    {
        action = Some(LibraryAction::LoadMore(cursor));
    }
    action
}

/// One grid tile: the clip's thumbnail (or its kind's icon until one is there), its name and length.
fn draw_item_tile(app: &mut FilmcraftApp, ui: &mut egui::Ui, t: &Tokens, idx: usize, item: &LibraryClipMeta) -> Option<LibraryAction> {
    let kind = normalized_kind(item);
    let (rect, resp) = ui.allocate_exact_size(vec2(TILE_W, TILE_W * 9.0 / 16.0 + 30.0), Sense::click());
    let pic = Rect::from_min_size(rect.min, vec2(TILE_W, TILE_W * 9.0 / 16.0));
    let painter = ui.painter_at(rect);
    painter.rect_filled(pic, 4.0, t.control_surface);
    let thumb = item.extra.get("thumbPath").and_then(Value::as_str).and_then(|path| thumb_texture(app, ui.ctx(), path));
    match thumb {
        Some((tex_id, size)) => {
            // fit the picture inside the 16:9 box, keeping its own shape (vertical clips stay vertical)
            let scale = (pic.width() / size.x.max(1.0)).min(pic.height() / size.y.max(1.0));
            let shown = Rect::from_center_size(pic.center(), size * scale);
            painter.image(tex_id, shown, Rect::from_min_max(egui::pos2(0.0, 0.0), egui::pos2(1.0, 1.0)), Color32::WHITE);
        }
        None => {
            let icon = match kind {
                "audio" => Icon::Audio,
                "image" => Icon::Image,
                _ => Icon::Film,
            };
            icons::paint(&painter, Rect::from_center_size(pic.center(), vec2(20.0, 20.0)), icon, t.text_dim);
        }
    }
    if let Some(dur) = item_duration_seconds(item) {
        let total = dur.round().max(0.0) as u64;
        let label = format!("{}:{:02}", total / 60, total % 60);
        let galley = painter.layout_no_wrap(label, egui::FontId::proportional(10.0), Color32::WHITE);
        let badge = Rect::from_min_size(pic.right_bottom() - galley.size() - vec2(8.0, 6.0), galley.size() + vec2(6.0, 2.0));
        painter.rect_filled(badge, 3.0, Color32::from_black_alpha(170));
        painter.galley(badge.min + vec2(3.0, 1.0), galley, Color32::WHITE);
    }
    let name = painter.layout(item.name.clone(), egui::FontId::proportional(11.0), t.text, TILE_W);
    let name_rect = Rect::from_min_size(egui::pos2(rect.left(), pic.bottom() + 4.0), vec2(TILE_W, 26.0));
    ui.painter_at(name_rect).galley(name_rect.min, name, t.text);

    let add_rect = Rect::from_min_size(egui::pos2(pic.right() - 22.0, pic.top() + 4.0), vec2(18.0, 18.0));
    let mut add_clicked = false;
    let pointer_over_tile = resp.hovered() || ui.rect_contains_pointer(rect);
    if !app.creator.read_only && pointer_over_tile {
        let add_resp =
            ui.interact(add_rect, ui.make_persistent_id(("creator-lib-tile-add", &item.version_id, idx)), Sense::click()).on_hover_text("Add to timeline");
        painter.rect_filled(add_rect, 3.0, if add_resp.hovered() { t.accent } else { Color32::from_black_alpha(185) });
        let plus = painter.layout_no_wrap("+".to_string(), egui::FontId::proportional(12.0), Color32::WHITE);
        painter.galley(add_rect.center() - plus.size() * 0.5, plus, Color32::WHITE);
        app.auto.add(&format!("creator_library.drop.{idx}"), add_rect, &format!("Add {}", item.name));
        add_clicked = add_resp.clicked();
    }
    if pointer_over_tile {
        painter.rect_stroke(pic, 4.0, Stroke::new(1.5, t.accent), egui::StrokeKind::Inside);
    }
    app.auto.add(&format!("creator_library.item.{idx}"), rect, &item.name);
    let resp = resp.on_hover_text(format!("{}\n{}", item.name, format_item_meta(item, kind)));
    if add_clicked || (resp.double_clicked() && !app.creator.read_only) {
        return Some(LibraryAction::DropClip { version_id: item.version_id.clone() });
    }
    if resp.clicked() {
        return resolved_local_path(app, item).map(|path| LibraryAction::OpenInSource { path, version_id: item.version_id.clone() });
    }
    None
}

/// The thumbnail at `path` as an LRU-managed texture; queues background decoding on miss.
fn thumb_texture(app: &mut FilmcraftApp, ctx: &egui::Context, path: &str) -> Option<(egui::TextureId, egui::Vec2)> {
    let name = thumb_tex_name(path);
    if let Some(tex) = app.touch_thumb_texture(ctx, &name) {
        return Some(tex);
    }
    app.creator.library_thumbs.request(ctx, path);
    None
}

fn draw_item_row(app: &mut FilmcraftApp, ui: &mut egui::Ui, t: &Tokens, idx: usize, item: &LibraryClipMeta) -> Option<LibraryAction> {
    let local_path = resolved_local_path(app, item);
    let kind = normalized_kind(item);
    let icon = match kind {
        "audio" => Icon::Audio,
        "image" => Icon::Image,
        _ => Icon::Film,
    };
    let meta_line = format_item_meta(item, kind);

    let mut action = None;
    let frame = egui::Frame::new()
        .fill(t.control_surface)
        .stroke(Stroke::new(1.0, t.field_border))
        .corner_radius(CornerRadius::same(4))
        .inner_margin(Margin::symmetric(8, 5));

    let out = frame.show(ui, |ui| {
        ui.set_width(ui.available_width());
        ui.set_min_height(30.0);
        ui.horizontal(|ui| {
            match item.extra.get("thumbPath").and_then(Value::as_str).and_then(|p| thumb_texture(app, ui.ctx(), p)) {
                Some((tex_id, size)) => {
                    let (pic, _) = ui.allocate_exact_size(vec2(28.0 * size.x / size.y.max(1.0), 28.0).min(vec2(50.0, 28.0)), Sense::hover());
                    ui.painter().image(tex_id, pic, Rect::from_min_max(egui::pos2(0.0, 0.0), egui::pos2(1.0, 1.0)), Color32::WHITE);
                }
                None => {
                    let (icon_rect, _) = ui.allocate_exact_size(vec2(16.0, 16.0), Sense::hover());
                    icons::paint(ui.painter(), icon_rect, icon, t.text_dim);
                }
            }

            let text_max_w = (ui.available_width() - 62.0).max(40.0);
            ui.vertical(|ui| {
                ui.set_max_width(text_max_w);
                ui.add(egui::Label::new(RichText::new(&item.name).size(12.0).color(t.text)).truncate());
                ui.add(egui::Label::new(RichText::new(&meta_line).size(10.5).color(t.text_dim)).truncate());
            });

            ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                let drop_btn = ui.add_enabled(!app.creator.read_only, egui::Button::new(RichText::new("+ Add").size(10.5).color(t.text)).fill(t.hover));
                app.auto.add(&format!("creator_library.drop.{idx}"), drop_btn.rect, &format!("Add {}", item.name));
                if drop_btn.clicked() {
                    action = Some(LibraryAction::DropClip { version_id: item.version_id.clone() });
                }
            });
        });
    });

    let card_resp = ui.interact(out.response.rect, ui.make_persistent_id(("creator-lib-item", &item.version_id, idx)), Sense::click());
    app.auto.add(&format!("creator_library.item.{idx}"), out.response.rect, &item.name);
    if card_resp.hovered() {
        ui.painter().rect_stroke(out.response.rect, 4.0, Stroke::new(1.0, t.accent), egui::StrokeKind::Inside);
    }
    if card_resp.clicked() && action.is_none() {
        if let Some(path) = local_path {
            action = Some(LibraryAction::OpenInSource { path, version_id: item.version_id.clone() });
        } else if !app.creator.read_only {
            action = Some(LibraryAction::DropClip { version_id: item.version_id.clone() });
        }
    }
    action
}

fn normalized_kind(item: &LibraryClipMeta) -> &'static str {
    let raw = item.media_kind.as_deref().or_else(|| item.extra.get("kind").and_then(Value::as_str)).unwrap_or("video");
    match raw.to_ascii_lowercase().as_str() {
        "audio" => "audio",
        "image" | "still" => "image",
        _ => "video",
    }
}

fn format_item_meta(item: &LibraryClipMeta, kind: &str) -> String {
    let mut parts: Vec<String> = vec![kind.to_string()];
    if let Some(dur_s) = item_duration_seconds(item) {
        let total = dur_s.round().max(0.0) as u64;
        parts.push(format!("{}:{:02}", total / 60, total % 60));
    }
    if let (Some(w), Some(h)) = (item.w, item.h)
        && w > 0
        && h > 0
    {
        parts.push(format!("{w}×{h}"));
    }
    parts.join(" · ")
}

fn item_duration_seconds(item: &LibraryClipMeta) -> Option<f64> {
    if let Some(secs) = item.extra.get("durationS").or_else(|| item.extra.get("duration")).and_then(Value::as_f64).filter(|s| s.is_finite() && *s > 0.0) {
        return Some(secs);
    }
    let dur = item.dur.filter(|&d| d > 0)? as f64;
    let fps = item.fps.filter(|f| f.is_finite() && *f > 0.0).unwrap_or(30.0);
    Some(dur / fps)
}

fn resolved_local_path(app: &FilmcraftApp, item: &LibraryClipMeta) -> Option<String> {
    if let Some(binding) = app.creator.media_map.get(&item.version_id) {
        if let Some(proxy) = &binding.proxy_path
            && Path::new(proxy).exists()
        {
            return Some(proxy.clone());
        }
        if Path::new(&binding.file_path).exists() {
            return Some(binding.file_path.clone());
        }
    }
    for candidate in [item.proxy_path.as_deref(), item.file_path.as_deref(), item.local_path.as_deref()].into_iter().flatten() {
        if !candidate.is_empty() && Path::new(candidate).exists() {
            return Some(candidate.to_string());
        }
    }
    None
}

fn apply_action(app: &mut FilmcraftApp, action: LibraryAction) {
    match action {
        LibraryAction::Search(query) => {
            app.creator.library_loading = true;
            app.creator.library_error = None;
            app.creator.push_event(CreatorUiEvent::LibrarySearch { query, cursor: None });
        }
        LibraryAction::LoadMore(cursor) => {
            app.creator.library_loading = true;
            app.creator.library_error = None;
            let query = app.creator.library_query.clone();
            app.creator.push_event(CreatorUiEvent::LibrarySearch { query, cursor: Some(cursor) });
        }
        LibraryAction::IngestLocal => {
            app.creator.push_event(CreatorUiEvent::IngestLocal { reason: "manual".to_string() });
            app.ui.status = "Starting local clip ingest…".to_string();
        }
        LibraryAction::OpenInSource { path, version_id } => {
            if !open_path_in_source(app, &path) {
                app.creator.push_event(CreatorUiEvent::LibraryDrop { version_id });
            }
        }
        LibraryAction::DropClip { version_id } => {
            app.creator.push_event(CreatorUiEvent::LibraryDrop { version_id });
            app.ui.status = "Adding clip from Media Library…".to_string();
        }
    }
}

fn open_path_in_source(app: &mut FilmcraftApp, path: &str) -> bool {
    let existing = filmcraft_engine::media_browser::item_for_path(&app.session, path);
    let item_id = if let Some(id) = existing {
        id.0
    } else {
        let Ok(res) = app.session.execute("mediaBrowser.import", json!({ "paths": [path] })) else {
            return false;
        };
        let Some(first) = res["items"].as_array().and_then(|arr| arr.first()).and_then(Value::as_u64) else {
            return false;
        };
        first
    };
    if let Err(err) = app.session.execute("source.open", json!({ "item": item_id })) {
        app.ui.status = err.to_string();
        return false;
    }
    app.show_panel(PanelKind::Source);
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use filmcraft_engine::Session;

    fn sample_clip(version_id: &str, name: &str) -> LibraryClipMeta {
        serde_json::from_value(json!({
            "versionId": version_id,
            "name": name,
            "mediaKind": "video",
            "dur": 90,
            "fps": 30.0,
            "w": 1920,
            "h": 1080,
        }))
        .expect("valid LibraryClipMeta")
    }

    fn run_frame(ctx: &egui::Context, app: &mut FilmcraftApp, rect: Rect, events: Vec<egui::Event>) {
        let raw = egui::RawInput { screen_rect: Some(rect), events, ..Default::default() };
        let mut out = ctx.run_ui(raw, |ui| {
            app.auto.begin_frame();
            show(app, ui, rect);
        });
        out.textures_delta.clear();
    }

    #[test]
    fn append_error_does_not_loop_load_more_and_retry_retriggers_cursor() {
        let ctx = egui::Context::default();
        let mut app = FilmcraftApp::new(Session::default());
        app.creator.enabled = true;
        app.creator.library_initialized = true;
        app.creator.library_grid = false;
        app.creator.library_items = vec![sample_clip("v1", "Clip 1")];
        app.creator.library_next = Some("c1".into());
        app.creator.library_error = Some("timeout".into());

        let rect = Rect::from_min_size(egui::pos2(0.0, 0.0), vec2(320.0, 320.0));
        run_frame(&ctx, &mut app, rect, Vec::new());
        run_frame(&ctx, &mut app, rect, Vec::new());

        assert!(app.creator.drain_events().is_empty(), "append error must not auto-loop LibrarySearch");
        assert!(!app.creator.library_loading);

        let retry = app.auto.find("creator_library.retry").expect("retry button registered").rect;
        let center = egui::pos2(retry[0] + retry[2] * 0.5, retry[1] + retry[3] * 0.5);
        run_frame(
            &ctx,
            &mut app,
            rect,
            vec![
                egui::Event::PointerMoved(center),
                egui::Event::PointerButton { pos: center, button: egui::PointerButton::Primary, pressed: true, modifiers: egui::Modifiers::NONE },
            ],
        );
        run_frame(
            &ctx,
            &mut app,
            rect,
            vec![
                egui::Event::PointerMoved(center),
                egui::Event::PointerButton { pos: center, button: egui::PointerButton::Primary, pressed: false, modifiers: egui::Modifiers::NONE },
            ],
        );

        let events = app.creator.drain_events();
        assert_eq!(events.len(), 1, "clicking Retry should emit one LibrarySearch");
        assert_eq!(events[0]["type"], "library_search");
        assert_eq!(events[0]["cursor"], "c1");
        assert!(app.creator.library_loading);
        assert!(app.creator.library_error.is_none());
    }

    #[test]
    fn long_filename_list_row_stays_single_line_and_keeps_add_visible() {
        let ctx = egui::Context::default();
        let mut app = FilmcraftApp::new(Session::default());
        app.creator.enabled = true;
        app.creator.library_initialized = true;
        app.creator.library_grid = false;
        let long_name = "A001_C014_20261201_VeryLongDescriptiveClipNameThatWouldOtherwiseWrapOntoMultipleLines.mov";
        app.creator.library_items = vec![sample_clip("v1", long_name)];

        let rect = Rect::from_min_size(egui::pos2(0.0, 0.0), vec2(260.0, 300.0));
        run_frame(&ctx, &mut app, rect, Vec::new());
        run_frame(&ctx, &mut app, rect, Vec::new());

        let item = app.auto.find("creator_library.item.0").expect("item row registered").rect;
        let drop = app.auto.find("creator_library.drop.0").expect("+ Add button registered").rect;
        assert!(item[3] <= ROW_H, "list row height {} exceeded virtualized ROW_H {}", item[3], ROW_H);
        assert!(drop[0] + drop[2] <= rect.right(), "+ Add button right edge {} exceeded panel right {}", drop[0] + drop[2], rect.right());
    }
}
