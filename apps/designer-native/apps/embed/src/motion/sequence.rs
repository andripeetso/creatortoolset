//! Play a page as one continuous movie, preserving the mix of each moving slide.
use super::*;
use crate::{video, video_audio};
use std::{ffi::OsString, path::Path};

// Match designer-document.ts. A Section is a row, not a set of
// independent X positions interspersed with the versions above and below.
pub(super) fn ordered(doc: &Document, page: NodeId, only: Option<&[NodeId]>) -> Result<Vec<NodeId>, String> {
    let mut rows = vec![];
    let mut by_row = false;
    for id in doc.top_frames(page) {
        let Some(layer) = doc.node(id) else { continue };
        if !matches!(layer.kind, NodeKind::Frame) {
            continue;
        }
        let mut pos = layer.transform.translation();
        let mut row = None;
        for parent in doc.ancestors(id) {
            if parent == page {
                break;
            }
            if let Some(n) = doc.node(parent)
                && matches!(n.kind, NodeKind::Section { .. })
            {
                let (_, origin) = row.get_or_insert((parent, figcraft_doc::geom::Vec2::ZERO));
                *origin += n.transform.translation();
                pos += n.transform.translation();
            }
        }
        by_row |= row.is_some();
        if only.map_or(!layer.visible, |ids| !ids.contains(&id)) {
            continue;
        }
        let (key, origin) = row.unwrap_or((id, pos));
        rows.push((id, key, origin, pos));
    }
    if only.is_some_and(|ids| ids.iter().any(|id| !rows.iter().any(|row| row.0 == *id))) {
        return Err("A selected slide is missing from the page".into());
    }
    rows.sort_by(|a, b| {
        let row = if by_row { a.2.y.total_cmp(&b.2.y).then(a.2.x.total_cmp(&b.2.x)).then(a.1.cmp(&b.1)) } else { std::cmp::Ordering::Equal };
        row.then(a.3.x.total_cmp(&b.3.x)).then(a.3.y.total_cmp(&b.3.y))
    });
    Ok(rows.into_iter().map(|row| row.0).collect())
}

pub(super) fn movie(doc: &Document, page: NodeId, path: &Path, hold: u32, portrait: bool, only: Option<&[NodeId]>) -> Result<(), String> {
    let slides = ordered(doc, page, only)?;
    let first = doc.node(*slides.first().ok_or("There are no slides on this page")?).ok_or("Missing slide")?;
    let even = |x: f64| ((x / 2.).round() as u32).max(1) * 2;
    let (w, h) = if portrait { (1080, 1920) } else { (even(first.width), even(first.height)) };
    let folder = tempfile::tempdir().map_err(|e| e.to_string())?;
    let mut cmd = video_audio::ffmpeg();
    cmd.args(["-nostdin", "-v", "error"]);
    let mut filters = String::new();
    let mut concat = String::new();
    let mut next = 0;
    for (i, &frame) in slides.iter().enumerate() {
        let layer = doc.node(frame).ok_or("Missing slide")?;
        let (file, ms, audio) = if let Some(length) = video::length(doc, frame) {
            let (bytes, _) = video::mp4(doc, frame, &|_, _| true)?;
            let file = folder.path().join(format!("{i}.mp4"));
            std::fs::write(&file, &bytes).map_err(|e| e.to_string())?;
            (file, length.ms, video_audio::has_track(&bytes))
        } else {
            let ms = Motion::read(layer).and_then(|m| m.duration).unwrap_or(hold).max(1);
            let file = folder.path().join(format!("{i}.png"));
            std::fs::write(&file, video::still(doc, frame, 0.)?).map_err(|e| e.to_string())?;
            cmd.args(["-loop", "1", "-framerate", "30"]);
            (file, ms, false)
        };
        cmd.args(["-t", &format!("{ms}ms"), "-i"]).arg(file);
        let v = next;
        next += 1;
        let a = if audio {
            v
        } else {
            cmd.args(["-f", "lavfi", "-t", &format!("{ms}ms"), "-i", "anullsrc=r=48000:cl=stereo"]);
            next += 1;
            next - 1
        };
        filters.push_str(&format!("[{v}:v]scale={w}:{h}:force_original_aspect_ratio=decrease,pad={w}:{h}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30,format=yuv420p,setpts=PTS-STARTPTS[v{i}];"));
        filters.push_str(&format!("[{a}:a]aresample=48000,aformat=channel_layouts=stereo,apad,atrim=duration={ms}ms,asetpts=PTS-STARTPTS[a{i}];"));
        concat.push_str(&format!("[v{i}][a{i}]"));
    }
    let out = folder.path().join("Sequence.mp4");
    let result = cmd
        .args([
            "-filter_complex",
            &format!("{filters}{concat}concat=n={}:v=1:a=1[v][a]", slides.len()),
            "-map",
            "[v]",
            "-map",
            "[a]",
            "-c:v",
            "libx264",
            "-crf",
            "18",
            "-c:a",
            "aac",
            "-movflags",
            "+faststart",
        ])
        .arg(&out)
        .output()
        .map_err(|e| e.to_string())?;
    if !result.status.success() {
        return Err(String::from_utf8_lossy(&result.stderr).trim().to_owned());
    }
    std::fs::copy(&out, path).map_err(|e| e.to_string())?;
    Ok(())
}

pub fn cli(args: &[OsString]) -> Result<Value, String> {
    let usage = "ct-designer sequence <document> --out <file.mp4> [--portrait] [--hold <ms>] [--page <id>] [--frame <id> ...]";
    let [file, flag, out, rest @ ..] = args else { return Err(usage.into()) };
    if flag != "--out" || Path::new(out).extension().is_none_or(|e| !e.eq_ignore_ascii_case("mp4")) {
        return Err(usage.into());
    }
    let mut hold = 3000;
    let mut portrait = false;
    let mut chosen_page = None;
    let mut frames = vec![];
    let mut iter = rest.iter();
    while let Some(arg) = iter.next() {
        if arg == "--portrait" {
            portrait = true
        } else if arg == "--page" || arg == "--frame" {
            let id = NodeId(iter.next().and_then(|a| a.to_str()?.parse().ok()).ok_or(usage)?);
            if arg == "--page" { chosen_page = Some(id) } else { frames.push(id) }
        } else if arg == "--hold" {
            hold = iter.next().and_then(|a| a.to_str()?.parse().ok()).ok_or(usage)?
        } else {
            return Err(usage.into());
        }
    }
    let (doc, _) = figcraft_engine::cmd::file::load(&file.to_string_lossy()).map_err(|e| e.to_string())?;
    let page = chosen_page.unwrap_or(*doc.pages.first().ok_or("No page")?);
    if !doc.pages.contains(&page) {
        return Err("Unknown page".into());
    }
    movie(&doc, page, out.as_ref(), hold, portrait, (!frames.is_empty()).then_some(frames.as_slice()))?;
    Ok(json!({"path":Path::new(out),"page":page}))
}
