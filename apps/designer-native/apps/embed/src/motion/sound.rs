//! Evaluate a movie's source clock for its audio as well as its pictures.
//! Empty and held intervals are silent. Resampling follows speed, including pitch.
use super::*;
use std::{
    io::{BufWriter, Write},
    path::Path,
};

pub fn remap(doc: &Document, frame: NodeId, clip: &figcraft_doc::color::ImagePaint, ms: u32, input: &Path, output: &Path) -> Result<bool, String> {
    let Some(m) = doc.subtree(frame).into_iter().find_map(|id| {
        let n = doc.node(id)?;
        let motion = Motion::read(n)?;
        if motion.source.is_empty() {
            return None;
        }
        n.fills.iter().chain(&n.strokes).any(|paint| matches!(&paint.kind,PaintKind::Image(i) if std::ptr::eq(clip,i))).then_some(motion)
    }) else {
        return Ok(false);
    };
    let data = crate::video_audio::ffmpeg()
        .args(["-v", "error", "-nostdin", "-i"])
        .arg(input)
        .args(["-vn", "-ac", "2", "-ar", "48000", "-f", "f32le", "-"])
        .output()
        .map_err(|e| e.to_string())?;
    if !data.status.success() {
        return Err("Could not decode the clip's audio".into());
    }
    let frames = data.stdout.as_chunks::<8>().0;
    let file = std::fs::File::create(output).map_err(|e| e.to_string())?;
    write_audio(&m.source, ms, frames, clip.video.looping, BufWriter::new(file)).map_err(|e| e.to_string())?;
    Ok(true)
}
fn write_audio(keys: &Curve, ms: u32, frames: &[[u8; 8]], looping: bool, mut output: impl Write) -> std::io::Result<()> {
    let channel = |index: usize, c: usize| {
        let i = if looping && !frames.is_empty() { index % frames.len() } else { index };
        frames.get(i).map_or(0., |v| f32::from_le_bytes(v[c..c + 4].try_into().unwrap()))
    };
    for i in 0..u64::from(ms) * 48 {
        let t = i as f64 / 48.;
        let a = sample(keys, t, 0.);
        // A hold is silence, including the time before the first and after the last key.
        if a < 0. || a == sample(keys, t + 1. / 48., 0.) {
            output.write_all(&[0; 8])?;
            continue;
        }
        let pos = a * 48.;
        let index = pos as usize;
        for c in [0, 4] {
            let v = channel(index, c);
            let y = v + (channel(index.saturating_add(1), c) - v) * pos.fract() as f32;
            output.write_all(&y.to_le_bytes())?;
        }
    }
    output.flush()
}

/// Objective per-bin peak measurements for a page audio track. A caller can
/// choose bins and sync markers, or ignore audio completely.
pub(super) fn peaks(doc: &Document, page: NodeId, id: u32, bin_ms: u32) -> Result<Value, String> {
    use figcraft_doc::anim::motion::audio_of;
    let t = audio_of(doc.get(page).map_err(|e| e.to_string())?).iter().find(|track| track.id == id).ok_or("Missing audio track")?;
    let bytes = doc.images.get(&t.source).and_then(|data| data.bytes()).ok_or("Missing audio")?;
    let sound = figcraft_format::audio::decode(&bytes, usize::MAX, &false.into()).map_err(|_| "Could not decode the audio")?;
    let mut peaks = Vec::<f32>::new();
    for (i, [left, right]) in sound.frames.iter().enumerate() {
        let ms = i as u64 * 1000 / u64::from(sound.rate);
        if ms < u64::from(t.trim_in_ms) || ms >= u64::from(t.trim_out_ms) {
            continue;
        }
        let bin = (ms - u64::from(t.trim_in_ms)) / u64::from(bin_ms.max(1));
        let index = bin as usize;
        if index >= peaks.len() {
            peaks.resize(index + 1, 0.)
        }
        peaks[index] = peaks[index].max(left.abs().max(right.abs()));
    }
    Ok(json!({"track":id,"name":t.name,"start":t.start_ms,"bin":bin_ms.max(1),"peaks":peaks}))
}

#[test]
fn freeze_is_silent_and_playback_samples_the_chosen_source_range() {
    let samples = (0..96)
        .map(|i| {
            let mut b = [0; 8];
            b[..4].copy_from_slice(&(i as f32).to_le_bytes());
            b
        })
        .collect::<Vec<_>>();
    let mut out = vec![];
    write_audio(&commands::segment(1, 1, 1., 2., Ease::Linear), 3, &samples, false, &mut out).unwrap();
    assert!(out[..48 * 8].iter().all(|b| *b == 0));
    assert_eq!(f32::from_le_bytes(out[48 * 8..48 * 8 + 4].try_into().unwrap()), 48.);
    assert!(out[96 * 8..].iter().all(|b| *b == 0));
}

/// A short-lived player belongs to the preview that requested it. Dropping the
/// panel or changing slides also stops the sound and releases the temporary file.
pub(super) struct Player {
    child: std::process::Child,
    _file: tempfile::NamedTempFile,
}
impl Player {
    pub fn start(bytes: &[u8]) -> Result<Self, String> {
        let mut file = tempfile::Builder::new().suffix(".wav").tempfile().map_err(|e| e.to_string())?;
        file.write_all(bytes).map_err(|e| e.to_string())?;
        let child = std::process::Command::new("/usr/bin/afplay").arg(file.path()).spawn().map_err(|e| e.to_string())?;
        Ok(Self { child, _file: file })
    }
}
impl Drop for Player {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[test]
#[ignore = "requires ffmpeg on PATH"]
fn preview_and_peaks_use_the_actual_timed_track() {
    let folder = tempfile::tempdir().unwrap();
    let wav = folder.path().join("audio.wav");
    std::fs::write(&wav, figcraft_format::audio::test_wav(1000, 8000)).unwrap();
    let mut s = figcraft_engine::Session::new();
    let frame = NodeId(s.execute("node.create", &json!({"type":"frame","width":32,"height":32})).unwrap()["id"].as_u64().unwrap());
    let id = s.execute("motion.audio", &json!({"path":wav,"start":300})).unwrap()["id"].as_u64().unwrap() as u32;
    let doc = s.doc().unwrap();
    let bins = peaks(doc, doc.page_of(frame).unwrap(), id, 100).unwrap();
    assert_eq!(bins["start"], 300);
    assert!(bins["peaks"].as_array().unwrap().iter().any(|p| p.as_f64().unwrap() > 0.1));
    let bytes = crate::video::preview_audio(doc, frame, 1400).unwrap();
    let decoded = figcraft_format::audio::decode(&bytes, usize::MAX, &false.into()).unwrap();
    assert!(decoded.frames[..decoded.rate as usize / 4].iter().all(|[a, _]| a.abs() < 0.01));
    assert!(decoded.frames.iter().any(|[a, _]| a.abs() > 0.1));
}
