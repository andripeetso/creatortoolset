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
    let (seconds, _) = figcraft_render::images::video_timing(&clip.image, doc.images.get(&clip.image)).ok_or("Could not read the video duration.")?;
    let cycle = (seconds * 48000.).round().max(1.) as usize;
    let mut source = Source { path: input, pages: Default::default() };
    let file = std::fs::File::create(output).map_err(|e| e.to_string())?;
    write_audio(&m.source, ms, cycle, clip.video.looping, |index| source.get(index), BufWriter::new(file)).map_err(|e| e.to_string())?;
    Ok(true)
}

// Seek to the audio actually sampled by the curve. A second window avoids
// re-decoding at a boundary when interpolating backwards or across a loop.
struct Source<'a> {
    path: &'a Path,
    pages: std::collections::VecDeque<(usize, Vec<u8>)>,
}
impl Source<'_> {
    fn get(&mut self, index: usize) -> std::io::Result<[u8; 8]> {
        const WINDOW: usize = 4 * 48000;
        let page = index / WINDOW;
        let offset = index % WINDOW * 8;
        let slot = if let Some(i) = self.pages.iter().position(|(n, _)| *n == page) {
            i
        } else {
            let audio = crate::video_audio::ffmpeg()
                .args(["-v", "error", "-nostdin", "-ss", &(page * 4).to_string(), "-i"])
                .arg(self.path)
                .args(["-t", "4", "-vn", "-af", "aresample=48000:async=1:first_pts=0", "-ac", "2", "-f", "f32le", "-"])
                .output()?;
            if !audio.status.success() {
                return Err(std::io::Error::other("Could not decode the clip's audio"));
            }
            self.pages.push_front((page, audio.stdout));
            self.pages.truncate(2);
            0
        };
        Ok(self.pages[slot].1.get(offset..offset + 8).map_or([0; 8], |v| v.try_into().unwrap()))
    }
}
fn write_audio(
    keys: &Curve,
    ms: u32,
    cycle: usize,
    looping: bool,
    mut read: impl FnMut(usize) -> std::io::Result<[u8; 8]>,
    mut output: impl Write,
) -> std::io::Result<()> {
    let mut frame = |i: usize| {
        if looping {
            read(i % cycle)
        } else if i < cycle {
            read(i)
        } else {
            Ok([0; 8])
        }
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
        let first = frame(index)?;
        let next = frame(index.saturating_add(1))?;
        for c in [0, 4] {
            let v = f32::from_le_bytes(first[c..c + 4].try_into().unwrap());
            let end = f32::from_le_bytes(next[c..c + 4].try_into().unwrap());
            let y = v + (end - v) * pos.fract() as f32;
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
    let mut decoder = craft_audio::Decoder::from_bytes(bytes.as_slice(), None, &Default::default()).map_err(|e| e.to_string())?;
    let rate = u64::from(decoder.info().sample_rate);
    let mut peaks = Vec::<f32>::new();
    let mut i = 0u64;
    'audio: while let Some(block) = decoder.next_block().map_err(|e| e.to_string())? {
        for sample in 0..block.frames() {
            let ms = i * 1000 / rate;
            i += 1;
            if ms >= u64::from(t.trim_out_ms) {
                break 'audio;
            }
            if ms < u64::from(t.trim_in_ms) {
                continue;
            }
            let index = ((ms - u64::from(t.trim_in_ms)) / u64::from(bin_ms.max(1))) as usize;
            if index >= peaks.len() {
                peaks.resize(index + 1, 0.)
            }
            // Match the mixer's even/odd channel downmix.
            let mut sum = [0f32; 2];
            for (c, ch) in block.channels.iter().enumerate() {
                sum[c % 2] += ch[sample]
            }
            let n = block.channels.len();
            let peak = (sum[0].abs() / n.div_ceil(2) as f32).max(sum[1].abs() / (n / 2).max(1) as f32);
            peaks[index] = peaks[index].max(peak);
        }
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
    write_audio(&commands::segment(1, 1, 1., 2., Ease::Linear), 3, samples.len(), false, |i| Ok(samples[i]), &mut out).unwrap();
    assert!(out[..48 * 8].iter().all(|b| *b == 0));
    assert_eq!(f32::from_le_bytes(out[48 * 8..48 * 8 + 4].try_into().unwrap()), 48.);
    assert!(out[96 * 8..].iter().all(|b| *b == 0));
}

#[test]
#[ignore = "requires ffmpeg on PATH"]
fn backwards_scrubbing_reads_only_the_needed_audio_windows() {
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().join("audio.wav");
    std::fs::write(&path, figcraft_format::audio::test_wav(9000, 48000)).unwrap();
    let mut source = Source { path: &path, pages: Default::default() };
    let mut out = vec![];
    write_audio(&commands::segment(0, 100, 8050., 7950., Ease::Linear), 100, 9 * 48000, false, |i| source.get(i), &mut out).unwrap();
    assert_eq!(out.len(), 100 * 48 * 8);
    assert_eq!(source.pages.iter().map(|(page, _)| *page).collect::<Vec<_>>(), [1, 2]);
    for part in out.chunks(50 * 48 * 8) {
        assert!(part.as_chunks::<8>().0.iter().any(|v| f32::from_le_bytes(v[..4].try_into().unwrap()).abs() > 0.1));
    }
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
