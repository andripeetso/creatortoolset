//! Creator Toolset top header bar (38 pt).
//!
//! Replaces FilmCraft's generic mode/Discord header whenever `app.creator.enabled` is true.
//! Renders the Creator Toolset badge, edit name, version switcher pills, Saved/Unsaved or active
//! Take Try status, and right-aligned Save / Ingest / Review / Captions / Design / Workspace /
//! Fullscreen controls.

use egui::{Color32, CornerRadius, Rect, Sense, Stroke, pos2, vec2};
use filmcraft_creator_toolset::VersionInfo;

use crate::FilmcraftApp;
use crate::creator::{self, CreatorUiEvent, FiledReview};
use crate::icons::{self, Icon};
use crate::theme::Tokens;

const CREATOR_WORKSPACES: [&str; 5] = ["Creator Toolset", "Editing", "Color", "Audio", "Vertical"];

/// Draw the Creator Toolset top bar inside `rect`.
pub fn show(app: &mut FilmcraftApp, ui: &mut egui::Ui, rect: Rect) {
    let t = app.tokens;
    let p = ui.painter().clone();
    p.rect_filled(rect, 0.0, t.header_bg);
    p.line_segment([rect.left_bottom(), rect.right_bottom()], Stroke::new(1.0, t.separator));

    // inside the Mac app's window its own bars hold the name, the versions, Save and Review: this one has the menus,
    // which have no other place there, and the editor's own tools
    if app.creator.embedded {
        let right_start = draw_right_cluster(app, ui, rect, &t);
        let mut menus = rect;
        menus.max.x = right_start;
        crate::header::menus(app, ui, menus, rect.min.x);
    } else {
        handle_window_drag(ui, rect);
        let left_end = draw_left_cluster(app, ui, rect, &t);
        let right_start = draw_right_cluster(app, ui, rect, &t);
        draw_center_status(app, ui, rect, &t, left_end, right_start);
    }
}

fn handle_window_drag(ui: &mut egui::Ui, rect: Rect) {
    let drag = ui.interact(rect, egui::Id::unique("creator-bar-drag"), Sense::click_and_drag());
    if drag.drag_started_by(egui::PointerButton::Primary) {
        ui.ctx().send_viewport_cmd(egui::ViewportCommand::StartDrag);
    }
    if drag.double_clicked() {
        let max = ui.ctx().input(|i| i.viewport().maximized.unwrap_or(false));
        ui.ctx().send_viewport_cmd(egui::ViewportCommand::Maximized(!max));
    }
}

fn draw_left_cluster(app: &mut FilmcraftApp, ui: &mut egui::Ui, rect: Rect, t: &Tokens) -> f32 {
    let p = ui.painter().clone();
    let cy = rect.center().y;
    let mut x = rect.min.x + if app.integrated_titlebar { 104.0 } else { 14.0 };

    // Brand badge
    let brand = p.layout_no_wrap("Creator Toolset".to_string(), Tokens::ui(11.5), Color32::WHITE);
    let badge_w = brand.size().x + 16.0;
    let badge_rect = Rect::from_min_size(pos2(x, cy - 11.0), vec2(badge_w, 22.0));
    p.rect_filled(badge_rect, CornerRadius::same(5), t.accent);
    p.galley(pos2(badge_rect.min.x + 8.0, cy - brand.size().y / 2.0), brand, Color32::WHITE);
    app.auto.add("creator_bar.brand", badge_rect, "Creator Toolset");
    x = badge_rect.max.x + 10.0;

    // Edit name
    let edit_name = edit_display_name(app);
    let mut job = egui::text::LayoutJob::simple_singleline(edit_name.clone(), Tokens::ui(13.0), t.tab_text_active);
    job.wrap.max_width = 180.0;
    job.wrap.max_rows = 1;
    let name_galley = p.layout_job(job);
    let name_w = name_galley.size().x.min(180.0);
    let name_rect = Rect::from_min_size(pos2(x, cy - 10.0), vec2(name_w, 20.0));
    p.with_clip_rect(name_rect).galley(pos2(x, cy - name_galley.size().y / 2.0), name_galley, t.tab_text_active);
    app.auto.add("creator_bar.edit_name", name_rect, &edit_name);
    x = name_rect.max.x + 10.0;

    // Version switcher pills (A, B, ...)
    x = draw_version_pills(app, ui, rect, t, x);
    x
}

fn edit_display_name(app: &FilmcraftApp) -> String {
    if let Some(sess) = &app.creator.session {
        if let Some(name) = &sess.edit_name
            && !name.is_empty()
        {
            return name.clone();
        }
        if !app.creator.title.is_empty() {
            return app.creator.title.clone();
        }
        if !sess.draft_name.is_empty() {
            return sess.draft_name.clone();
        }
    }
    app.session.project.name.clone()
}

fn draw_version_pills(app: &mut FilmcraftApp, ui: &mut egui::Ui, rect: Rect, t: &Tokens, mut x: f32) -> f32 {
    let active_draft = app.creator.session.as_ref().map(|s| s.draft_name.clone()).unwrap_or_default();
    let versions: Vec<VersionInfo> =
        app.creator.versions().iter().filter(|v| v.trashed_at.is_none() || v.name == active_draft || v.active == Some(true)).cloned().collect();
    if versions.is_empty() {
        return x;
    }

    let p = ui.painter().clone();
    let cy = rect.center().y;
    let mut switch_to: Option<String> = None;

    for ver in &versions {
        let is_active = ver.active == Some(true) || ver.name == active_draft;
        let pill_text = version_pill_label(ver);
        let tip = ver.title.as_deref().or(ver.label.as_deref()).unwrap_or(&ver.name);

        let galley = p.layout_no_wrap(pill_text, Tokens::ui(11.5), if is_active { Color32::WHITE } else { t.text_dim });
        let w = (galley.size().x + 14.0).max(24.0);
        let r = Rect::from_min_size(pos2(x, cy - 11.0), vec2(w, 22.0));
        let resp = ui.interact(r, egui::Id::unique(("creator-ver", &ver.name)), Sense::click()).on_hover_text(tip);
        app.auto.add(&format!("creator_bar.version.{}", ver.name), r, tip);

        let fill = if is_active {
            t.accent
        } else if resp.hovered() {
            t.hover
        } else {
            t.control_surface
        };
        let fg = if is_active || resp.hovered() { Color32::WHITE } else { t.text_dim };
        p.rect_filled(r, CornerRadius::same(4), fill);
        if !is_active {
            p.rect_stroke(r, CornerRadius::same(4), Stroke::new(1.0, t.field_border), egui::StrokeKind::Inside);
        }
        p.galley_with_override_text_color(pos2(r.center().x - galley.size().x / 2.0, cy - galley.size().y / 2.0), galley, fg);

        if resp.clicked() && !is_active {
            switch_to = Some(ver.name.clone());
        }
        x = r.max.x + 4.0;
    }

    if let Some(draft_name) = switch_to {
        if app.creator.is_trying() {
            app.creator.take_notice = Some("Keep (Enter) or Drop (Esc) the take preview before switching versions.".to_string());
            app.ui.status = "Keep or drop the take preview before switching versions".to_string();
        } else {
            app.creator.push_event(CreatorUiEvent::SwitchVersion { draft_name });
        }
    }
    x
}

fn version_pill_label(ver: &VersionInfo) -> String {
    let raw = ver.label.as_deref().filter(|s| !s.is_empty()).or_else(|| ver.title.as_deref().filter(|s| !s.is_empty())).unwrap_or(&ver.name);
    let mut chars = raw.chars();
    let short: String = chars.by_ref().take(14).collect();
    if chars.next().is_some() { format!("{short}…") } else { short }
}

struct PillSpec<'a> {
    id: &'a str,
    label: &'a str,
    fill: Color32,
    fg: Color32,
    bordered: bool,
}

fn draw_right_cluster(app: &mut FilmcraftApp, ui: &mut egui::Ui, rect: Rect, t: &Tokens) -> f32 {
    let cy = rect.center().y;
    let mut rx = rect.max.x - 12.0;
    if app.creator.embedded {
        draw_tools(app, ui, rect, t, &mut rx, cy);
        return rx;
    }

    // Fullscreen icon button
    let fs_rect = Rect::from_center_size(pos2(rx - 13.0, cy), vec2(26.0, 26.0));
    let fs_resp = ui.interact(fs_rect, egui::Id::unique("creator-bar-fs"), Sense::click()).on_hover_text("Full screen");
    app.auto.add("creator_bar.fullscreen", fs_rect, "Full screen");
    if fs_resp.hovered() {
        ui.painter().rect_filled(fs_rect, 4.0, t.hover);
    }
    icons::paint(ui.painter(), fs_rect.shrink(5.0), Icon::Fullscreen, if fs_resp.hovered() { t.text } else { t.text_dim });
    if fs_resp.clicked() {
        let fs = ui.ctx().input(|i| i.viewport().fullscreen.unwrap_or(false));
        ui.ctx().send_viewport_cmd(egui::ViewportCommand::Fullscreen(!fs));
    }
    rx = fs_rect.min.x - 6.0;
    draw_tools(app, ui, rect, t, &mut rx, cy);

    // Review / Workflow controls: Approve, Send back, In Review
    let dirty = app.session.is_dirty();
    let trying = app.creator.is_trying();
    let filed = app.creator.filed.clone();

    if filed.is_some() && !dirty && !trying && !app.creator.read_only {
        let approve_spec = PillSpec { id: "approve", label: "Approve", fill: Color32::from_rgb(0x16, 0xa3, 0x4a), fg: Color32::WHITE, bordered: false };
        if paint_pill_button(app, ui, t, &mut rx, cy, &approve_spec).clicked() {
            app.creator.push_event(CreatorUiEvent::Approve);
            app.ui.status = "Approving cut…".to_string();
        }
    }

    if !app.creator.read_only {
        let sb_fg = if trying { t.text_faint } else { t.text };
        let send_back_spec = PillSpec { id: "send_back", label: "Send back", fill: t.control_surface, fg: sb_fg, bordered: true };
        if paint_pill_button(app, ui, t, &mut rx, cy, &send_back_spec).clicked() {
            if trying {
                let msg = "Keep (Enter) or Drop (Esc) the take preview before sending back.".to_string();
                app.creator.take_notice = Some(msg.clone());
                app.ui.status = msg;
            } else {
                app.creator.push_event(CreatorUiEvent::SendBack { summary: String::new() });
            }
        }
    }

    if let Some(FiledReview { asset_id, version }) = filed {
        let review_spec = PillSpec { id: "open_review", label: "In Review", fill: t.pill_active_bg, fg: t.text, bordered: true };
        if paint_pill_button(app, ui, t, &mut rx, cy, &review_spec).clicked() {
            app.creator.push_event(CreatorUiEvent::OpenReview { asset_id: Some(asset_id), version: Some(version) });
        }
    }

    // Amber Ingest (N) button when local sources exist
    let local_count = creator::cached_local_source_count(&app.session, &mut app.creator);
    if local_count > 0 && !app.creator.read_only {
        let label = format!("Ingest ({local_count})");
        let ingest_spec = PillSpec { id: "ingest", label: &label, fill: Color32::from_rgb(0xd9, 0x77, 0x06), fg: Color32::BLACK, bordered: false };
        if paint_pill_button(app, ui, t, &mut rx, cy, &ingest_spec).clicked() {
            app.creator.push_event(CreatorUiEvent::IngestLocal { reason: "manual".to_string() });
            app.ui.status = "Starting local clip ingest…".to_string();
        }
    }

    // Save (⌘S) button
    let save_fill = if trying || app.creator.read_only {
        t.control_surface
    } else if dirty {
        t.accent
    } else {
        t.pill_active_bg
    };
    let save_fg = if trying || app.creator.read_only { t.text_faint } else { Color32::WHITE };
    let save_spec = PillSpec { id: "save", label: "Save ⌘S", fill: save_fill, fg: save_fg, bordered: false };
    if paint_pill_button(app, ui, t, &mut rx, cy, &save_spec).clicked() {
        trigger_save(app);
    }

    rx
}

/// The workspace selector, Design and Captions, from `rx` leftwards.
fn draw_tools(app: &mut FilmcraftApp, ui: &mut egui::Ui, rect: Rect, t: &Tokens, rx: &mut f32, cy: f32) {
    let mut tool = |app: &mut FilmcraftApp, id: &str, label: &str, icon: Icon, tip: &str| {
        if !app.creator.embedded {
            let spec = PillSpec { id, label, fill: t.control_surface, fg: t.text, bordered: true };
            return paint_pill_button(app, ui, t, rx, cy, &spec);
        }
        let compact = rect.width() < 780.0;
        let label = crate::i18n::t(label);
        let tip = crate::i18n::t(tip);
        let galley = (!compact).then(|| ui.painter().layout_no_wrap(label.to_owned(), Tokens::semibold(12.0), t.text));
        let width = galley.as_ref().map_or(30.0, |g| g.size().x + 40.0);
        let r = Rect::from_min_size(pos2(*rx - width, cy - 13.0), vec2(width, 26.0));
        *rx = r.left() - 6.0;
        let resp = ui.interact(r, egui::Id::unique(("creator-bar-btn", id)), Sense::click()).on_hover_text(tip);
        resp.widget_info(|| egui::WidgetInfo::labeled(egui::Role::Button, ui.is_enabled(), tip));
        app.auto.add(&format!("creator_bar.{id}"), r, label);
        let p = ui.painter();
        let fill = if resp.is_pointer_button_down_on() {
            t.row_selected
        } else if resp.hovered() {
            t.hover
        } else {
            t.control_surface
        };
        p.rect_filled(r, 6.0, fill);
        p.rect_stroke(r, 6.0, Stroke::new(1.0, t.field_border), egui::StrokeKind::Inside);
        let center = pos2(r.left() + if compact { 15.0 } else { 16.0 }, cy);
        icons::paint(p, Rect::from_center_size(center, vec2(16.0, 16.0)), icon, if resp.hovered() { t.hot_text } else { t.icon });
        if let Some(galley) = galley {
            p.galley(pos2(r.left() + 29.0, cy - galley.size().y / 2.0), galley, t.text);
        }
        resp
    };
    let ws_label = if app.creator.embedded { "Layout" } else { &format!("{} ▾", app.ui.workspace) };
    let workspace = tool(app, "workspace", ws_label, Icon::Workspaces, "Change layout");
    if tool(app, "design", "Design", Icon::Pen, "Design on this frame").clicked() {
        let fps = app.creator.base_edj.as_ref().map(|e| e.fps()).unwrap_or(30.0);
        let frame = creator::current_playhead_frame(&app.session, fps);
        app.creator.push_event(CreatorUiEvent::DesignOnFrame { frame });
    }

    if tool(app, "captions", "Captions", Icon::Captions, "Open Captions").clicked() {
        app.creator.push_event(CreatorUiEvent::OpenCaptions);
    }
    egui::Popup::menu(&workspace).gap(4.0).show(|ui| {
        ui.set_min_width(160.0);
        for ws in CREATOR_WORKSPACES {
            let selected = app.ui.workspace == ws;
            let resp = ui.selectable_label(selected, ws);
            app.auto.add(&format!("creator_bar.ws.{ws}"), resp.rect, ws);
            if resp.clicked() {
                app.set_workspace(ws);
                ui.close();
            }
        }
    });
}

fn paint_pill_button(app: &mut FilmcraftApp, ui: &mut egui::Ui, t: &Tokens, rx: &mut f32, cy: f32, spec: &PillSpec<'_>) -> egui::Response {
    let p = ui.painter().clone();
    let galley = p.layout_no_wrap(spec.label.to_string(), Tokens::ui(11.5), spec.fg);
    let w = galley.size().x + 16.0;
    let r = Rect::from_min_size(pos2(*rx - w, cy - 11.5), vec2(w, 23.0));
    *rx = r.min.x - 6.0;

    let resp = ui.interact(r, egui::Id::unique(("creator-bar-btn", spec.id)), Sense::click());
    app.auto.add(&format!("creator_bar.{}", spec.id), r, spec.label);

    let bg = if resp.hovered() { brighten(spec.fill, 18) } else { spec.fill };
    p.rect_filled(r, CornerRadius::same(4), bg);
    if spec.bordered {
        p.rect_stroke(r, CornerRadius::same(4), Stroke::new(1.0, t.field_border), egui::StrokeKind::Inside);
    }
    p.galley_with_override_text_color(pos2(r.center().x - galley.size().x / 2.0, cy - galley.size().y / 2.0), galley, spec.fg);
    resp
}

fn brighten(c: Color32, delta: u8) -> Color32 {
    Color32::from_rgba_unmultiplied(c.r().saturating_add(delta), c.g().saturating_add(delta), c.b().saturating_add(delta), c.a())
}

fn trigger_save(app: &mut FilmcraftApp) {
    if app.creator.read_only {
        app.ui.status = "This draft is read-only".to_string();
        return;
    }
    if app.creator.is_trying() {
        let msg = "Keep (Enter) or Drop (Esc) the take preview before saving.".to_string();
        app.creator.take_notice = Some(msg.clone());
        app.ui.status = msg;
        return;
    }
    app.creator.push_event(CreatorUiEvent::Save);
    app.ui.status = "Saving to Creator Toolset…".to_string();
}

fn draw_center_status(app: &mut FilmcraftApp, ui: &mut egui::Ui, rect: Rect, t: &Tokens, left_end: f32, right_start: f32) {
    let left = left_end + 8.0;
    let right = right_start - 8.0;
    if right <= left + 48.0 {
        return;
    }
    let cy = rect.center().y;
    let clip_rect = Rect::from_min_max(pos2(left, rect.min.y), pos2(right, rect.max.y));

    if let Some(take_num) = app.creator.try_state.as_ref().map(|ts| ts.take_num) {
        draw_try_status_pill(app, ui, clip_rect, cy, take_num);
        return;
    }

    let dirty = app.session.is_dirty();
    let (dot_col, text) = if dirty { (Color32::from_rgb(0xf5, 0x9e, 0x0b), "Unsaved") } else { (Color32::from_rgb(0x22, 0xc5, 0x5e), "Saved") };
    let p = ui.painter().clone();
    let galley = p.layout_no_wrap(text.to_string(), Tokens::ui(11.5), t.text_dim);
    let total_w = 12.0 + galley.size().x;
    let start_x = ((left + right) / 2.0 - total_w / 2.0).max(left);
    let status_rect = Rect::from_min_size(pos2(start_x, cy - 10.0), vec2(total_w, 20.0));
    p.with_clip_rect(clip_rect).circle_filled(pos2(start_x + 4.0, cy), 3.5, dot_col);
    p.with_clip_rect(clip_rect).galley(pos2(start_x + 12.0, cy - galley.size().y / 2.0), galley, t.text_dim);
    app.auto.add("creator_bar.dirty", status_rect, text);
}

fn draw_try_status_pill(app: &mut FilmcraftApp, ui: &mut egui::Ui, clip_rect: Rect, cy: f32, take_num: usize) {
    let p = ui.painter().clone();
    let msg = format!("Trying take {take_num} — Enter to Keep, Esc to Drop");
    let fg = Color32::from_rgb(0x7d, 0xd3, 0xfc);
    let fill = Color32::from_rgb(0x0c, 0x2d, 0x48);
    let border = Color32::from_rgb(0x38, 0xbd, 0xf8);

    let mut job = egui::text::LayoutJob::simple_singleline(msg.clone(), Tokens::ui(11.5), fg);
    job.wrap.max_width = (clip_rect.width() - 20.0).max(40.0);
    job.wrap.max_rows = 1;
    let galley = p.layout_job(job);
    let w = (galley.size().x + 18.0).min(clip_rect.width());
    let start_x = (clip_rect.center().x - w / 2.0).max(clip_rect.min.x);
    let pill = Rect::from_min_size(pos2(start_x, cy - 11.0), vec2(w, 22.0));

    p.with_clip_rect(clip_rect).rect_filled(pill, CornerRadius::same(5), fill);
    p.with_clip_rect(clip_rect).rect_stroke(pill, CornerRadius::same(5), Stroke::new(1.0, border), egui::StrokeKind::Inside);
    p.with_clip_rect(pill.shrink2(vec2(6.0, 0.0))).galley(pos2(pill.min.x + 9.0, cy - galley.size().y / 2.0), galley, fg);
    app.auto.add("creator_bar.try_banner", pill, &msg);
}
