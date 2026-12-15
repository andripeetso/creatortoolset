//! Play a page as one continuous movie, preserving the mix of each moving slide.
use super::*;
use crate::{video, video_audio};
use std::{ffi::OsString, path::Path};

pub(super) fn movie(doc: &Document, page: NodeId, path: &Path, hold: u32, portrait: bool) -> Result<(), String> {
    let mut slides =
        doc.top_frames(page).into_iter().filter(|&id| doc.node(id).is_some_and(|n| n.visible && matches!(n.kind, NodeKind::Frame))).collect::<Vec<_>>();
    slides.sort_by(|a, b| doc.world_transform(*a).translation().x.total_cmp(&doc.world_transform(*b).translation().x));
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
    let usage = "ct-designer sequence <document> --out <file.mp4> [--portrait] [--hold <ms>]";
    let [file, flag, out, rest @ ..] = args else { return Err(usage.into()) };
    if flag != "--out" || Path::new(out).extension().is_none_or(|e| !e.eq_ignore_ascii_case("mp4")) {
        return Err(usage.into());
    }
    let mut hold = 3000;
    let mut portrait = false;
    let mut iter = rest.iter();
    while let Some(arg) = iter.next() {
        if arg == "--portrait" {
            portrait = true
        } else if arg == "--hold" {
            hold = iter.next().and_then(|a| a.to_str()?.parse().ok()).ok_or(usage)?
        } else {
            return Err(usage.into());
        }
    }
    let (doc, _) = figcraft_engine::cmd::file::load(&file.to_string_lossy()).map_err(|e| e.to_string())?;
    let page = *doc.pages.first().ok_or("No page")?;
    movie(&doc, page, out.as_ref(), hold, portrait)?;
    Ok(json!({"path":Path::new(out),"page":page}))
}
