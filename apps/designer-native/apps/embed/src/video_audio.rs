//! Sound for the Designer's MP4 exports. Keep the canvas preview and the prototype independent of the export.

use craft_media::{isobmff, matroska};
use figcraft_doc::{
    Document, NodeId,
    anim::motion::{self, AudioTrack},
    color::ImagePaint,
};
use std::process::Command;

pub const SETTING: &str = "creatorToolset.mp4Audio";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
    All,
    Prototype,
    Silent,
}

impl Mode {
    pub fn value(self) -> &'static str {
        match self {
            Self::All => "all",
            Self::Prototype => "prototype",
            Self::Silent => "silent",
        }
    }
}

/// Inspect the original bytes. A movie that plays on the canvas may have no sound at all.
pub fn has_track(bytes: &[u8]) -> bool {
    if bytes.starts_with(&[0x1a, 0x45, 0xdf, 0xa3]) {
        matroska::open(bytes).is_ok_and(|file| file.tracks.iter().any(|t| t.kind == matroska::TrackKind::Audio && !t.samples.is_empty()))
    } else {
        isobmff::open(bytes).is_ok_and(|file| file.tracks.iter().any(|t| t.kind == isobmff::TrackKind::Audio && !t.samples.is_empty()))
    }
}

#[derive(Clone, Copy)]
pub struct Status {
    pub mode: Mode,
    pub available: bool,
    pub included: bool,
}

pub struct Mix<'a> {
    frame: NodeId,
    pub status: Status,
    clips: Vec<&'a ImagePaint>,
    tracks: Vec<&'a AudioTrack>,
}

impl<'a> Mix<'a> {
    pub fn new(doc: &'a Document, frame: NodeId, ms: u32, clips: &[&'a ImagePaint], mut audible: impl FnMut(&str) -> bool) -> Self {
        let mut clips: Vec<_> = clips.iter().copied().filter(|c| audible(&c.image)).collect();
        let mut tracks: Vec<_> = doc
            .page_of(frame)
            .and_then(|id| doc.node(id))
            .map_or(&[][..], motion::audio_of)
            .iter()
            .filter(|t| t.volume > 0.0 && t.start_ms < ms && t.played_ms() > 0)
            .collect();
        // A new fill and a saved prototype with every video muted have identical playback flags.
        // Include source audio by default, but keep an existing mix of muted and unmuted clips.
        let mode = match doc.node(frame).and_then(|n| n.plugin_data.get(SETTING)).map(String::as_str) {
            Some("all") => Mode::All,
            Some("prototype") => Mode::Prototype,
            Some("silent") => Mode::Silent,
            _ if clips.iter().any(|c| !c.video.muted) && clips.iter().any(|c| c.video.muted) => Mode::Prototype,
            _ => Mode::All,
        };
        let available = !clips.is_empty() || !tracks.is_empty();
        match mode {
            Mode::All => {}
            Mode::Prototype => clips.retain(|c| !c.video.muted),
            Mode::Silent => {
                clips.clear();
                tracks.clear();
            }
        }
        let included = !clips.is_empty() || !tracks.is_empty();
        Self { frame, status: Status { mode, available, included }, clips, tracks }
    }

    pub fn render(&self, doc: &Document, pictures: Vec<u8>, ms: u32) -> Result<Vec<u8>, String> {
        if !self.status.included {
            return Ok(pictures);
        }
        self.mix(doc, Some(pictures), ms)
    }

    pub fn mix(&self, doc: &Document, pictures: Option<Vec<u8>>, ms: u32) -> Result<Vec<u8>, String> {
        if !self.status.included {
            return Err("This slide has no enabled sound.".into());
        }
        let io = |e| format!("Could not export the video's sound: {e}");
        let folder = tempfile::tempdir().map_err(io)?;
        let silent = folder.path().join("slide.mp4");
        let film = pictures.is_some();
        let result = folder.path().join(if film { "movie.mp4" } else { "preview.wav" });
        let mut mix = ffmpeg();
        mix.args(["-nostdin", "-v", "error"]);
        if let Some(pictures) = pictures {
            std::fs::write(&silent, pictures).map_err(io)?;
            mix.arg("-i").arg(&silent);
        } else {
            // Keep input indices identical to the movie mix. No pictures need rendering.
            mix.args(["-f", "lavfi", "-i", "anullsrc"]);
        }
        let mut filters = String::new();
        let mut inputs = String::new();
        let mut count = 0;
        let mut add = |hash: &str, looping: bool, track: Option<&AudioTrack>, clip: Option<&ImagePaint>| -> Result<(), String> {
            count += 1;
            let path = folder.path().join(format!("source-{count}"));
            let bytes = doc.images.get(hash).and_then(|data| data.bytes()).ok_or("Could not read the sound for this slide.")?;
            std::fs::write(&path, bytes.as_slice()).map_err(io)?;
            let remapped = folder.path().join(format!("mapped-{count}.pcm"));
            if let Some(clip) = clip
                && crate::motion::sound::remap(doc, self.frame, clip, ms, &path, &remapped)?
            {
                mix.args(["-f", "f32le", "-ar", "48000", "-ac", "2", "-i"]).arg(remapped);
            } else {
                if looping {
                    mix.args(["-stream_loop", "-1"]);
                }
                mix.arg("-i").arg(path);
            }
            if let Some(t) = track {
                filters.push_str(&format!(
                    "[{count}:a:0]atrim=start={}ms:end={}ms,asetpts=PTS-STARTPTS,volume={},adelay={}:all=1[track{count}];",
                    t.trim_in_ms, t.trim_out_ms, t.volume, t.start_ms
                ));
                inputs.push_str(&format!("[track{count}]"));
            } else {
                inputs.push_str(&format!("[{count}:a:0]"));
            }
            Ok(())
        };
        for clip in &self.clips {
            add(&clip.image, clip.video.looping, None, Some(clip))?;
        }
        for t in &self.tracks {
            add(&t.source, false, Some(t), None)?;
        }
        // adelay supplies actual silent samples. Rebuild timestamps from the mixed samples so
        // a delayed first track cannot leave the AAC encoder with a missing or negative start.
        mix.args(["-filter_complex", &format!("{filters}{inputs}amix=inputs={count},asetpts=N/SR/TB[sound]")]);
        if film {
            mix.args(["-map", "0:v:0", "-c:v", "copy", "-c:a", "aac", "-movflags", "+faststart"]);
        }
        let mixed = mix.args(["-map", "[sound]", "-t", &format!("{ms}ms")]).arg(&result).output().map_err(io)?;
        if !mixed.status.success() {
            return Err(format!("Could not export the video's sound: {}", String::from_utf8_lossy(&mixed.stderr).trim()));
        }
        let bytes = std::fs::read(result).map_err(io)?;
        if film && !has_track(&bytes) {
            return Err("The MP4 did not contain the requested audio.".into());
        }
        Ok(bytes)
    }
}

pub fn ffmpeg() -> Command {
    // The app and ct-designer live in Contents/MacOS and Contents/Helpers respectively.
    if let Ok(exe) = std::env::current_exe()
        && let Some(contents) = exe.parent().and_then(|p| p.parent())
        && contents.ends_with("Contents")
    {
        return Command::new(contents.join("Resources/server/runtime/ffmpeg"));
    }
    Command::new("ffmpeg")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::video;
    use figcraft_engine::Session;
    use serde_json::json;
    use std::path::Path;

    #[test]
    fn an_existing_mix_keeps_only_the_unmuted_clips() {
        use figcraft_doc::color::{ImageScaleMode, Paint, PaintKind};
        let session = Session::new();
        let doc = session.doc().unwrap();
        let PaintKind::Image(muted) = Paint::image("quiet", ImageScaleMode::Fill).kind else { unreachable!() };
        let mut voice = muted.clone();
        voice.image = "voice".into();
        voice.video.muted = false;
        let mix = Mix::new(doc, doc.pages[0], 1000, &[&muted, &voice], |_| true);
        assert_eq!(mix.status.mode, Mode::Prototype);
        assert_eq!(mix.clips, [&voice]);
    }

    fn samples(movie: &Path) -> Vec<u16> {
        let decoded = ffmpeg().args(["-v", "error", "-i"]).arg(movie).args(["-map", "0:a", "-ar", "8000", "-ac", "1", "-f", "s16le", "-"]).output().unwrap();
        assert!(decoded.status.success(), "{}", String::from_utf8_lossy(&decoded.stderr));
        decoded.stdout.as_chunks::<2>().0.iter().map(|&p| i16::from_le_bytes(p).unsigned_abs()).collect()
    }

    #[test]
    #[ignore = "requires ffmpeg on PATH"]
    fn exported_sound_survives_import_save_and_export_and_only_repeats_when_looping() {
        let folder = tempfile::tempdir().unwrap();
        let movie = folder.path().join("tone.mp4");
        let file = folder.path().join("slides.figcraft");
        let output = folder.path().join("out.mp4");
        let made = ffmpeg()
            .args(["-v", "error", "-f", "lavfi", "-i", "color=s=32x32:r=25", "-f", "lavfi", "-i", "sine=frequency=440", "-t", "1", "-c:v", "libx264"])
            .arg(&movie)
            .status()
            .unwrap();
        assert!(made.success());
        let cut = folder.path().join("cut.mp4");
        let args = [
            "movie".into(),
            movie.into_os_string(),
            "--out".into(),
            cut.clone().into_os_string(),
            "--start".into(),
            "0.2".into(),
            "--duration".into(),
            "0.4".into(),
        ];
        let mut err = Vec::new();
        assert_eq!(video::cli(&args, &mut Vec::new(), &mut err), Some(0), "{}", String::from_utf8_lossy(&err));
        let mut session = Session::new();
        let frame = session.execute("node.create", &json!({"type":"frame","x":0,"y":0,"width":32,"height":32})).unwrap()["id"].as_u64().unwrap();
        session.execute("file.import", &json!({"path":cut, "x":0,"y":0})).unwrap();
        let clip = session.selection()[0];
        session.execute("node.reparent", &json!({"ids":[clip],"parent":frame})).unwrap();
        assert_eq!(video::length(session.doc().unwrap(), NodeId(frame)).unwrap().ms, 400);
        let check =
            || video::control("designer.moving", &json!({"document":file, "ids":[frame], "checkAudio":true})).unwrap().unwrap()["frames"][0]["audio"].clone();
        session.execute("motion.keyframe", &json!({"ids":[frame], "property":"Opacity", "time":0})).unwrap();
        session.execute("motion.timeline", &json!({"duration":1000,"fps":10})).unwrap();
        for looping in [true, false] {
            if !looping {
                session.execute("proto.videoPlayback", &json!({"ids":[clip], "loop":false})).unwrap();
            }
            session.execute("file.save", &json!({"path":file})).unwrap();
            assert_eq!(check(), true);
            let args =
                ["video".into(), file.clone().into_os_string(), "--frame".into(), frame.to_string().into(), "--out".into(), output.clone().into_os_string()];
            let (mut out, mut err) = (Vec::new(), Vec::new());
            assert_eq!(video::cli(&args, &mut out, &mut err), Some(0), "{}", String::from_utf8_lossy(&err));
            assert_eq!(serde_json::from_slice::<serde_json::Value>(&out).unwrap()["audio"], true);
            let samples = samples(&output);
            assert!(samples[800..2400].iter().any(|&s| s > 500));
            assert_eq!(samples.iter().skip(5600).any(|&s| s > 500), looping);
            assert!(samples.len() <= 8400, "sound ends with the slide");
        }
        session.execute("node.set", &json!({"id":frame, "props":{"pluginData":{(SETTING):"silent"}}})).unwrap();
        session.execute("file.save", &json!({"path":file})).unwrap();
        assert_eq!(check(), false);
        let doc = figcraft_engine::cmd::file::load(&file.to_string_lossy()).unwrap().0;
        let (bytes, info) = video::mp4(&doc, NodeId(frame), &|_, _| true).unwrap();
        assert_eq!(info["audio"], false);
        assert!(!has_track(&bytes));
    }

    #[test]
    #[ignore = "requires ffmpeg on PATH"]
    fn exported_sound_respects_track_offset_trim_and_volume() {
        let folder = tempfile::tempdir().unwrap();
        let wav = folder.path().join("track.wav");
        let movie = folder.path().join("slide.mp4");
        std::fs::write(&wav, figcraft_format::audio::test_wav(1000, 8000)).unwrap();
        let mut session = Session::new();
        let frame = session.execute("node.create", &json!({"type":"frame","width":32,"height":32})).unwrap()["id"].as_u64().unwrap();
        session.execute("motion.keyframe", &json!({"ids":[frame], "property":"Opacity", "time":0})).unwrap();
        let track = session.execute("motion.audio", &json!({"path":wav, "start":300})).unwrap()["id"].clone();
        session.execute("motion.timeline", &json!({"duration":1000, "fps":10})).unwrap();
        for volume in [0.25, 0.0] {
            session.execute("motion.audioUpdate", &json!({"id":track,"trimIn":200, "trimOut":500, "volume":volume})).unwrap();
            let (bytes, info) = video::mp4(session.doc().unwrap(), NodeId(frame), &|_, _| true).unwrap();
            assert_eq!(info["audio"], volume > 0.0);
            if volume > 0.0 {
                std::fs::write(&movie, bytes).unwrap();
                let samples = samples(&movie);
                assert!(samples[..1600].iter().all(|&s| s < 100));
                assert!((3000..5000).contains(samples[3000..4300].iter().max().unwrap()));
                assert!(samples.iter().skip(5600).all(|&s| s < 100));
            }
        }
    }
}
