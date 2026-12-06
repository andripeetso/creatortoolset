//! Native FilmCraft multi-layer graphic clip commands (`addGraphic` / `editGraphic`)
//! and compact `nle_state` layer summaries.
//!
//! Creates and surgically edits real `filmcraft_project::graphic` clips (`graphic_text` and
//! `graphic_shape` effect instances) on tracks `V2..V9`. Users can immediately click to edit
//! text, move shapes, tweak styles, or adjust keyframes in FilmCraft's Program monitor and
//! Effect Controls — and AI can inspect and patch individual layers by `uid`, `index`, or `name`.

use std::collections::{BTreeMap, BTreeSet};

use filmcraft_geom::Vec2;
use filmcraft_project::{
    EffectInstance, Interpolation, Keyframe, Param, ParamValue,
    graphic::{self, LayerContent, SHAPE_LAYER, TEXT_LAYER},
};
use filmcraft_time::{TICKS_PER_SECOND, Tick};
use serde_json::{Map, Value, json};

use crate::edj::{EdjItem, EdjSource, EdjTimeline, EdjTrack, round3};
use crate::nle_bridge::{NleRunCommand, PlaceMode, validate_track_id};

/// Compact (or detailed) JSON summary of a clip's native graphic layers for `nle_state`.
pub(crate) fn summarize_graphic_layers(layers: &[EffectInstance], tl_size: (u32, u32), include_details: bool) -> Vec<Value> {
    let mut out = Vec::with_capacity(layers.len());
    for (idx, layer) in layers.iter().enumerate() {
        let Some(spec) = graphic::eval_layer(layer, Tick::ZERO, tl_size) else {
            continue;
        };
        let mut lo = Map::new();
        if spec.uid != 0 {
            lo.insert("uid".to_string(), json!(spec.uid));
        }
        lo.insert("index".to_string(), json!(idx));
        let kind = match &spec.content {
            LayerContent::Text(_) => "text",
            LayerContent::Shape(_) => "shape",
        };
        lo.insert("kind".to_string(), Value::String(kind.to_string()));
        let display_name = graphic::layer_display_name(layer, idx);
        if !display_name.is_empty() {
            lo.insert("name".to_string(), Value::String(display_name));
        }
        if !spec.enabled {
            lo.insert("enabled".to_string(), Value::Bool(false));
        }
        lo.insert("position".to_string(), json!([round3(spec.transform.position.x), round3(spec.transform.position.y)]));

        match &spec.content {
            LayerContent::Text(t) => {
                lo.insert("text".to_string(), Value::String(t.text.clone()));
                if include_details {
                    lo.insert("font".to_string(), Value::String(t.font.clone()));
                    if !t.style.is_empty() && t.style != "Regular" {
                        lo.insert("font_style".to_string(), Value::String(t.style.clone()));
                    }
                    lo.insert("size".to_string(), json!(round3(f64::from(t.size))));
                    let align_str = graphic::ALIGN_OPTS.get(t.align as usize).copied().unwrap_or("Left").to_ascii_lowercase();
                    lo.insert("align".to_string(), Value::String(align_str));
                    if t.box_width > 0.0 {
                        lo.insert("box_width".to_string(), json!(round3(f64::from(t.box_width))));
                    }
                }
            }
            LayerContent::Shape(sh) => {
                let shape_str = graphic::SHAPE_OPTS.get(sh.shape as usize).copied().unwrap_or("Rectangle").to_ascii_lowercase();
                lo.insert("shape".to_string(), Value::String(shape_str));
                lo.insert("size".to_string(), json!([round3(f64::from(sh.size.0)), round3(f64::from(sh.size.1))]));
                if include_details && sh.corner_radius > 0.0 {
                    lo.insert("corner_radius".to_string(), json!(round3(f64::from(sh.corner_radius))));
                }
            }
        }

        if include_details {
            if let Some(fill) = spec.appearance.fill {
                lo.insert("fill".to_string(), Value::String(rgba_to_hex(fill)));
            } else {
                lo.insert("fill".to_string(), Value::Bool(false));
            }
            if let Some(grad) = &spec.appearance.gradient {
                lo.insert(
                    "gradient".to_string(),
                    json!({
                        "start": rgba_to_hex(grad.start),
                        "end": rgba_to_hex(grad.end),
                        "angle": round3(f64::from(grad.angle)),
                    }),
                );
            }
            if let Some(st) = spec.appearance.strokes.first() {
                lo.insert(
                    "stroke".to_string(),
                    json!({
                        "color": rgba_to_hex(st.style.color),
                        "width": round3(f64::from(st.style.width)),
                    }),
                );
            }
            if let Some((bg_col, pad, rad)) = spec.appearance.background {
                lo.insert(
                    "background".to_string(),
                    json!({
                        "color": rgba_to_hex(bg_col),
                        "size": round3(f64::from(pad)),
                        "radius": round3(f64::from(rad)),
                    }),
                );
            }
            if let Some(sh) = &spec.appearance.shadow {
                lo.insert(
                    "shadow".to_string(),
                    json!({
                        "color": rgba_to_hex(sh.color),
                        "blur": round3(f64::from(sh.blur)),
                    }),
                );
            }
            let sx = round3(spec.transform.scale.x * 100.0);
            let sy = round3(spec.transform.scale.y * 100.0);
            if (sx - 100.0).abs() > 1e-3 || (sy - 100.0).abs() > 1e-3 {
                lo.insert("scale".to_string(), if (sx - sy).abs() < 1e-3 { json!(sx) } else { json!([sx, sy]) });
            }
            if spec.transform.rotation.abs() > 1e-3 {
                lo.insert("rotation".to_string(), json!(round3(spec.transform.rotation)));
            }
            let op = round3(f64::from(spec.transform.opacity) * 100.0);
            if (op - 100.0).abs() > 1e-3 {
                lo.insert("opacity".to_string(), json!(op));
            }
            let animated: Vec<Value> = layer
                .params
                .iter()
                .filter(|(_, p)| p.is_animated())
                .map(|(k, _)| Value::String(k.clone()))
                .collect();
            if !animated.is_empty() {
                lo.insert("animated_params".to_string(), Value::Array(animated));
            }
        }
        out.push(Value::Object(lo));
    }
    out
}

/// Create a native FilmCraft multi-layer graphic clip (`addGraphic`) on `V2..V9`.
///
/// Returns `(updated_timeline, new_clip_handle)`.
pub(crate) fn exec_add_graphic(tl: &EdjTimeline, playhead: i64, cmd: &NleRunCommand) -> Result<(EdjTimeline, String), String> {
    let fps = tl.fps();
    let tl_size = (tl.timeline.width.unwrap_or(1920).max(1), tl.timeline.height.unwrap_or(1080).max(1));

    let rec = match opt_f64(&cmd.params, "at")? {
        Some(sec) => {
            if sec < 0.0 {
                return Err("at must be >= 0".to_string());
            }
            secs_to_frames(sec, fps, "at")?
        }
        None => playhead.max(0),
    };

    let len_s = opt_f64(&cmd.params, "len")?.unwrap_or(3.0);
    if len_s <= 0.0 {
        return Err("len must be > 0".to_string());
    }
    let len = secs_to_frames(len_s, fps, "len")?.max(1);
    let end = rec.saturating_add(len);

    let mode = match opt_str(&cmd.params, "mode")? {
        None | Some("auto_track") => PlaceMode::AutoTrack,
        Some("overwrite") => PlaceMode::Overwrite,
        Some("insert") => PlaceMode::Insert,
        Some(other) => return Err(format!("invalid mode `{other}`: expected auto_track, overwrite, or insert")),
    };

    let req_track = match opt_str(&cmd.params, "track")? {
        Some(t) => {
            let (is_video, num) = validate_track_id(t)?;
            if !is_video {
                return Err(format!("addGraphic requires a video track V2..V9 (got {t})"));
            }
            if num < 2 {
                return Err("addGraphic places overlays on V2..V9 (not V1)".to_string());
            }
            t.to_string()
        }
        None => "V2".to_string(),
    };

    let layers = parse_initial_layers(&cmd.params, tl_size)?;
    if layers.is_empty() {
        return Err("addGraphic needs `layers` (non-empty array) or `text`".to_string());
    }

    let mut out = tl.clone();
    let target_track = match mode {
        PlaceMode::AutoTrack => {
            let start_num = req_track.get(1..).and_then(|s| s.parse::<u32>().ok()).unwrap_or(2).clamp(2, 9);
            find_free_video_track(&out, start_num, rec, end)
                .ok_or_else(|| format!("no free V{start_num}..V9 track available at {}s", round3(rec as f64 / fps)))?
        }
        PlaceMode::Overwrite | PlaceMode::Insert => req_track,
    };

    if out.tracks.get(&target_track).is_some_and(EdjTrack::is_locked) {
        return Err(format!("{target_track} is locked"));
    }

    match mode {
        PlaceMode::Overwrite => {
            clear_range_on_track(&mut out, &target_track, rec, end);
        }
        PlaceMode::Insert => {
            // Only ripple the target track for graphic insert, keeping V1/A1 intact unless overwritten.
            if let Some(tr) = out.tracks.get_mut(&target_track) {
                for it in &mut tr.items {
                    if it.rec >= rec {
                        it.rec = it.rec.saturating_add(len);
                    }
                }
            }
        }
        PlaceMode::AutoTrack => {}
    }

    let handle = out.next_handle();
    let clip_name = opt_str(&cmd.params, "name")?
        .filter(|s| !s.trim().is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| default_graphic_name(&layers));

    let src_key = next_graphic_src_key(&out, &handle);
    let mut extra = BTreeMap::new();
    extra.insert("alpha".to_string(), Value::Bool(true));
    out.sources.insert(
        src_key.clone(),
        EdjSource {
            name: Some(clip_name.clone()),
            kind: Some("graphic".to_string()),
            fps: Some(fps),
            dur: Some(0),
            w: Some(tl_size.0),
            h: Some(tl_size.1),
            extra,
            ..Default::default()
        },
    );

    let mut graphic_layers = layers;
    graphic::ensure_layer_uids(&mut graphic_layers);

    let mut item = EdjItem::new(src_key, rec, len, 0.0);
    item.handle = Some(handle.clone());
    item.graphic_layers = graphic_layers;
    item.extra.insert("name".to_string(), Value::String(clip_name));

    {
        let tr = out.tracks.entry(target_track).or_default();
        tr.items.push(item);
        tr.items.sort_by_key(|i| i.rec);
    }
    out.fix_trans();

    Ok((out, handle))
}

/// Surgically edit layers on an existing native graphic clip (`editGraphic`).
pub(crate) fn exec_edit_graphic(tl: &EdjTimeline, selected_keys: &[String], cmd: &NleRunCommand) -> Result<EdjTimeline, String> {
    if selected_keys.is_empty() {
        return Err("nothing to do it on: pick a graphic clip with ref".to_string());
    }
    if selected_keys.len() != 1 {
        return Err("editGraphic targets a single graphic clip ref".to_string());
    }
    let key = &selected_keys[0];
    let (tid, existing) = tl
        .find_by_key(key)
        .map(|(t, i)| (t.to_string(), i.clone()))
        .ok_or_else(|| "target clip not found".to_string())?;
    if tl.tracks.get(&tid).is_some_and(EdjTrack::is_locked) {
        return Err(format!("{tid} is locked"));
    }
    let is_graphic_src = tl.sources.get(&existing.src).is_some_and(EdjSource::is_graphic);
    if existing.graphic_layers.is_empty() && !is_graphic_src {
        return Err(format!("clip on {tid} is not a native graphic clip"));
    }

    let tl_size = (tl.timeline.width.unwrap_or(1920).max(1), tl.timeline.height.unwrap_or(1080).max(1));
    let mut layers = existing.graphic_layers.clone();
    graphic::ensure_layer_uids(&mut layers);

    // Optional full replacement of layers.
    if let Some(replace_val) = cmd.params.get("replaceLayers").filter(|v| !v.is_null()) {
        let arr = replace_val.as_array().ok_or_else(|| "replaceLayers must be an array".to_string())?;
        let mut fresh = Vec::with_capacity(arr.len());
        for (idx, v) in arr.iter().enumerate() {
            fresh.push(build_layer_from_json(v, tl_size).map_err(|e| format!("replaceLayers[{idx}]: {e}"))?);
        }
        layers = fresh;
    }

    // Optional removals by uid or layer name.
    if let Some(rem_val) = cmd.params.get("removeLayers").filter(|v| !v.is_null()) {
        let arr = rem_val.as_array().ok_or_else(|| "removeLayers must be an array".to_string())?;
        for target in arr {
            if let Some(pos) = find_layer_by_selector(&layers, target) {
                layers.remove(pos);
            } else {
                return Err(format!("no graphic layer matching {target}"));
            }
        }
    }

    // Optional per-layer surgical patches / additions / removals.
    if let Some(patches_val) = cmd.params.get("layers").filter(|v| !v.is_null()) {
        let arr = patches_val.as_array().ok_or_else(|| "layers must be an array".to_string())?;
        for (idx, patch_val) in arr.iter().enumerate() {
            let obj = patch_val.as_object().ok_or_else(|| format!("layers[{idx}] must be an object"))?;
            let action = obj.get("action").and_then(Value::as_str).unwrap_or("update");
            if action == "add" {
                let new_layer = build_layer_from_json(patch_val, tl_size).map_err(|e| format!("layers[{idx}]: {e}"))?;
                if let Some(insert_at) = obj.get("insertAt").and_then(Value::as_u64) {
                    let pos = (insert_at as usize).min(layers.len());
                    layers.insert(pos, new_layer);
                } else {
                    layers.push(new_layer);
                }
                continue;
            }
            let matched = find_layer_for_patch(&layers, obj);
            if action == "remove" || obj.get("delete").and_then(Value::as_bool) == Some(true) {
                let pos = matched.ok_or_else(|| format!("layers[{idx}]: no matching layer to remove"))?;
                layers.remove(pos);
                continue;
            }
            match matched {
                Some(pos) => {
                    apply_layer_patch(&mut layers[pos], obj, tl_size).map_err(|e| format!("layers[{idx}]: {e}"))?;
                }
                None => {
                    // If caller supplied kind/text/shape without uid/index, allow appending smoothly.
                    if obj.contains_key("kind") || obj.contains_key("text") || obj.contains_key("shape") {
                        let new_layer = build_layer_from_json(patch_val, tl_size).map_err(|e| format!("layers[{idx}]: {e}"))?;
                        layers.push(new_layer);
                    } else {
                        return Err(format!("layers[{idx}]: specify `uid`, `index`, or existing `name` to edit a layer (or `action: \"add\"` to add one)"));
                    }
                }
            }
        }
    }

    // Convenience: top-level `text` updates the first text layer when editing a simple title.
    if let Some(new_text) = opt_str(&cmd.params, "text")? {
        if let Some(first_text) = layers.iter_mut().find(|l| l.effect == TEXT_LAYER) {
            set_param(first_text, "text", ParamValue::Text(new_text.to_string()));
        } else {
            return Err("no text layer to update; pass `layers` with `action: \"add\"`".to_string());
        }
    }

    if layers.is_empty() {
        return Err("graphic clip must keep at least one layer (use `delete` to remove the clip)".to_string());
    }
    graphic::ensure_layer_uids(&mut layers);

    let mut out = tl.clone();
    let new_name = opt_str(&cmd.params, "name")?.map(str::to_string);
    if let Some(tr) = out.tracks.get_mut(&tid)
        && let Some(it) = tr.items.iter_mut().find(|i| i.handle.as_deref() == Some(key.as_str()))
    {
        it.graphic_layers = layers;
        if let Some(ref name) = new_name {
            if name.trim().is_empty() {
                it.extra.remove("name");
            } else {
                it.extra.insert("name".to_string(), Value::String(name.clone()));
            }
        }
    }
    if let Some(name) = new_name.filter(|s| !s.trim().is_empty())
        && let Some(src) = out.sources.get_mut(&existing.src)
    {
        src.name = Some(name);
    }

    Ok(out)
}

// -------------------------------------------------------------------------------------------------
// Layer construction & patching
// -------------------------------------------------------------------------------------------------

fn parse_initial_layers(params: &BTreeMap<String, Value>, tl_size: (u32, u32)) -> Result<Vec<EffectInstance>, String> {
    if let Some(arr_val) = params.get("layers").filter(|v| !v.is_null()) {
        let arr = arr_val.as_array().ok_or_else(|| "layers must be an array of layer objects".to_string())?;
        let mut out = Vec::with_capacity(arr.len());
        for (idx, v) in arr.iter().enumerate() {
            out.push(build_layer_from_json(v, tl_size).map_err(|e| format!("layers[{idx}]: {e}"))?);
        }
        return Ok(out);
    }
    // Convenience shorthand: `addGraphic({ text: "Hook Title", at: 1.0, len: 2.5 })`.
    if let Some(text) = opt_str(params, "text")? {
        let mut obj = Map::new();
        obj.insert("kind".to_string(), Value::String("text".to_string()));
        obj.insert("text".to_string(), Value::String(text.to_string()));
        let layer = build_layer_from_json(&Value::Object(obj), tl_size)?;
        return Ok(vec![layer]);
    }
    Ok(Vec::new())
}

fn build_layer_from_json(v: &Value, tl_size: (u32, u32)) -> Result<EffectInstance, String> {
    let obj = v.as_object().ok_or_else(|| "layer must be an object".to_string())?;
    let inferred_kind = match obj.get("kind").and_then(Value::as_str) {
        Some(k) => k.to_ascii_lowercase(),
        None if obj.contains_key("shape") && !obj.contains_key("text") => "shape".to_string(),
        None => "text".to_string(),
    };

    let center = Vec2::new(f64::from(tl_size.0) / 2.0, f64::from(tl_size.1) / 2.0);
    let mut layer = match inferred_kind.as_str() {
        "text" => {
            let text = obj.get("text").and_then(Value::as_str).unwrap_or("");
            let size = obj.get("size").and_then(Value::as_f64).filter(|n| n.is_finite() && *n > 0.0).unwrap_or(96.0);
            let mut l = graphic::new_text_layer(text, center, size);
            // Default to centered alignment for AI-authored titles unless caller specifies align.
            set_param(&mut l, "align", ParamValue::Choice(1));
            l
        }
        "shape" => {
            let shape_id = parse_shape_choice(obj.get("shape"))?.unwrap_or(0);
            let size = parse_vec2_opt(obj.get("size"))?.unwrap_or_else(|| Vec2::new(480.0, 160.0));
            let points = parse_points_opt(obj.get("points"))?.unwrap_or_default();
            graphic::new_shape_layer(shape_id, center, size, points)
        }
        other => return Err(format!("unknown layer kind `{other}`: expected `text` or `shape`")),
    };

    apply_layer_patch(&mut layer, obj, tl_size)?;
    Ok(layer)
}

fn apply_layer_patch(layer: &mut EffectInstance, obj: &Map<String, Value>, tl_size: (u32, u32)) -> Result<(), String> {
    if let Some(enabled) = obj.get("enabled").and_then(Value::as_bool) {
        layer.enabled = enabled;
    }
    if let Some(name) = obj.get("name").and_then(Value::as_str) {
        set_param(layer, "name", ParamValue::Text(name.to_string()));
    }
    if layer.effect == TEXT_LAYER {
        apply_text_patch(layer, obj)?;
    } else if layer.effect == SHAPE_LAYER {
        apply_shape_patch(layer, obj)?;
    }
    apply_appearance_patch(layer, obj)?;
    apply_transform_patch(layer, obj, tl_size)?;
    if let Some(kf_val) = obj.get("keyframes").filter(|v| !v.is_null()) {
        let kf_map = kf_val.as_object().ok_or_else(|| "keyframes must be an object mapping param names to arrays".to_string())?;
        for (raw_prop, list_val) in kf_map {
            let prop_id = normalize_param_id(raw_prop);
            let arr = list_val.as_array().ok_or_else(|| format!("keyframes.{raw_prop} must be an array"))?;
            apply_param_keyframes(layer, prop_id, arr)?;
        }
    }
    Ok(())
}

fn apply_text_patch(layer: &mut EffectInstance, obj: &Map<String, Value>) -> Result<(), String> {
    if let Some(text) = obj.get("text").and_then(Value::as_str) {
        set_param(layer, "text", ParamValue::Text(text.to_string()));
    }
    if let Some(font) = obj.get("font").and_then(Value::as_str) {
        set_param(layer, "font", ParamValue::Text(font.to_string()));
    }
    if let Some(style) = obj.get("fontStyle").or_else(|| obj.get("font_style")).and_then(Value::as_str) {
        set_param(layer, "font_style", ParamValue::Text(style.to_string()));
    }
    if let Some(sz) = obj.get("size").and_then(Value::as_f64).filter(|n| n.is_finite() && *n > 0.0) {
        set_param(layer, "size", ParamValue::Float(sz.clamp(1.0, 2000.0)));
    }
    if let Some(align) = parse_align_choice(obj.get("align"))? {
        set_param(layer, "align", ParamValue::Choice(align));
    }
    for (keys, id, min, max) in [
        (&["tracking"][..], "tracking", -1000.0, 10_000.0),
        (&["leading"][..], "leading", -5000.0, 5000.0),
        (&["baselineShift", "baseline_shift"][..], "baseline_shift", -5000.0, 5000.0),
        (&["boxWidth", "box_width"][..], "box_width", 0.0, 100_000.0),
        (&["boxHeight", "box_height"][..], "box_height", 0.0, 100_000.0),
    ] {
        if let Some(v) = first_f64(obj, keys) {
            set_param(layer, id, ParamValue::Float(v.clamp(min, max)));
        }
    }
    for (keys, id) in [
        (&["fauxBold", "faux_bold", "bold"][..], "faux_bold"),
        (&["fauxItalic", "faux_italic", "italic"][..], "faux_italic"),
        (&["underline"][..], "underline"),
        (&["strikethrough"][..], "strikethrough"),
        (&["vertical"][..], "vertical"),
    ] {
        if let Some(b) = first_bool(obj, keys) {
            set_param(layer, id, ParamValue::Bool(b));
        }
    }
    if let Some(caps) = parse_caps_choice(obj.get("caps"))? {
        set_param(layer, "caps", ParamValue::Choice(caps));
    }
    Ok(())
}

fn apply_shape_patch(layer: &mut EffectInstance, obj: &Map<String, Value>) -> Result<(), String> {
    if let Some(shape_id) = parse_shape_choice(obj.get("shape"))? {
        set_param(layer, "shape", ParamValue::Choice(shape_id));
    }
    if let Some(sz) = parse_vec2_opt(obj.get("size"))? {
        set_param(layer, "size", ParamValue::Vec2(Vec2::new(sz.x.max(0.0), sz.y.max(0.0))));
    }
    if let Some(sides) = obj.get("sides").and_then(Value::as_f64).filter(|n| n.is_finite()) {
        set_param(layer, "sides", ParamValue::Float(sides.clamp(3.0, 64.0)));
    }
    if let Some(cr) = first_f64(obj, &["cornerRadius", "corner_radius"]) {
        set_param(layer, "corner_radius", ParamValue::Float(cr.clamp(0.0, 10_000.0)));
    }
    if let Some(pts) = parse_points_opt(obj.get("points"))? {
        set_param(layer, "points", ParamValue::Curve(pts));
    }
    Ok(())
}

fn apply_appearance_patch(layer: &mut EffectInstance, obj: &Map<String, Value>) -> Result<(), String> {
    if let Some(fill_val) = obj.get("fill") {
        match fill_val {
            Value::Bool(b) => set_param(layer, "fill", ParamValue::Bool(*b)),
            other => {
                set_param(layer, "fill", ParamValue::Bool(true));
                set_param(layer, "fill_kind", ParamValue::Choice(0));
                set_param(layer, "fill_color", ParamValue::Color(parse_color(other)?));
            }
        }
    }
    if let Some(col_val) = obj.get("fillColor").or_else(|| obj.get("fill_color")).or_else(|| obj.get("color")) {
        set_param(layer, "fill", ParamValue::Bool(true));
        set_param(layer, "fill_kind", ParamValue::Choice(0));
        set_param(layer, "fill_color", ParamValue::Color(parse_color(col_val)?));
    }
    apply_gradient_patch(layer, obj.get("gradient"))?;
    apply_stroke_patch(layer, obj.get("stroke"), "stroke", "stroke_color", "stroke_width", "stroke_type")?;
    apply_stroke_patch(layer, obj.get("stroke2"), "stroke2", "stroke2_color", "stroke2_width", "stroke2_type")?;
    apply_background_patch(layer, obj.get("background"))?;
    apply_shadow_patch(layer, obj.get("shadow"))?;
    Ok(())
}

fn apply_gradient_patch(layer: &mut EffectInstance, grad_val: Option<&Value>) -> Result<(), String> {
    let Some(gv) = grad_val else { return Ok(()) };
    if gv.as_bool() == Some(false) || gv.is_null() {
        set_param(layer, "fill_kind", ParamValue::Choice(0));
        return Ok(());
    }
    let g = gv.as_object().ok_or_else(|| "gradient must be false or an object { start, end, angle? }".to_string())?;
    set_param(layer, "fill", ParamValue::Bool(true));
    set_param(layer, "fill_kind", ParamValue::Choice(1));
    if let Some(st) = g.get("start") {
        set_param(layer, "gradient_start", ParamValue::Color(parse_color(st)?));
    }
    if let Some(en) = g.get("end") {
        set_param(layer, "gradient_end", ParamValue::Color(parse_color(en)?));
    }
    if let Some(ang) = g.get("angle").and_then(Value::as_f64).filter(|n| n.is_finite()) {
        set_param(layer, "gradient_angle", ParamValue::Float(ang));
    }
    Ok(())
}

fn apply_background_patch(layer: &mut EffectInstance, bg_val: Option<&Value>) -> Result<(), String> {
    let Some(val) = bg_val else { return Ok(()) };
    match val {
        Value::Bool(b) => set_param(layer, "background", ParamValue::Bool(*b)),
        Value::Null => set_param(layer, "background", ParamValue::Bool(false)),
        Value::Object(bg) => {
            set_param(layer, "background", ParamValue::Bool(true));
            if let Some(c) = bg.get("color") {
                set_param(layer, "background_color", ParamValue::Color(parse_color(c)?));
            }
            if let Some(op) = first_f64(bg, &["opacity"]) {
                set_param(layer, "background_opacity", ParamValue::Float(op.clamp(0.0, 100.0)));
            }
            if let Some(sz) = first_f64(bg, &["size", "padding"]) {
                set_param(layer, "background_size", ParamValue::Float(sz.clamp(0.0, 1000.0)));
            }
            if let Some(r) = first_f64(bg, &["radius", "cornerRadius"]) {
                set_param(layer, "background_radius", ParamValue::Float(r.clamp(0.0, 1000.0)));
            }
        }
        _ => return Err("background must be boolean or { color?, opacity?, size?, radius? }".to_string()),
    }
    Ok(())
}

fn apply_shadow_patch(layer: &mut EffectInstance, sh_val: Option<&Value>) -> Result<(), String> {
    let Some(val) = sh_val else { return Ok(()) };
    match val {
        Value::Bool(b) => set_param(layer, "shadow", ParamValue::Bool(*b)),
        Value::Null => set_param(layer, "shadow", ParamValue::Bool(false)),
        Value::Object(sh) => {
            set_param(layer, "shadow", ParamValue::Bool(true));
            if let Some(c) = sh.get("color") {
                set_param(layer, "shadow_color", ParamValue::Color(parse_color(c)?));
            }
            if let Some(op) = first_f64(sh, &["opacity"]) {
                set_param(layer, "shadow_opacity", ParamValue::Float(op.clamp(0.0, 100.0)));
            }
            if let Some(a) = first_f64(sh, &["angle"]) {
                set_param(layer, "shadow_angle", ParamValue::Float(a));
            }
            if let Some(d) = first_f64(sh, &["distance"]) {
                set_param(layer, "shadow_distance", ParamValue::Float(d.clamp(0.0, 1000.0)));
            }
            if let Some(sz) = first_f64(sh, &["size"]) {
                set_param(layer, "shadow_size", ParamValue::Float(sz.clamp(0.0, 1000.0)));
            }
            if let Some(bl) = first_f64(sh, &["blur"]) {
                set_param(layer, "shadow_blur", ParamValue::Float(bl.clamp(0.0, 1000.0)));
            }
        }
        _ => return Err("shadow must be boolean or { color?, opacity?, angle?, distance?, size?, blur? }".to_string()),
    }
    Ok(())
}

fn apply_transform_patch(layer: &mut EffectInstance, obj: &Map<String, Value>, tl_size: (u32, u32)) -> Result<(), String> {
    if let Some(pos_val) = obj.get("position").or_else(|| obj.get("pos")) {
        if pos_val.as_str() == Some("center") {
            set_param(layer, "position", ParamValue::Vec2(Vec2::new(f64::from(tl_size.0) / 2.0, f64::from(tl_size.1) / 2.0)));
        } else if let Some(p) = parse_vec2_opt(Some(pos_val))? {
            set_param(layer, "position", ParamValue::Vec2(p));
        }
    }
    if let Some(anc) = parse_vec2_opt(obj.get("anchor"))? {
        set_param(layer, "anchor", ParamValue::Vec2(anc));
    }
    if let Some(sc_val) = obj.get("scale") {
        if let Some(n) = sc_val.as_f64().filter(|x| x.is_finite()) {
            set_param(layer, "uniform_scale", ParamValue::Bool(true));
            set_param(layer, "scale", ParamValue::Float(n.clamp(0.0, 100_000.0)));
            set_param(layer, "scale_width", ParamValue::Float(n.clamp(0.0, 100_000.0)));
        } else if let Some(v) = parse_vec2_opt(Some(sc_val))? {
            set_param(layer, "uniform_scale", ParamValue::Bool(false));
            set_param(layer, "scale_width", ParamValue::Float(v.x.clamp(0.0, 100_000.0)));
            set_param(layer, "scale", ParamValue::Float(v.y.clamp(0.0, 100_000.0)));
        } else {
            return Err("scale must be a percentage number (e.g. 100) or [widthPct, heightPct]".to_string());
        }
    }
    if let Some(rot) = first_f64(obj, &["rotation", "rot"]) {
        set_param(layer, "rotation", ParamValue::Float(rot));
    }
    if let Some(op) = first_f64(obj, &["opacity"]) {
        set_param(layer, "opacity", ParamValue::Float(op.clamp(0.0, 100.0)));
    }
    Ok(())
}

fn first_f64(obj: &Map<String, Value>, keys: &[&str]) -> Option<f64> {
    keys.iter().find_map(|k| obj.get(*k).and_then(Value::as_f64).filter(|n| n.is_finite()))
}

fn first_bool(obj: &Map<String, Value>, keys: &[&str]) -> Option<bool> {
    keys.iter().find_map(|k| obj.get(*k).and_then(Value::as_bool))
}

fn apply_stroke_patch(
    layer: &mut EffectInstance,
    val: Option<&Value>,
    on_id: &str,
    col_id: &str,
    width_id: &str,
    type_id: &str,
) -> Result<(), String> {
    let Some(v) = val else { return Ok(()) };
    match v {
        Value::Bool(b) => set_param(layer, on_id, ParamValue::Bool(*b)),
        Value::Null => set_param(layer, on_id, ParamValue::Bool(false)),
        Value::Object(st) => {
            set_param(layer, on_id, ParamValue::Bool(true));
            if let Some(c) = st.get("color") {
                set_param(layer, col_id, ParamValue::Color(parse_color(c)?));
            }
            if let Some(w) = st.get("width").and_then(Value::as_f64).filter(|n| n.is_finite()) {
                set_param(layer, width_id, ParamValue::Float(w.clamp(0.0, 1000.0)));
            }
            if let Some(t) = parse_stroke_type_choice(st.get("type"))? {
                set_param(layer, type_id, ParamValue::Choice(t));
            }
        }
        _ => return Err(format!("{on_id} must be boolean or {{ color?, width?, type? }}")),
    }
    Ok(())
}

fn normalize_param_id(raw: &str) -> &str {
    match raw {
        "pos" => "position",
        "rot" => "rotation",
        "fillColor" | "color" => "fill_color",
        "scaleWidth" => "scale_width",
        "cornerRadius" => "corner_radius",
        "strokeWidth" => "stroke_width",
        "strokeColor" => "stroke_color",
        "backgroundOpacity" => "background_opacity",
        "shadowOpacity" => "shadow_opacity",
        "shadowBlur" => "shadow_blur",
        other => other,
    }
}

fn apply_param_keyframes(layer: &mut EffectInstance, prop_id: &str, entries: &[Value]) -> Result<(), String> {
    let default_val = layer
        .params
        .get(prop_id)
        .map(|p| p.value.clone())
        .or_else(|| filmcraft_project::find_effect(&layer.effect).and_then(|d| d.param(prop_id)).map(|d| d.default.clone()))
        .ok_or_else(|| format!("unknown graphic layer parameter `{prop_id}`"))?;

    let mut keyframes = Vec::with_capacity(entries.len());
    for (idx, entry) in entries.iter().enumerate() {
        let obj = entry.as_object().ok_or_else(|| format!("keyframes.{prop_id}[{idx}] must be {{ t, v, ease? }}"))?;
        let t_s = obj
            .get("t")
            .and_then(Value::as_f64)
            .filter(|n| n.is_finite() && *n >= 0.0)
            .ok_or_else(|| format!("keyframes.{prop_id}[{idx}].t must be a non-negative time in seconds"))?;
        let raw_v = obj.get("v").ok_or_else(|| format!("keyframes.{prop_id}[{idx}] needs `v`"))?;
        let pv = parse_param_value_like(&default_val, raw_v).map_err(|e| format!("keyframes.{prop_id}[{idx}].v: {e}"))?;
        let interp = parse_interpolation(obj.get("ease").or_else(|| obj.get("interp")))?;
        let tick = Tick((t_s * (TICKS_PER_SECOND as f64)).round() as i64);
        let mut kf = Keyframe::new(tick, pv);
        kf.interp = interp;
        keyframes.push(kf);
    }

    keyframes.sort_by_key(|k| k.time);
    // Deduplicate identical timestamps (keep last).
    let mut deduped: Vec<Keyframe> = Vec::with_capacity(keyframes.len());
    for kf in keyframes {
        if let Some(last) = deduped.last_mut()
            && last.time == kf.time
        {
            *last = kf;
        } else {
            deduped.push(kf);
        }
    }

    let param = layer.params.entry(prop_id.to_string()).or_insert_with(|| Param::new(default_val));
    if let Some(first) = deduped.first() {
        param.value = first.value.clone();
    }
    param.keyframes = deduped;
    Ok(())
}

fn parse_param_value_like(template: &ParamValue, v: &Value) -> Result<ParamValue, String> {
    match template {
        ParamValue::Float(_) => {
            let n = v.as_f64().filter(|x| x.is_finite()).ok_or_else(|| "expected a number".to_string())?;
            Ok(ParamValue::Float(n))
        }
        ParamValue::Vec2(_) => {
            let p = parse_vec2_opt(Some(v))?.ok_or_else(|| "expected [x, y]".to_string())?;
            Ok(ParamValue::Vec2(p))
        }
        ParamValue::Color(_) => Ok(ParamValue::Color(parse_color(v)?)),
        ParamValue::Bool(_) => {
            let b = v.as_bool().ok_or_else(|| "expected a boolean".to_string())?;
            Ok(ParamValue::Bool(b))
        }
        ParamValue::Choice(_) => {
            let n = v.as_u64().ok_or_else(|| "expected choice index".to_string())?;
            Ok(ParamValue::Choice(n as u32))
        }
        ParamValue::Text(_) => {
            let s = v.as_str().ok_or_else(|| "expected text".to_string())?;
            Ok(ParamValue::Text(s.to_string()))
        }
        ParamValue::Curve(_) => {
            let pts = parse_points_opt(Some(v))?.ok_or_else(|| "expected array of [x, y] points".to_string())?;
            Ok(ParamValue::Curve(pts))
        }
        ParamValue::Path(_) => Err("path keyframes are not supported via editGraphic".to_string()),
    }
}

fn parse_interpolation(v: Option<&Value>) -> Result<Interpolation, String> {
    let Some(val) = v else { return Ok(Interpolation::Linear) };
    if val.is_null() {
        return Ok(Interpolation::Linear);
    }
    let Some(s) = val.as_str() else {
        return Err("ease must be a string (linear, ease, ease_in, ease_out, bezier, hold)".to_string());
    };
    match s.to_ascii_lowercase().as_str() {
        "linear" => Ok(Interpolation::Linear),
        "hold" => Ok(Interpolation::Hold),
        "ease" | "auto_bezier" | "smooth" => Ok(Interpolation::AutoBezier),
        "bezier" => Ok(Interpolation::Bezier),
        "continuous_bezier" => Ok(Interpolation::ContinuousBezier),
        "ease_in" | "easein" => Ok(Interpolation::EaseIn),
        "ease_out" | "easeout" => Ok(Interpolation::EaseOut),
        other => Err(format!("unknown ease `{other}`: expected linear, ease, ease_in, ease_out, bezier, or hold")),
    }
}

// -------------------------------------------------------------------------------------------------
// Layer matching & primitive parsers
// -------------------------------------------------------------------------------------------------

fn find_layer_for_patch(layers: &[EffectInstance], obj: &Map<String, Value>) -> Option<usize> {
    if let Some(uid) = obj.get("uid").and_then(Value::as_u64).filter(|u| *u != 0) {
        return layers.iter().position(|l| l.layer.as_ref().map_or(0, |x| x.uid) == uid);
    }
    if let Some(idx) = obj.get("index").and_then(Value::as_u64) {
        let i = idx as usize;
        return (i < layers.len()).then_some(i);
    }
    if let Some(name) = obj.get("matchName").or_else(|| obj.get("name")).and_then(Value::as_str).filter(|s| !s.is_empty()) {
        return layers.iter().enumerate().position(|(idx, l)| graphic::layer_display_name(l, idx) == name);
    }
    None
}

fn find_layer_by_selector(layers: &[EffectInstance], target: &Value) -> Option<usize> {
    if let Some(uid) = target.as_u64().filter(|u| *u != 0) {
        return layers.iter().position(|l| l.layer.as_ref().map_or(0, |x| x.uid) == uid);
    }
    if let Some(name) = target.as_str() {
        if let Some(rest) = name.strip_prefix('#')
            && let Ok(idx) = rest.parse::<usize>()
        {
            return (idx < layers.len()).then_some(idx);
        }
        return layers.iter().enumerate().position(|(idx, l)| graphic::layer_display_name(l, idx) == name);
    }
    None
}

fn set_param(layer: &mut EffectInstance, id: &str, value: ParamValue) {
    if let Some(existing) = layer.params.get_mut(id) {
        existing.value = value;
        existing.keyframes.clear();
    } else {
        layer.params.insert(id.to_string(), Param::new(value));
    }
}

fn parse_vec2_opt(v: Option<&Value>) -> Result<Option<Vec2>, String> {
    let Some(val) = v else { return Ok(None) };
    if val.is_null() {
        return Ok(None);
    }
    if let Some(arr) = val.as_array()
        && arr.len() == 2
        && let (Some(x), Some(y)) = (arr[0].as_f64(), arr[1].as_f64())
        && x.is_finite()
        && y.is_finite()
    {
        return Ok(Some(Vec2::new(x, y)));
    }
    if let Some(obj) = val.as_object()
        && let (Some(x), Some(y)) = (obj.get("x").and_then(Value::as_f64), obj.get("y").and_then(Value::as_f64))
        && x.is_finite()
        && y.is_finite()
    {
        return Ok(Some(Vec2::new(x, y)));
    }
    Err("expected [x, y] or { x, y }".to_string())
}

fn parse_points_opt(v: Option<&Value>) -> Result<Option<Vec<[f32; 2]>>, String> {
    let Some(val) = v else { return Ok(None) };
    if val.is_null() {
        return Ok(None);
    }
    let arr = val.as_array().ok_or_else(|| "points must be an array of [x, y] pairs".to_string())?;
    let mut out = Vec::with_capacity(arr.len());
    for pt in arr {
        let p = parse_vec2_opt(Some(pt))?.ok_or_else(|| "each point must be [x, y]".to_string())?;
        out.push([p.x as f32, p.y as f32]);
    }
    Ok(Some(out))
}

fn parse_color(v: &Value) -> Result<[f32; 4], String> {
    if let Some(s) = v.as_str() {
        return parse_hex_color(s);
    }
    if let Some(arr) = v.as_array()
        && (arr.len() == 3 || arr.len() == 4)
    {
        let mut comps = [1.0f64; 4];
        for (i, item) in arr.iter().enumerate() {
            comps[i] = item.as_f64().filter(|n| n.is_finite()).ok_or_else(|| "color channels must be numbers".to_string())?;
        }
        let scale = if comps[0] > 1.0 || comps[1] > 1.0 || comps[2] > 1.0 { 255.0 } else { 1.0 };
        let r = (comps[0] / scale).clamp(0.0, 1.0) as f32;
        let g = (comps[1] / scale).clamp(0.0, 1.0) as f32;
        let b = (comps[2] / scale).clamp(0.0, 1.0) as f32;
        let a = if arr.len() == 4 {
            let a_scale = if comps[3] > 1.0 { 255.0 } else { 1.0 };
            (comps[3] / a_scale).clamp(0.0, 1.0) as f32
        } else {
            1.0
        };
        return Ok([r, g, b, a]);
    }
    Err("color must be hex (#RRGGBB / #RRGGBBAA) or [r, g, b, a?]".to_string())
}

fn parse_hex_color(raw: &str) -> Result<[f32; 4], String> {
    let hex = raw.trim().strip_prefix('#').unwrap_or(raw.trim());
    let parse_byte = |s: &str| u8::from_str_radix(s, 16).map(|b| f32::from(b) / 255.0).map_err(|_| format!("invalid hex color `{raw}`"));
    match hex.len() {
        3 => {
            let r = parse_byte(&format!("{0}{0}", &hex[0..1]))?;
            let g = parse_byte(&format!("{0}{0}", &hex[1..2]))?;
            let b = parse_byte(&format!("{0}{0}", &hex[2..3]))?;
            Ok([r, g, b, 1.0])
        }
        4 => {
            let r = parse_byte(&format!("{0}{0}", &hex[0..1]))?;
            let g = parse_byte(&format!("{0}{0}", &hex[1..2]))?;
            let b = parse_byte(&format!("{0}{0}", &hex[2..3]))?;
            let a = parse_byte(&format!("{0}{0}", &hex[3..4]))?;
            Ok([r, g, b, a])
        }
        6 => Ok([parse_byte(&hex[0..2])?, parse_byte(&hex[2..4])?, parse_byte(&hex[4..6])?, 1.0]),
        8 => Ok([parse_byte(&hex[0..2])?, parse_byte(&hex[2..4])?, parse_byte(&hex[4..6])?, parse_byte(&hex[6..8])?]),
        _ => Err(format!("invalid hex color `{raw}`: expected #RGB, #RRGGBB, or #RRGGBBAA")),
    }
}

fn rgba_to_hex(c: [f32; 4]) -> String {
    let to_u8 = |x: f32| (x.clamp(0.0, 1.0) * 255.0).round() as u8;
    let (r, g, b, a) = (to_u8(c[0]), to_u8(c[1]), to_u8(c[2]), to_u8(c[3]));
    if a == 255 {
        format!("#{r:02X}{g:02X}{b:02X}")
    } else {
        format!("#{r:02X}{g:02X}{b:02X}{a:02X}")
    }
}

fn parse_align_choice(v: Option<&Value>) -> Result<Option<u32>, String> {
    let Some(val) = v else { return Ok(None) };
    if val.is_null() {
        return Ok(None);
    }
    if let Some(n) = val.as_u64() {
        return Ok(Some((n as u32).min(3)));
    }
    let Some(s) = val.as_str() else { return Err("align must be left, center, right, or justify".to_string()) };
    match s.to_ascii_lowercase().as_str() {
        "left" => Ok(Some(0)),
        "center" | "centre" => Ok(Some(1)),
        "right" => Ok(Some(2)),
        "justify" => Ok(Some(3)),
        other => Err(format!("unknown align `{other}`: expected left, center, right, or justify")),
    }
}

fn parse_caps_choice(v: Option<&Value>) -> Result<Option<u32>, String> {
    let Some(val) = v else { return Ok(None) };
    if val.is_null() {
        return Ok(None);
    }
    if let Some(n) = val.as_u64() {
        return Ok(Some((n as u32).min(2)));
    }
    let Some(s) = val.as_str() else { return Err("caps must be normal, all_caps, or small_caps".to_string()) };
    match s.to_ascii_lowercase().as_str() {
        "normal" => Ok(Some(0)),
        "all_caps" | "allcaps" | "upper" | "uppercase" => Ok(Some(1)),
        "small_caps" | "smallcaps" => Ok(Some(2)),
        other => Err(format!("unknown caps `{other}`: expected normal, all_caps, or small_caps")),
    }
}

fn parse_shape_choice(v: Option<&Value>) -> Result<Option<u32>, String> {
    let Some(val) = v else { return Ok(None) };
    if val.is_null() {
        return Ok(None);
    }
    if let Some(n) = val.as_u64() {
        return Ok(Some((n as u32).min(3)));
    }
    let Some(s) = val.as_str() else { return Err("shape must be rectangle, ellipse, polygon, or path".to_string()) };
    match s.to_ascii_lowercase().as_str() {
        "rectangle" | "rect" | "pill" | "box" => Ok(Some(0)),
        "ellipse" | "circle" | "oval" => Ok(Some(1)),
        "polygon" | "poly" => Ok(Some(2)),
        "path" => Ok(Some(3)),
        other => Err(format!("unknown shape `{other}`: expected rectangle, ellipse, polygon, or path")),
    }
}

fn parse_stroke_type_choice(v: Option<&Value>) -> Result<Option<u32>, String> {
    let Some(val) = v else { return Ok(None) };
    if val.is_null() {
        return Ok(None);
    }
    if let Some(n) = val.as_u64() {
        return Ok(Some((n as u32).min(2)));
    }
    let Some(s) = val.as_str() else { return Err("stroke.type must be outer, center, or inner".to_string()) };
    match s.to_ascii_lowercase().as_str() {
        "outer" => Ok(Some(0)),
        "center" | "centre" => Ok(Some(1)),
        "inner" => Ok(Some(2)),
        other => Err(format!("unknown stroke.type `{other}`: expected outer, center, or inner")),
    }
}

fn default_graphic_name(layers: &[EffectInstance]) -> String {
    for (idx, l) in layers.iter().enumerate() {
        if l.effect == TEXT_LAYER {
            let name = graphic::layer_display_name(l, idx);
            if !name.is_empty() {
                return name;
            }
        }
    }
    layers.first().map(|l| graphic::layer_display_name(l, 0)).filter(|s| !s.is_empty()).unwrap_or_else(|| "Graphic".to_string())
}

fn next_graphic_src_key(tl: &EdjTimeline, handle: &str) -> String {
    let mut candidate = format!("graphic_{handle}");
    let mut n = 1usize;
    while tl.sources.contains_key(&candidate) {
        candidate = format!("graphic_{handle}_{n}");
        n += 1;
    }
    candidate
}

fn find_free_video_track(tl: &EdjTimeline, start_num: u32, rec: i64, end: i64) -> Option<String> {
    for n in start_num..=9 {
        let tid = format!("V{n}");
        let occupied = tl.tracks.get(&tid).is_some_and(|tr| tr.is_locked() || tr.items.iter().any(|i| i.rec < end && i.end() > rec));
        if !occupied {
            return Some(tid);
        }
    }
    None
}

fn clear_range_on_track(tl: &mut EdjTimeline, tid: &str, start: i64, end: i64) {
    let Some(tr) = tl.tracks.get_mut(tid) else { return };
    if tr.is_locked() {
        return;
    }
    let existing = std::mem::take(&mut tr.items);
    let mut kept = Vec::with_capacity(existing.len());
    let mut tails: Vec<EdjItem> = Vec::new();
    for mut it in existing {
        if it.end() <= start || it.rec >= end {
            kept.push(it);
            continue;
        }
        if it.rec < start {
            let mut head = it.clone();
            head.len = start - head.rec;
            kept.push(head);
        }
        if it.end() > end {
            let cut = end - it.rec;
            it.in_frame += cut as f64;
            it.rec = end;
            it.len -= cut;
            it.handle = None;
            tails.push(it);
        }
    }
    for mut tail in tails {
        tail.handle = Some(tl.next_handle());
        kept.push(tail);
    }
    kept.sort_by_key(|i| i.rec);
    if let Some(tr) = tl.tracks.get_mut(tid) {
        tr.items = kept;
    }
}

fn opt_f64(params: &BTreeMap<String, Value>, key: &str) -> Result<Option<f64>, String> {
    let Some(v) = params.get(key) else { return Ok(None) };
    if v.is_null() {
        return Ok(None);
    }
    v.as_f64().filter(|n| n.is_finite()).map(Some).ok_or_else(|| format!("{key} is a number"))
}

fn opt_str<'a>(params: &'a BTreeMap<String, Value>, key: &str) -> Result<Option<&'a str>, String> {
    let Some(v) = params.get(key) else { return Ok(None) };
    if v.is_null() {
        return Ok(None);
    }
    v.as_str().map(Some).ok_or_else(|| format!("{key} is text"))
}

fn secs_to_frames(secs: f64, fps: f64, name: &str) -> Result<i64, String> {
    let f = secs * fps;
    if !f.is_finite() || f.abs() > 1.0e12 {
        return Err(format!("{name} is out of range"));
    }
    Ok(f.round() as i64)
}

#[allow(dead_code)]
fn _unused_set_guard(_: BTreeSet<String>) {}
