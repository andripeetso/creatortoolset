use super::*;
use figcraft_doc::anim::motion::{Clip, ClipDirection, ClipKind, ClipMode};
use figcraft_engine::{BatchScope, BatchStep, EngineError, Session};
use figcraft_ui_egui::{ControlReply, ControlRequest};
use std::{ffi::OsString, path::Path};

pub(super) fn shape(kind: &str, rs: &[Rect]) -> BezPath {
    let mut path = BezPath::new();
    for r in rs {
        let (x, y, w, h) = (r.x0, r.y0, r.width(), r.height());
        let mid = r.center();
        match kind {
            "Circle" => {
                let rx = w * 0.56;
                let ry = h * 0.63;
                for i in 0..=48 {
                    let a = (i as f64 / 46. - 0.29) * std::f64::consts::TAU;
                    let p = (mid.x + rx * a.cos(), mid.y + ry * (a.sin() - 0.08 * a.cos()) + h * 0.035 * (a * 3.1).cos());
                    if i == 0 { path.move_to(p) } else { path.line_to(p) }
                }
            }
            "Arrow" => {
                let length = w.max(h) * 0.45;
                let tip = Point::new(x + w * 0.18, y + h * 0.18);
                path.move_to((tip.x - length, tip.y - length));
                path.quad_to((tip.x - length * 0.25, tip.y - length * 1.05), tip.into());
                path.move_to((tip.x - length * 0.34, tip.y - length * 0.22));
                path.line_to(tip);
                path.line_to((tip.x + length * 0.08, tip.y - length * 0.40));
            }
            "Emphasis" => {
                for i in -1..=1 {
                    let t = i as f64 * 0.48;
                    let center = Point::new(r.x1, y);
                    let v = figcraft_doc::geom::Vec2::new((t - 0.8).cos(), (t - 0.8).sin()) * h.min(w) * 0.4;
                    path.move_to(center + v * 0.4);
                    path.line_to(center + v);
                }
            }
            _ => {
                let baseline = match kind {
                    "Highlight" | "Strike" => mid.y,
                    _ => r.y1 + h * 0.02,
                };
                path.move_to((x, baseline));
                path.quad_to((mid.x, baseline - h * 0.055), (r.x1, baseline));
            }
        }
    }
    path
}

fn number(p: &Value, k: &str, default: u32) -> Result<u32, String> {
    if let Some(n) = p.get(k) { n.as_u64().and_then(|v| v.try_into().ok()).ok_or_else(|| format!("Invalid {k}")) } else { Ok(default) }
}
fn node(p: &Value, k: &str) -> Result<NodeId, String> {
    p[k].as_u64().map(NodeId).ok_or_else(|| format!("Missing {k}"))
}
pub(super) fn segment(start: u32, duration: u32, a: f64, b: f64, ease: Ease) -> Curve {
    vec![Key { ms: start.into(), value: a, ease }, Key { ms: f64::from(start) + f64::from(duration), value: b, ease: Ease::Linear }]
}
fn retime(n: &Node, m: &mut Motion, p: &Value) -> Result<Value, String> {
    let mut tracks = n.motion.clone();
    let (shift, rate) = (p["shift"].as_f64().unwrap_or(0.), p["rate"].as_f64().unwrap_or(1.));
    if rate <= 0. {
        return Err("Time scale must be positive".into());
    }
    let change = |t: f64| (t * rate + shift).max(0.);
    for keys in [&mut m.from, &mut m.to, &mut m.x, &mut m.y, &mut m.source] {
        for k in keys {
            k.ms = change(k.ms)
        }
    }
    for track in &mut tracks.tracks {
        for k in &mut track.keys {
            k.time_ms = change(k.time_ms.into()).round() as u32
        }
        if track.keys.windows(2).any(|w| w[0].time_ms >= w[1].time_ms) {
            return Err("These keys would overlap".into());
        }
    }
    for c in &mut tracks.clips {
        c.delay_ms = change(c.delay_ms.into()).round() as u32;
        c.duration_ms = ((c.duration_ms as f64 * rate).round() as u32).max(1)
    }
    Ok(json!({"command":"motion.replace","params":{"node":n.id,"motion":tracks}}))
}
fn bind(doc: &Document, frame: NodeId, target: NodeId, p: &Value) -> Result<(Anchor, Vec<Rect>), String> {
    let n = doc.node(target).ok_or("Missing target")?;
    if crate::video::slide(doc, target) != Some(frame) {
        return Err("Select a target on this slide".into());
    }
    let quote = if let Some(range) = p["range"].as_array() {
        let text = n.kind.text().ok_or("Choose a text layer")?;
        let offset = |i: usize| range.get(i).and_then(Value::as_u64).map(|v| v as usize).ok_or("Use a character range");
        Some(Quote::new(&text.characters, offset(0)?, offset(1)?)?)
    } else {
        None
    };
    let rs = boxes(n, quote.as_ref()).ok_or("This text range is ambiguous")?;
    let basis = (relative(doc, frame, target) * unit(bounds(&rs))).as_coeffs();
    Ok((Anchor { target, frame, name: n.name.clone(), quote, basis, mark: String::new(), lines: lines(&rs) }, rs))
}

fn preset(n: &Node, p: &Value, name: &str, start: u32, duration: u32, ease: Ease) -> Result<Value, String> {
    let kind = match name {
        "Fade" => ClipKind::Opacity,
        "Zoom" | "Pop" => ClipKind::Scale,
        "Slide" | "Drift" => ClipKind::Position,
        "Rotate" => ClipKind::Rotation,
        "Grow" => ClipKind::Size,
        _ => return Err(format!("Unknown movement {name}")),
    };
    let mut tracks = n.motion.clone();
    let mut c = Clip::new(kind, if p["out"] == true { ClipMode::Out } else { ClipMode::In });
    c.id = tracks.clips.iter().map(|x| x.id).max().unwrap_or(0).checked_add(1).ok_or("Clip ID overflow")?;
    c.delay_ms = start;
    c.duration_ms = duration;
    c.easing = if name == "Pop" && p.get("ease").is_none() { Ease::EaseOutBack } else { ease };
    if name == "Slide" {
        c.direction = ClipDirection::Right
    }
    if name == "Zoom" {
        c.amount = 1.15
    }
    if name == "Drift" {
        c.amount = 24.
    }
    if let Some(amount) = p["amount"].as_f64() {
        c.amount = amount as f32
    }
    if let Some(direction) = p.get("direction") {
        c.direction = serde_json::from_value(direction.clone()).map_err(|e| e.to_string())?
    }
    tracks.clips.push(c);
    Ok(json!({"command":"motion.replace","params":{"node":n.id,"motion":tracks}}))
}

/// Convert helpers to regular document commands. Free-form engine commands can be
/// interleaved, or used alone, including symbolic references in a native batch.
fn expand(doc: &Document, p: &Value, prepared: Option<&mut Value>, commands: &mut Vec<Value>) -> Result<(), String> {
    let op = p["op"].as_str().ok_or("Missing motion operation")?;
    let id = node(p, "node")?;
    let n = doc.node(id).ok_or_else(|| format!("Missing layer {}", id.0))?;
    if n.locked || doc.ancestors(id).iter().any(|&a| doc.node(a).is_some_and(|x| x.locked)) {
        return Err(format!("Locked layer {}", id.0));
    }
    let frame = crate::video::slide(doc, id).ok_or("Select a layer inside a slide")?;
    let start = number(p, "start", 0)?;
    let duration = number(p, "duration", 500)?;
    if duration == 0 {
        return Err("Duration must be positive".into());
    }
    let ease = p.get("ease").map(|v| serde_json::from_value(v.clone())).transpose().map_err(|e| e.to_string())?.unwrap_or(Ease::EaseInOut);
    if op == "link" {
        return super::link::attach(doc, id, p, commands);
    }
    if matches!(op, "reveal" | "erase") && !matches!(n.kind, NodeKind::Vector { .. }) {
        return Err("Select a path to animate its stroke".into());
    }
    if op == "mark" || op == "draw" {
        let kind = p["kind"].as_str().unwrap_or("Underline");
        let (path, anchor, h) = if op == "draw" {
            let path = BezPath::from_svg(p["path"].as_str().ok_or("Use an SVG path")?).map_err(|e| e.to_string())?;
            (path, None, 0.)
        } else {
            let (mut a, rs) = bind(doc, frame, id, p)?;
            a.mark = kind.into();
            let path = relative(doc, frame, id) * shape(kind, &rs);
            (path, Some(a), rs[0].height())
        };
        let width = p["width"].as_f64().unwrap_or_else(|| if kind == "Highlight" { h * 0.78 } else { (doc.node(frame).unwrap().width / 150.).max(1.) });
        let color = p["colour"].as_str().unwrap_or(if kind == "Highlight" { "#FFD445" } else { "#ED502E" });
        let curve = if let Some(keys) = p.get("keys") {
            serde_json::from_value(keys.clone()).map_err(|e| e.to_string())?
        } else {
            segment(start, duration, 0., 1., ease)
        };
        let m = Motion { anchor, to: curve, ..Default::default() };
        m.validate()?;
        let mut params = json!({"type":"vector","x":0,"y":0,"name":p["name"].as_str().unwrap_or(kind),"parent":frame,"path":path.to_svg(),
            "props":{"fill":"none","stroke":color,"strokeWeight":width,"strokeCap":"round","strokeJoin":"round",
                "opacity":p["opacity"].as_f64().unwrap_or(if kind=="Highlight"{0.48}else{1.}),"pluginData":{(KEY):json!(m).to_string()}}});
        if kind == "Highlight"
            && let Some(index) = doc.node(frame).and_then(|f| f.children.iter().position(|&i| i == id))
        {
            params["index"] = json!(index)
        }
        commands.push(json!({"command":"node.create","params":params}));
        return Ok(());
    }
    if op == "move" {
        commands.push(preset(n, p, p["kind"].as_str().unwrap_or("Fade"), start, duration, ease)?);
        return Ok(());
    }
    let mut m = Motion::read(n).unwrap_or_default();
    match op {
        "set" => {
            let mut value = json!(m);
            for (k, v) in p["values"].as_object().ok_or("Missing values")? {
                if v.is_null() {
                    value.as_object_mut().unwrap().remove(k);
                } else {
                    value[k] = v.clone()
                }
            }
            m = serde_json::from_value(value).map_err(|e| e.to_string())?;
        }
        "reveal" => {
            m.to = segment(start, duration, 0., 1., ease);
            m.from.clear()
        }
        "erase" => m.from = segment(start, duration, 0., 1., ease),
        "bind" => m.anchor = Some(bind(doc, frame, node(p, "target")?, p)?.0),
        "detach" => m.anchor = None,
        "retime" => commands.push(retime(n, &mut m, p)?),
        "sync" => {
            let (earliest, _) = span(n).ok_or("Choose a layer with motion")?;
            let cue = p["ms"].as_f64().ok_or("Give a word, marker or beat time in milliseconds")?;
            commands.push(retime(n, &mut m, &json!({"shift":cue-earliest}))?);
            m.other.insert("cue".into(), json!({"ms":cue,"label":p["label"]}));
        }
        "clear" => {
            let link = m.link.take();
            m = Motion { link, ..Default::default() };
            commands.push(json!({"command":"motion.replace","params":{"node":id,"motion":{}}}));
        }
        "copy" => {
            let source = doc.node(node(p, "source")?).ok_or("Missing source layer")?;
            let s = Motion::read(source).unwrap_or_default();
            m.x = s.x;
            m.y = s.y;
            m.to = s.to;
            m.from = s.from;
            commands.push(json!({"command":"motion.replace","params":{"node":id,"motion":source.motion}}));
        }
        "track" => {
            (m.x, m.y) = super::tracking::track(doc, frame, p)?;
            if let Some(edit) = prepared {
                edit["op"] = json!("set");
                edit["values"] = json!({"x":m.x,"y":m.y});
            }
        }
        _ => return Err(format!("Unknown motion operation {op}")),
    }
    m.validate()?;
    commands.push(m.set(id));
    Ok(())
}
pub(super) fn apply(s: &mut Session, ops: &[Value], label: &str) -> Result<Value, String> {
    apply_ordered(s, ops, label, None)
}

fn apply_ordered(s: &mut Session, ops: &[Value], label: &str, mut prepared: Option<&mut [Value]>) -> Result<Value, String> {
    // One public step per edit. Native references keep their original numbering
    // even when a helper needs several internal commands.
    let steps: Vec<_> = ops
        .iter()
        .map(|p| BatchStep {
            command: p["command"].as_str().unwrap_or_default().to_owned(),
            params: p.get("params").cloned().unwrap_or_else(|| json!({})),
            name: p["as"].as_str().map(str::to_owned),
        })
        .collect();
    let mut scope = BatchScope::new(&steps).map_err(|e| e.to_string())?;
    s.grouped(label, |s| {
        for (i, (p, step)) in ops.iter().zip(steps).enumerate() {
            if p["op"].as_str().is_none() {
                s.batch_step(&mut scope, &step.command, &step.params)?;
                continue;
            }
            let mut commands = Vec::new();
            let prepared = prepared.as_deref_mut().map(|edits| &mut edits[i]);
            expand(s.doc()?, p, prepared, &mut commands).map_err(EngineError::Other)?;
            if let [cmd] = commands.as_slice() {
                s.batch_step(&mut scope, cmd["command"].as_str().unwrap(), &cmd["params"])?;
            } else {
                s.batch_step(&mut scope, "command.batch", &json!({"commands":commands}))?;
            }
        }
        Ok(json!(scope.into_results()))
    })
    .map_err(|e| e.to_string())
}

fn state(s: &Session, p: &Value) -> Result<Value, String> {
    let ds = s.ds().map_err(|e| e.to_string())?;
    let doc = &ds.doc;
    let root = p["frame"].as_u64().map(NodeId).unwrap_or(ds.page);
    let mut layers = vec![];
    for id in doc.subtree(root) {
        let Some(n) = doc.node(id) else { continue };
        let m = Motion::read(n).unwrap_or_default();
        let attached = m.anchor.as_ref().map(|a| crate::video::slide(doc, id).and_then(|f| a.resolve(doc, f)).is_some());
        let rects = if let Some(text) = n.kind.text() {
            boxes(n, Quote::new(&text.characters, 0, text.characters.chars().count()).ok().as_ref()).map(|rs| lines(&rs))
        } else {
            None
        };
        let duration = if matches!(n.kind, NodeKind::Frame) { crate::video::length(doc, id).map(|v| v.ms) } else { None };
        layers.push(json!({"id":id,"name":n.name,"parent":n.parent,"bounds":doc.world_bounds(id),"transform":doc.world_transform(id),
            "text":n.kind.text().map(|t|&t.characters),"lines":rects,"locked":n.locked,"motion":m,"attached":attached,"tracks":n.motion,
            "duration":duration,"path":if let NodeKind::Vector{network}=&n.kind{Some(network.stroke_path().to_svg())}else{None}}));
    }
    Ok(json!({"document":ds.uid,"revision":ds.revision,"page":ds.page,"selection":ds.selection,"layers":layers,
        "audio":ds.doc.node(ds.page).map(figcraft_doc::anim::motion::audio_of),"range":ds.text_edit.as_ref().map(|t|[t.anchor.min(t.caret),t.anchor.max(t.caret)])}))
}

fn run(s: &mut Session, p: &Value, live: bool, prepared: Option<&mut [Value]>) -> Result<Value, String> {
    use base64::{Engine, engine::general_purpose::STANDARD};
    let ds = s.ds().map_err(|e| e.to_string())?;
    if live && ds.path.as_deref() != p["document"].as_str() {
        return Err("The open design changed".into());
    }
    if p["uid"].as_u64().is_some_and(|uid| uid != ds.uid) || p["revision"].as_u64().is_some_and(|r| r != ds.revision) {
        return Err(format!("Design changed. Current document {}, revision {}", ds.uid, ds.revision));
    }
    if p.get("audio").is_some() {
        return super::sound::peaks(&ds.doc, ds.page, number(p, "audio", 0)?, number(p, "bin", 25)?);
    }
    if p["commands"] == true {
        return Ok(json!(
            figcraft_engine::all_commands().iter().filter(|c| !live || allowed(c.id)).map(|c| json!({"command":c.id,"params":c.params})).collect::<Vec<_>>()
        ));
    }
    if let Some(times) = p["times"].as_array() {
        let frame = node(p, "frame")?;
        let f = ds.doc.node(frame).ok_or("Slide not found")?;
        let scale = p["width"].as_f64().map_or(1., |w| (w / f.width).min(1.));
        let mut images = vec![];
        for time in times {
            let ms = time.as_f64().filter(|t| *t >= 0.).ok_or("Use nonnegative milliseconds")?;
            let pic = crate::video::preview(&ds.doc, frame, true, ms / 1000., scale)?;
            images.push(json!({"ms":ms,"png":STANDARD.encode(figcraft_render::encode_png(&pic)?)}));
        }
        return Ok(json!({"document":ds.uid,"revision":ds.revision,"images":images}));
    }
    if let Some(ops) = p["edits"].as_array() {
        if ds.interaction.is_some() || ds.text_edit.is_some() || ds.vector_edit.is_some() {
            return Err("Finish the current gesture or text edit first".into());
        }
        if live {
            if p["uid"].as_u64().is_none() || p["revision"].as_u64().is_none() {
                return Err("Specify the document uid and revision for this live edit".into());
            }
            for op in ops {
                if op["op"].as_str().is_none() && !op["command"].as_str().is_some_and(allowed) {
                    return Err("This command requires the local file interface".into());
                }
            }
        }
        let result = apply_ordered(s, ops, p["label"].as_str().unwrap_or("Animate slide"), prepared)?;
        let ds = s.ds().map_err(|e| e.to_string())?;
        return Ok(json!({"document":ds.uid,"revision":ds.revision,"changed":result,"selection":ds.selection}));
    }
    state(s, p)
}

// The authenticated page can edit the open design. Local files and arbitrary
// scripts stay on the existing shell interface.
fn allowed(command: &str) -> bool {
    matches!(
        command,
        "node.set"
            | "node.create"
            | "node.reparent"
            | "text.style"
            | "text.fit"
            | "image.cropZoom"
            | "image.adjust"
            | "motion.keyframe"
            | "motion.keyframeMove"
            | "motion.keyframeDelete"
            | "motion.keyframeEase"
            | "motion.clip"
            | "motion.clipUpdate"
            | "motion.clipDelete"
            | "motion.track"
            | "motion.replace"
            | "motion.timeline"
            | "motion.fromStates"
            | "motion.audioUpdate"
            | "motion.audioDelete"
    )
}

// Render and analyse immutable snapshots away from the event loop. Replaying
// the ordered edits on the snapshot lets a tracker see earlier edits. Only
// the curves travel back to the UI, where the normal revision and undo rules
// apply. A timed-out request stays cancellable until the actual commit.
fn background(s: &Session, mut q: ControlRequest, pending: crate::control::Queue, ctx: egui::Context) {
    let Ok(ds) = s.ds() else {
        let _ = q.reply.send(ControlReply { id: q.id, result: Err("No open design".into()) });
        return;
    };
    let (doc, uid, revision, page, path, selection) = (ds.doc.clone(), ds.uid, ds.revision, ds.page, ds.path.clone(), ds.selection.clone());
    std::thread::spawn(move || {
        if q.is_cancelled() {
            return;
        }
        let mut view = Session::new();
        let ds = view.ds_mut().unwrap();
        ds.doc = doc;
        ds.uid = uid;
        ds.revision = revision;
        ds.page = page;
        ds.selection = selection;
        ds.path = path;
        let mut edits = q.params["edits"].as_array().cloned().unwrap_or_default();
        let result = run(&mut view, &q.params, true, Some(&mut edits));
        if result.as_ref().is_ok_and(|v| v.get("changed").is_some()) {
            if q.is_cancelled() {
                return;
            }
            q.params["edits"] = Value::Array(edits);
            pending.lock().unwrap_or_else(|e| e.into_inner()).push(q);
            ctx.request_repaint();
        } else {
            q.state.commit(|| q.reply.send(ControlReply { id: q.id, result }));
        }
    });
}

pub fn requests(s: &mut Session, queue: &mut Vec<ControlRequest>, pending: &crate::control::Queue, ctx: &egui::Context) {
    let mut i = 0;
    while i < queue.len() {
        if queue[i].method != "designer.motion" {
            i += 1;
            continue;
        }
        let q = queue.remove(i);
        if q.params["times"].is_array()
            || q.params.get("audio").is_some()
            || q.params["edits"].as_array().is_some_and(|ops| ops.iter().any(|op| op["op"] == "track"))
        {
            background(s, q, pending.clone(), ctx.clone());
        } else if q.state.start() {
            let result = run(s, &q.params, true, None);
            let _ = q.reply.send(ControlReply { id: q.id, result });
        }
    }
}
pub fn cli(args: &[OsString]) -> Result<Value, String> {
    let usage = "ct-designer animate <design.figcraft> <request.json> [--out <edited.figcraft>] [--font <file>]";
    let [file, request, flags @ ..] = args else { return Err(usage.into()) };
    let mut out = None;
    for pair in flags.chunks(2) {
        let [flag, path] = pair else { return Err(usage.into()) };
        if flag == "--out" {
            out = Some(path)
        } else if flag == "--font" {
            let bytes = std::fs::read(path).map_err(|e| e.to_string())?;
            if figcraft_text::load_font_bytes(bytes).is_empty() {
                return Err("Invalid font".into());
            }
        } else {
            return Err(usage.into());
        }
    }
    let p: Value = serde_json::from_slice(&std::fs::read(request).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    let mut s = Session::new();
    s.execute("file.open", &json!({"path":Path::new(file)})).map_err(|e| e.to_string())?;
    let result = run(&mut s, &p, false, None)?;
    if let Some(path) = out {
        s.execute("file.save", &json!({"path":Path::new(path)})).map_err(|e| e.to_string())?;
    } else if p.get("edits").is_some() {
        return Err("Use --out to save the edited document".into());
    }
    Ok(result)
}
