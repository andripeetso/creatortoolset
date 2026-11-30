//! Native Shot / Take Picker panel for Creator Toolset.
//!
//! Selection-driven panel matching `TakePicker.tsx`: shows ranked takes for the selected spoken
//! script line, lets the editor audition any take non-destructively (`Try` -> `Keep · Enter` /
//! `Drop · Esc`) against the kept baseline without stacking swaps, ripple-trim the clip tail by
//! ±1 frame, jump to the next line, or point the AI chat at the current moment.

use std::sync::Arc;

use egui::{Color32, CornerRadius, Margin, Rect, RichText, Sense, Stroke, vec2};
use filmcraft_creator_toolset::{
    ClipHit, EdjItem, EdjSource, EdjTimeline, LineTakes, TakeLineMeta, TakeRow, TakeTryState, clip_for, frame_to_tick, line_of, line_span,
    next_line_clip, ripple_tail_trim, take_rows,
};
use serde_json::Value;

use crate::FilmcraftApp;
use crate::creator::{self, CreatorUiEvent};
use crate::theme::Tokens;

/// Active panel action returned from drawing take cards or the footer bar so UI rendering never
/// mutates `app.session` mid-layout.
enum PickerAction {
    TryTake { line_id: String, take_num: usize },
    KeepTry,
    DropTry,
    TrimTail { key: String, delta: i64 },
    JumpToLine { line_id: String },
    RetryTakes { line_id: String },
    PointChat { prompt: String },
    DismissNotice,
}

/// Resolved working state for one paint pass of the Shot Picker.
struct PickerContext {
    base_edj: Arc<EdjTimeline>,
    line_ids: Vec<String>,
    clip: Option<ClipHit>,
    line_id: Option<String>,
    tried: Option<(String, usize)>,
}

/// Card rendering context grouped into one struct to keep argument counts minimal.
struct TakeCardView<'a> {
    line_id: &'a str,
    row: &'a TakeRow,
    lt: &'a LineTakes,
    fps: f64,
    is_tried: bool,
}

/// Draw the Shot Picker panel inside `rect`.
pub fn show(app: &mut FilmcraftApp, ui: &mut egui::Ui, rect: Rect) {
    let t = app.tokens;
    let mut child = ui.new_child(egui::UiBuilder::new().max_rect(rect.shrink2(vec2(8.0, 6.0))));
    let ui = &mut child;

    let Some(ctx) = build_context(app) else {
        draw_no_session(app, ui, &t);
        return;
    };

    let mut action: Option<PickerAction> = None;

    if let Some(notice) = app.creator.take_notice.clone()
        && draw_notice_banner(app, ui, &t, &notice)
    {
        action = Some(PickerAction::DismissNotice);
    }

    let footer_h = if ctx.clip.is_some() { 34.0 } else { 0.0 };
    let body_h = (ui.available_height() - footer_h).max(40.0);

    egui::ScrollArea::vertical().id_salt("take-picker-scroll").auto_shrink([false, false]).max_height(body_h).show(ui, |ui| {
        if ctx.line_ids.is_empty() {
            draw_no_lines_state(app, ui, &t);
        } else if let Some(line_id) = ctx.line_id.clone() {
            if let Some(item) = ctx.clip.as_ref().map(|c| &c.item)
                && let Some(act) = draw_line_takes(app, ui, &t, &ctx, &line_id, item)
            {
                action = Some(act);
            }
        } else if ctx.clip.is_some() {
            draw_non_spoken_clip(app, ui, &t, &ctx, &mut action);
        } else {
            draw_pick_clip_prompt(app, ui, &t, &ctx, &mut action);
        }
    });

    if let Some(hit) = &ctx.clip
        && let Some(act) = draw_footer(app, ui, &t, &ctx, hit)
    {
        action = Some(act);
    }

    if let Some(act) = action {
        apply_action(app, &ctx, act);
    }
}

fn build_context(app: &mut FilmcraftApp) -> Option<PickerContext> {
    let line_ids = collect_line_ids(app);
    let tried = app.creator.try_state.as_ref().map(|ts| (ts.line_id.clone(), ts.take_num));

    let base_edj = if let Some(ts) = &app.creator.try_state {
        let mut edj = ts.base_edj.clone();
        edj.ensure_keys();
        Arc::new(edj)
    } else {
        creator::cached_edj_and_local_count(&app.session, &mut app.creator)?.0
    };

    let clip = if let Some((ref tried_line, _)) = tried {
        pinned_line_clip(&base_edj, tried_line, &line_ids)
    } else {
        let picked = creator::selected_edj_keys(&app.session, &base_edj);
        clip_for(&base_edj, &picked)
    };

    let line_id = clip.as_ref().filter(|c| c.track == "V1").and_then(|c| line_of(&base_edj, &c.item, &line_ids));

    Some(PickerContext { base_edj, line_ids, clip, line_id, tried })
}

fn pinned_line_clip(edj: &EdjTimeline, line_id: &str, line_ids: &[String]) -> Option<ClipHit> {
    let v1 = edj.tracks.get("V1")?;
    let item = v1.items.iter().find(|it| it.handle.is_some() && line_of(edj, it, line_ids).as_deref() == Some(line_id))?;
    let key = item.handle.clone()?;
    Some(ClipHit { key, track: "V1".to_string(), item: item.clone() })
}

fn line_meta_id(meta: &TakeLineMeta) -> Option<String> {
    if !meta.id.is_empty() {
        return Some(meta.id.clone());
    }
    meta.extra.get("lineId").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string)
}

fn line_meta_list(app: &FilmcraftApp) -> &[TakeLineMeta] {
    if !app.creator.takes_index.is_empty() {
        &app.creator.takes_index
    } else if let Some(sess) = &app.creator.session {
        &sess.lines
    } else {
        &[]
    }
}

fn collect_line_ids(app: &FilmcraftApp) -> Vec<String> {
    line_meta_list(app).iter().filter_map(line_meta_id).collect()
}

fn line_text_for(app: &FilmcraftApp, line_id: &str) -> String {
    line_meta_list(app)
        .iter()
        .find(|m| line_meta_id(m).as_deref() == Some(line_id))
        .map(|m| m.text.clone())
        .unwrap_or_default()
}

fn line_take_count(meta: &TakeLineMeta) -> usize {
    if !meta.takes.is_empty() {
        return meta.takes.len();
    }
    meta.extra.get("takeCount").and_then(Value::as_u64).unwrap_or(0) as usize
}

fn draw_no_session(app: &mut FilmcraftApp, ui: &mut egui::Ui, t: &Tokens) {
    let resp = ui.vertical(|ui| {
        ui.add_space(10.0);
        ui.label(RichText::new("Shot Picker").size(13.0).strong().color(t.text));
        ui.add_space(4.0);
        ui.label(RichText::new("Shot Picker activates when editing a scripted Creator Toolset draft.").size(12.0).color(t.text_dim));
    });
    app.auto.add("take_picker.empty", resp.response.rect, "Shot Picker empty");
}

fn draw_no_lines_state(app: &mut FilmcraftApp, ui: &mut egui::Ui, t: &Tokens) {
    let resp = ui.vertical(|ui| {
        ui.add_space(10.0);
        ui.label(RichText::new("No script lines in this draft").size(12.5).strong().color(t.text));
        ui.add_space(4.0);
        ui.label(
            RichText::new("Shot Picker activates when editing a scripted Creator Toolset draft with ranked takes.").size(11.5).color(t.text_dim),
        );
    });
    app.auto.add("take_picker.empty", resp.response.rect, "No script lines");
}

fn draw_notice_banner(app: &mut FilmcraftApp, ui: &mut egui::Ui, t: &Tokens, notice: &str) -> bool {
    let mut dismiss = false;
    let bg = Color32::from_rgb(0x3a, 0x26, 0x12);
    let border = Color32::from_rgb(0xb4, 0x69, 0x1e);
    let frame = egui::Frame::new()
        .fill(bg)
        .stroke(Stroke::new(1.0, border))
        .corner_radius(CornerRadius::same(4))
        .inner_margin(Margin::symmetric(8, 5));
    let out = frame.show(ui, |ui| {
        ui.horizontal(|ui| {
            ui.label(RichText::new(notice).size(11.5).color(Color32::from_rgb(0xfb, 0xbf, 0x24)));
            ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                let r = ui.add(egui::Button::new(RichText::new("×").size(12.0).color(t.text)).frame(false));
                if r.clicked() {
                    dismiss = true;
                }
            });
        });
    });
    app.auto.add("take_picker.notice", out.response.rect, notice);
    ui.add_space(6.0);
    dismiss
}

fn draw_pick_clip_prompt(
    app: &mut FilmcraftApp,
    ui: &mut egui::Ui,
    t: &Tokens,
    ctx: &PickerContext,
    action: &mut Option<PickerAction>,
) {
    let r = ui.label(RichText::new("Pick a spoken clip on the timeline to see its takes.").size(12.0).color(t.text_dim));
    app.auto.add("take_picker.empty", r.rect, "Pick a spoken clip");
    ui.add_space(8.0);
    draw_line_index_jump_list(app, ui, t, ctx, action);
}

fn draw_non_spoken_clip(
    app: &mut FilmcraftApp,
    ui: &mut egui::Ui,
    t: &Tokens,
    ctx: &PickerContext,
    action: &mut Option<PickerAction>,
) {
    let r = ui.label(
        RichText::new("This clip isn't a spoken line (B-roll or graphic), so it has no takes to pick from.").size(12.0).color(t.text_dim),
    );
    app.auto.add("take_picker.non_spoken", r.rect, "Non-spoken clip");
    ui.add_space(8.0);
    draw_line_index_jump_list(app, ui, t, ctx, action);
}

fn draw_line_index_jump_list(
    app: &mut FilmcraftApp,
    ui: &mut egui::Ui,
    t: &Tokens,
    ctx: &PickerContext,
    action: &mut Option<PickerAction>,
) {
    let items: Vec<(String, String, usize)> = line_meta_list(app)
        .iter()
        .filter_map(|m| {
            let id = line_meta_id(m)?;
            Some((id, m.text.clone(), line_take_count(m)))
        })
        .collect();
    if items.is_empty() {
        return;
    }
    ui.label(RichText::new("SCRIPT LINES").size(10.5).strong().color(t.text_faint));
    ui.add_space(4.0);
    for (id, text, count) in items {
        let on_timeline = line_span(&ctx.base_edj, &id, &ctx.line_ids).is_some();
        let frame = egui::Frame::new()
            .fill(t.control_surface)
            .stroke(Stroke::new(1.0, t.field_border))
            .corner_radius(CornerRadius::same(4))
            .inner_margin(Margin::symmetric(8, 5));
        let inner = frame.show(ui, |ui| {
            ui.set_width(ui.available_width());
            ui.horizontal(|ui| {
                ui.label(RichText::new(&id).size(11.5).strong().color(if on_timeline { t.text } else { t.text_faint }));
                if count > 0 {
                    ui.label(RichText::new(format!("{count} takes")).size(10.5).color(t.text_dim));
                }
            });
            if !text.is_empty() {
                ui.label(RichText::new(&text).size(11.0).color(t.text_dim));
            }
        });
        let resp = ui.interact(inner.response.rect, ui.make_persistent_id(("take-line-jump", &id)), Sense::click());
        app.auto.add(&format!("take_picker.line.{id}"), inner.response.rect, &id);
        if resp.hovered() && on_timeline {
            ui.painter().rect_stroke(inner.response.rect, 4.0, Stroke::new(1.0, t.accent), egui::StrokeKind::Inside);
        }
        if resp.clicked() && on_timeline {
            *action = Some(PickerAction::JumpToLine { line_id: id });
        }
        ui.add_space(4.0);
    }
}

fn draw_line_takes(
    app: &mut FilmcraftApp,
    ui: &mut egui::Ui,
    t: &Tokens,
    ctx: &PickerContext,
    line_id: &str,
    clip_item: &EdjItem,
) -> Option<PickerAction> {
    let cached = app.creator.takes_cache.get(line_id).cloned();
    let Some(lt) = cached else {
        if let Some(err_msg) = app.creator.takes_errors.get(line_id).cloned() {
            return draw_takes_error(app, ui, t, line_id, &err_msg);
        }
        request_takes_if_needed(app, line_id);
        draw_loading_takes(app, ui, t, line_id);
        return None;
    };

    let line_text = if !lt.text.is_empty() { lt.text.clone() } else { line_text_for(app, line_id) };
    ui.horizontal(|ui| {
        ui.label(RichText::new("TAKES FOR").size(10.5).strong().color(t.text_faint));
        ui.label(RichText::new(line_id).size(12.5).strong().color(t.text));
    });
    if !line_text.is_empty() {
        ui.add_space(2.0);
        ui.label(RichText::new(&line_text).size(11.5).color(t.text_dim));
    }
    ui.add_space(6.0);

    let plans = if !app.creator.plans.is_empty() {
        app.creator.plans.as_slice()
    } else if let Some(sess) = &app.creator.session {
        sess.plans.as_slice()
    } else {
        &[]
    };
    let open_version = app.creator.session.as_ref().map(|s| s.draft_name.as_str()).unwrap_or("");
    let rows = take_rows(plans, open_version, &ctx.base_edj, clip_item, &lt);

    if rows.len() < 2 {
        ui.label(RichText::new("This line has one take: there is nothing to swap it for.").size(11.5).color(t.text_faint));
        ui.add_space(4.0);
    }

    let mut action = None;
    let fps = ctx.base_edj.fps();
    for row in &rows {
        let is_tried = ctx.tried.as_ref().is_some_and(|(l, n)| l == line_id && *n == row.n);
        let card = TakeCardView { line_id, row, lt: &lt, fps, is_tried };
        if let Some(act) = draw_take_card(app, ui, t, &card) {
            action = Some(act);
        }
        ui.add_space(5.0);
    }
    action
}

fn request_takes_if_needed(app: &mut FilmcraftApp, line_id: &str) {
    if !app.creator.takes_loading.iter().any(|l| l == line_id) {
        app.creator.takes_loading.push(line_id.to_string());
        app.creator.push_event(CreatorUiEvent::FetchTakes { line_id: line_id.to_string() });
    }
}

fn draw_loading_takes(app: &mut FilmcraftApp, ui: &mut egui::Ui, t: &Tokens, line_id: &str) {
    draw_line_heading(app, ui, t, line_id);
    ui.add_space(8.0);
    let r = ui.label(RichText::new("Loading takes…").size(12.0).color(t.text_dim));
    app.auto.add("take_picker.loading", r.rect, "Loading takes");
}

fn draw_takes_error(app: &mut FilmcraftApp, ui: &mut egui::Ui, t: &Tokens, line_id: &str, err_msg: &str) -> Option<PickerAction> {
    draw_line_heading(app, ui, t, line_id);
    ui.add_space(8.0);
    let r = ui.label(RichText::new(format!("Could not load takes: {err_msg}")).size(11.5).color(Color32::from_rgb(0xfb, 0xbf, 0x24)));
    app.auto.add("take_picker.error", r.rect, err_msg);
    ui.add_space(6.0);
    let retry = ui.add(egui::Button::new(RichText::new("Retry").size(11.5).color(t.text)).fill(t.hover));
    app.auto.add("take_picker.retry", retry.rect, "Retry");
    retry.clicked().then(|| PickerAction::RetryTakes { line_id: line_id.to_string() })
}

fn draw_line_heading(app: &FilmcraftApp, ui: &mut egui::Ui, t: &Tokens, line_id: &str) {
    let text = line_text_for(app, line_id);
    ui.horizontal(|ui| {
        ui.label(RichText::new("TAKES FOR").size(10.5).strong().color(t.text_faint));
        ui.label(RichText::new(line_id).size(12.5).strong().color(t.text));
    });
    if !text.is_empty() {
        ui.add_space(2.0);
        ui.label(RichText::new(text).size(11.5).color(t.text_dim));
    }
}

fn draw_take_card(app: &mut FilmcraftApp, ui: &mut egui::Ui, t: &Tokens, card: &TakeCardView<'_>) -> Option<PickerAction> {
    let row = card.row;
    let is_tried = card.is_tried;
    let border = if is_tried {
        Color32::from_rgb(0x38, 0xbd, 0xf8)
    } else if row.here {
        t.text
    } else {
        t.field_border
    };
    let fill = if is_tried { Color32::from_rgb(0x16, 0x26, 0x33) } else { t.control_surface };

    let frame = egui::Frame::new()
        .fill(fill)
        .stroke(Stroke::new(1.0, border))
        .corner_radius(CornerRadius::same(5))
        .inner_margin(Margin::symmetric(8, 6));

    let duration_s = take_duration_seconds(row, card.lt, card.fps);
    let mut action = None;
    frame.show(ui, |ui| {
        ui.set_width(ui.available_width());
        draw_take_card_header(ui, t, row, duration_s);
        draw_take_card_versions(ui, t, row);
        ui.add_space(5.0);
        action = draw_take_card_buttons(app, ui, t, card);
    });
    action
}

fn draw_take_card_header(ui: &mut egui::Ui, t: &Tokens, row: &TakeRow, duration_s: f64) {
    ui.horizontal(|ui| {
        ui.label(RichText::new(format!("Take #{}", row.n)).size(12.5).strong().color(t.text));
        if row.take.score > 0.0 {
            let pct = (row.take.score * 100.0).clamp(0.0, 100.0);
            paint_badge(ui, &format!("{pct:.0}%"), t.pill_active_bg, t.text_dim);
        }
        if duration_s > 0.0 {
            paint_badge(ui, &format!("{duration_s:.1}s"), t.field_bg, t.text_dim);
        }
        if row.here {
            paint_badge(ui, "Active", Color32::from_rgb(0x1d, 0x4e, 0x3a), Color32::from_rgb(0x86, 0xef, 0xac));
        }
    });
}

fn draw_take_card_versions(ui: &mut egui::Ui, t: &Tokens, row: &TakeRow) {
    if row.used.is_empty() {
        return;
    }
    ui.add_space(3.0);
    ui.horizontal_wrapped(|ui| {
        ui.label(RichText::new("Also in:").size(10.5).color(t.text_faint));
        for ver in &row.used {
            paint_badge(ui, ver, t.pill_active_bg, t.text);
        }
    });
}

fn draw_take_card_buttons(app: &mut FilmcraftApp, ui: &mut egui::Ui, t: &Tokens, card: &TakeCardView<'_>) -> Option<PickerAction> {
    let row = card.row;
    let mut action = None;
    ui.horizontal(|ui| {
        if card.is_tried {
            let keep_btn = egui::Button::new(RichText::new("Keep · Enter").size(11.5).strong().color(Color32::BLACK))
                .fill(Color32::from_rgb(0x38, 0xbd, 0xf8));
            let kr = ui.add(keep_btn);
            app.auto.add("take_picker.keep", kr.rect, "Keep · Enter");
            if kr.clicked() {
                action = Some(PickerAction::KeepTry);
            }
            let drop_btn = egui::Button::new(RichText::new("Drop · Esc").size(11.5).color(t.text)).fill(t.hover);
            let dr = ui.add(drop_btn);
            app.auto.add("take_picker.drop", dr.rect, "Drop · Esc");
            if dr.clicked() {
                action = Some(PickerAction::DropTry);
            }
        } else if row.here {
            let in_btn = egui::Button::new(RichText::new("In timeline").size(11.5).color(Color32::from_rgb(0x11, 0x11, 0x11)))
                .fill(Color32::from_rgb(0xe5, 0xe7, 0xeb));
            let ir = ui.add(in_btn);
            app.auto.add(&format!("take_picker.try.{}", row.n), ir.rect, "In timeline");
            if ir.clicked() {
                action = Some(PickerAction::DropTry);
            }
        } else {
            let try_btn = egui::Button::new(RichText::new("Try").size(11.5).color(t.text)).fill(t.hover);
            let tr = ui.add_enabled(!app.creator.read_only, try_btn);
            app.auto.add(&format!("take_picker.try.{}", row.n), tr.rect, &format!("Try take {}", row.n));
            if tr.clicked() {
                action = Some(PickerAction::TryTake { line_id: card.line_id.to_string(), take_num: row.n });
            }
        }
    });
    action
}

fn paint_badge(ui: &mut egui::Ui, label: &str, fill: Color32, fg: Color32) {
    egui::Frame::new()
        .fill(fill)
        .corner_radius(CornerRadius::same(3))
        .inner_margin(Margin::symmetric(5, 1))
        .show(ui, |ui| {
            ui.label(RichText::new(label).size(10.0).color(fg));
        });
}

fn take_duration_seconds(row: &TakeRow, lt: &LineTakes, tl_fps: f64) -> f64 {
    if !row.take.cut.is_empty() {
        let sfps = lt.sources.get(&row.take.src).and_then(|s| s.fps).filter(|f| f.is_finite() && *f > 0.0).unwrap_or(tl_fps);
        let frames: f64 = row.take.cut.iter().map(|&[a, b]| (b - a).max(0.0)).sum();
        return frames / sfps.max(1.0);
    }
    (row.take.e - row.take.s).max(0.0)
}

fn draw_footer(
    app: &mut FilmcraftApp,
    ui: &mut egui::Ui,
    t: &Tokens,
    ctx: &PickerContext,
    hit: &ClipHit,
) -> Option<PickerAction> {
    let mut action = None;
    let trying = ctx.tried.is_some();
    let trim_col = if trying || app.creator.read_only { t.text_faint } else { t.text };
    ui.separator();
    ui.horizontal_wrapped(|ui| {
        let back = ui.add_enabled(!app.creator.read_only, egui::Button::new(RichText::new("◂ 1f").size(11.0).color(trim_col)).fill(t.control_surface));
        app.auto.add("take_picker.trim_back", back.rect, "Trim tail -1f");
        if back.clicked() {
            action = Some(PickerAction::TrimTail { key: hit.key.clone(), delta: -1 });
        }

        let fwd = ui.add_enabled(!app.creator.read_only, egui::Button::new(RichText::new("1f ▸").size(11.0).color(trim_col)).fill(t.control_surface));
        app.auto.add("take_picker.trim_fwd", fwd.rect, "Trim tail +1f");
        if fwd.clicked() {
            action = Some(PickerAction::TrimTail { key: hit.key.clone(), delta: 1 });
        }

        if let Some(ref cur_line) = ctx.line_id
            && let Some((next_line_id, _)) = next_line_clip(&ctx.base_edj, cur_line, &ctx.line_ids)
        {
            let next_btn = ui.add(
                egui::Button::new(RichText::new("Next line ▸").size(11.0).color(if trying { t.text_faint } else { t.text })).fill(t.control_surface),
            );
            app.auto.add("take_picker.next_line", next_btn.rect, "Next line");
            if next_btn.clicked() {
                action = Some(PickerAction::JumpToLine { line_id: next_line_id });
            }
        }

        ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
            let chat_btn = ui.add(egui::Button::new(RichText::new("Point chat here").size(11.0).color(t.text)).fill(t.control_surface));
            app.auto.add("take_picker.point_chat", chat_btn.rect, "Point chat here");
            if chat_btn.clicked() {
                let fps = ctx.base_edj.fps();
                let frame = creator::current_playhead_frame(&app.session, fps);
                let tc = format_clock((frame as f64 / fps.max(1.0)).max(0.0));
                let (edit_name, title) = session_display_names(app);
                let prompt = match &ctx.line_id {
                    Some(lid) => format!("{edit_name} · {title} · {tc} · line {lid}"),
                    None => format!("{edit_name} · {title} · {tc}"),
                };
                action = Some(PickerAction::PointChat { prompt });
            }
        });
    });
    action
}

fn format_clock(secs: f64) -> String {
    let total = secs.floor().max(0.0) as u64;
    let m = total / 60;
    let s = total % 60;
    format!("{m}:{s:02}")
}

fn session_display_names(app: &FilmcraftApp) -> (String, String) {
    let Some(sess) = &app.creator.session else {
        let fallback = app.session.project.name.clone();
        return (fallback.clone(), fallback);
    };
    let edit_name = sess.edit_name.clone().filter(|s| !s.is_empty()).unwrap_or_else(|| sess.draft_name.clone());
    let title = if !app.creator.title.is_empty() {
        app.creator.title.clone()
    } else {
        sess.versions
            .iter()
            .find(|v| v.active == Some(true) || v.name == sess.draft_name)
            .and_then(|v| v.title.clone().or_else(|| v.label.clone()))
            .unwrap_or_else(|| sess.draft_name.clone())
    };
    (edit_name, title)
}

fn apply_action(app: &mut FilmcraftApp, ctx: &PickerContext, action: PickerAction) {
    match action {
        PickerAction::DismissNotice => {
            app.creator.take_notice = None;
        }
        PickerAction::KeepTry => match creator::keep_try_preview(&mut app.session, &mut app.creator) {
            Ok(Some(label)) => {
                app.creator.take_notice = None;
                app.ui.status = label;
            }
            Ok(None) => {}
            Err(err) => {
                app.creator.take_notice = Some(err.clone());
                app.ui.status = err;
            }
        },
        PickerAction::DropTry => {
            if creator::drop_try_preview(&mut app.session, &mut app.creator) {
                app.creator.take_notice = None;
                app.ui.status = "Dropped take preview".to_string();
            }
        }
        PickerAction::TryTake { line_id, take_num } => {
            apply_try_take(app, ctx, &line_id, take_num);
        }
        PickerAction::TrimTail { key, delta } => {
            apply_trim_tail(app, ctx, &key, delta);
        }
        PickerAction::JumpToLine { line_id } => {
            apply_jump_to_line(app, ctx, &line_id);
        }
        PickerAction::RetryTakes { line_id } => {
            app.creator.takes_errors.remove(&line_id);
            request_takes_if_needed(app, &line_id);
        }
        PickerAction::PointChat { prompt } => {
            app.creator.push_event(CreatorUiEvent::PointChat { prompt });
            app.ui.status = "Sent clip reference to chat".to_string();
        }
    }
}

fn apply_try_take(app: &mut FilmcraftApp, ctx: &PickerContext, line_id: &str, take_num: usize) {
    let Some(lt) = app.creator.takes_cache.get(line_id).cloned() else {
        return;
    };
    let Some(take) = lt.takes.get(take_num.saturating_sub(1)) else {
        return;
    };
    let source = lt.sources.get(&take.src);
    if let Some(src) = source {
        register_take_source_media(app, &take.src, src);
    }

    let next_try = if let Some(existing) = &app.creator.try_state
        && existing.line_id == line_id
    {
        existing.try_another(&ctx.line_ids, take_num, take, source)
    } else {
        TakeTryState::try_take(&ctx.base_edj, line_id, &ctx.line_ids, take_num, take, source)
    };

    let try_state = match next_try {
        Ok(ts) => ts,
        Err(err) => {
            let msg = err.to_string();
            app.creator.take_notice = Some(msg.clone());
            app.ui.status = msg;
            return;
        }
    };

    let start_frame = line_span(&ctx.base_edj, line_id, &ctx.line_ids).map(|(s, _)| s);
    let new_keys = new_v1_keys(&ctx.base_edj, &try_state.preview_edj);
    let selected = if new_keys.is_empty() { None } else { Some(try_state.preview_edj.with_linked(&new_keys)) };

    match creator::install_try_preview(&mut app.session, &mut app.creator, try_state, start_frame, selected.as_deref()) {
        Ok(()) => {
            app.creator.take_notice = None;
            app.ui.status = format!("Trying take {take_num} — Enter to Keep, Esc to Drop");
        }
        Err(err) => {
            app.creator.take_notice = Some(err.clone());
            app.ui.status = err;
        }
    }
}

fn register_take_source_media(app: &mut FilmcraftApp, src_key: &str, src: &EdjSource) {
    let file_path = src
        .extra
        .get("file_path")
        .or_else(|| src.extra.get("filePath"))
        .and_then(Value::as_str)
        .or(src.local_path.as_deref());
    let proxy_path = src
        .extra
        .get("proxy_path")
        .or_else(|| src.extra.get("proxyPath"))
        .and_then(Value::as_str)
        .map(str::to_string);
    if let Some(path) = file_path {
        creator::bind_source_media(&mut app.creator, src_key.to_string(), path.to_string(), proxy_path, Some(src));
    }
}

fn new_v1_keys(base: &EdjTimeline, preview: &EdjTimeline) -> Vec<String> {
    let kept: std::collections::BTreeSet<String> = base
        .tracks
        .get("V1")
        .into_iter()
        .flat_map(|t| t.items.iter().filter_map(|i| i.handle.clone()))
        .collect();
    let mut added: Vec<(i64, String)> = preview
        .tracks
        .get("V1")
        .into_iter()
        .flat_map(|t| {
            t.items.iter().filter_map(|i| {
                let k = i.handle.as_ref()?;
                (!kept.contains(k)).then(|| (i.rec, k.clone()))
            })
        })
        .collect();
    added.sort_by_key(|(rec, _)| *rec);
    added.into_iter().take(1).map(|(_, k)| k).collect()
}

fn apply_trim_tail(app: &mut FilmcraftApp, ctx: &PickerContext, key: &str, delta: i64) {
    if app.creator.is_trying() {
        app.creator.take_notice = Some("Keep (Enter) or Drop (Esc) the take preview before trimming.".to_string());
        return;
    }
    match ripple_tail_trim(&ctx.base_edj, key, delta) {
        Ok(next_edj) => {
            let playhead = creator::current_playhead_frame(&app.session, next_edj.fps());
            let selected = next_edj.with_linked(&[key.to_string()]);
            let opts = creator::CommitOptions { playhead_frame: Some(playhead), selected_keys: Some(&selected), marks: None };
            match creator::commit_edj_undo_step(&mut app.session, &mut app.creator, &next_edj, "Trim clip tail 1 frame", opts) {
                Ok(()) => {
                    app.creator.take_notice = None;
                }
                Err(err) => {
                    app.creator.take_notice = Some(err.clone());
                    app.ui.status = err;
                }
            }
        }
        Err(err) => {
            let msg = err.to_string();
            app.creator.take_notice = Some(msg.clone());
            app.ui.status = msg;
        }
    }
}

fn apply_jump_to_line(app: &mut FilmcraftApp, ctx: &PickerContext, line_id: &str) {
    if app.creator.is_trying() {
        app.creator.take_notice = Some("Keep (Enter) or Drop (Esc) the take preview before changing lines.".to_string());
        return;
    }
    let Some((start, end)) = line_span(&ctx.base_edj, line_id, &ctx.line_ids) else {
        return;
    };
    let Some(v1) = ctx.base_edj.tracks.get("V1") else {
        return;
    };
    let mut items: Vec<&EdjItem> = v1.items.iter().filter(|i| i.rec >= start && i.rec < end).collect();
    items.sort_by_key(|i| i.rec);
    let Some(first) = items.first() else {
        return;
    };
    let Some(seq_id) = app.session.state.active_sequence else {
        return;
    };
    let fps = ctx.base_edj.fps();
    app.session.state.playheads.insert(seq_id, frame_to_tick(first.rec, fps));
    if let Some(key) = &first.handle {
        let linked = ctx.base_edj.with_linked(std::slice::from_ref(key));
        let ids = creator::clip_ids_for_keys(&app.session.project, seq_id, &ctx.base_edj, &linked);
        if !ids.is_empty() {
            app.session.state.selection = ids;
        }
    }
    app.creator.take_notice = None;
}
