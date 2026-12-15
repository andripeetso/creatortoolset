//! Add the unmuted layers' sound to a finished slide without encoding its pictures again.

use std::process::Command;
use std::sync::Arc;

fn tool(name: &str) -> Command {
    // The app and ct-designer live in Contents/MacOS and Contents/Helpers respectively.
    if let Ok(exe) = std::env::current_exe()
        && let Some(contents) = exe.parent().and_then(|p| p.parent())
        && contents.ends_with("Contents")
    {
        return Command::new(contents.join("Resources/server/runtime").join(name));
    }
    Command::new(name)
}

/// Each source gives the original movie and whether it repeats to fill the slide.
pub fn with_sound(pictures: Vec<u8>, ms: u32, sources: impl Iterator<Item = (Option<Arc<Vec<u8>>>, bool)>) -> Result<Vec<u8>, String> {
    let mut sources = sources.peekable();
    if sources.peek().is_none() {
        return Ok(pictures);
    }
    let io = |e| format!("Could not export the video's sound: {e}");
    let folder = tempfile::tempdir().map_err(io)?;
    let silent = folder.path().join("slide.mp4");
    let result = folder.path().join("movie.mp4");
    let mut mix = tool("ffmpeg");
    mix.args(["-nostdin", "-v", "error", "-i"]).arg(&silent);
    let mut inputs = String::new();
    let mut count = 0;
    for (n, (bytes, looping)) in sources.enumerate() {
        let path = folder.path().join(format!("clip-{n}"));
        std::fs::write(&path, bytes.ok_or("Could not read the video for its sound.")?.as_slice()).map_err(io)?;
        let probe = tool("ffprobe")
            .args(["-v", "error", "-select_streams", "a:0", "-show_entries", "stream=index", "-of", "csv=p=0"])
            .arg(&path)
            .output()
            .map_err(io)?;
        if !probe.status.success() {
            return Err("Could not read the video's sound.".into());
        }
        if probe.stdout.is_empty() {
            continue;
        }
        if looping {
            mix.args(["-stream_loop", "-1"]);
        }
        mix.arg("-i").arg(path);
        count += 1;
        inputs.push_str(&format!("[{count}:a:0]"));
    }
    if count == 0 {
        return Ok(pictures);
    }
    std::fs::write(&silent, pictures).map_err(io)?;
    let mixed = mix
        .args(["-filter_complex", &format!("{inputs}amix=inputs={count}[sound]"), "-map", "0:v:0", "-map", "[sound]"])
        .args(["-c:v", "copy", "-c:a", "aac", "-t", &format!("{ms}ms"), "-movflags", "+faststart"])
        .arg(&result)
        .output()
        .map_err(io)?;
    if !mixed.status.success() {
        return Err(format!("Could not export the video's sound: {}", String::from_utf8_lossy(&mixed.stderr).trim()));
    }
    std::fs::read(result).map_err(io)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[ignore = "requires ffmpeg and ffprobe on PATH"]
    fn exported_sound_repeats_only_looping_clips_and_stops_with_the_slide() {
        let folder = tempfile::tempdir().unwrap();
        let movie = folder.path().join("test.mp4");
        let make = |tone: bool| {
            let mut cmd = tool("ffmpeg");
            cmd.args(["-v", "error", "-y", "-f", "lavfi", "-i", "color=s=32x32:r=25"]);
            if tone {
                cmd.args(["-f", "lavfi", "-i", "sine=frequency=440"]);
            }
            assert!(cmd.args(["-t", if tone { "0.4" } else { "1" }, "-c:v", "libx264"]).arg(&movie).status().unwrap().success());
            std::fs::read(&movie).unwrap()
        };
        let silent = make(false);
        let tone = Arc::new(make(true));
        let empty = Some(Arc::new(silent.clone()));
        assert_eq!(with_sound(silent.clone(), 1000, [(empty.clone(), true)].into_iter()).unwrap(), silent);
        for looping in [false, true] {
            let sources = [(empty.clone(), false), (Some(tone.clone()), looping), (Some(tone.clone()), false)];
            let bytes = with_sound(silent.clone(), 1000, sources.into_iter()).unwrap();
            std::fs::write(&movie, bytes).unwrap();
            let decoded =
                tool("ffmpeg").args(["-v", "error", "-i"]).arg(&movie).args(["-map", "0:a", "-ar", "8000", "-ac", "1", "-f", "s16le", "-"]).output().unwrap();
            assert!(decoded.status.success());
            let samples: Vec<_> = decoded.stdout.as_chunks::<2>().0.iter().map(|&p| i16::from_le_bytes(p).unsigned_abs()).collect();
            assert!(samples[800..2400].iter().any(|&s| s > 500));
            assert_eq!(samples.iter().skip(5600).any(|&s| s > 500), looping);
            assert!(samples.len() <= 8400, "sound ends with the slide");
        }
    }
}
