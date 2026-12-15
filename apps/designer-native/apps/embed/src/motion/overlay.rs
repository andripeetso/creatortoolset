//! An Animator overlay is one WebM plus a transparent still for the canvas.
//! The WebM carries a second VP9 stream in BlockAdditional for its alpha.
use super::*;
use craft_media::matroska::{self, MkvFile, TrackKind};
use craft_video::vp9::decode::Decoder;
use figcraft_format::video::{Clip, Player};
use std::{cell::RefCell, collections::VecDeque, sync::Arc};

pub(super) struct Overlay {
    bytes: Arc<Vec<u8>>,
    file: MkvFile,
    track: usize,
    color: Player,
    mask: Decoder,
    next: usize,
    last: Vec<u8>,
}

impl Overlay {
    pub fn open(bytes: Arc<Vec<u8>>) -> Result<Self, String> {
        let file = matroska::open(bytes.as_slice()).map_err(|e| e.to_string())?;
        let track = file.tracks.iter().position(|t| t.kind == TrackKind::Video && !t.samples.is_empty()).ok_or("Animation has no frames")?;
        let color = Clip::open(bytes.clone()).and_then(Player::new).ok_or("Could not open the animation")?;
        Ok(Self { bytes, file, track, color, mask: Decoder::new(), next: 0, last: vec![] })
    }

    pub fn len(&self) -> usize {
        self.file.tracks[self.track].samples.len()
    }

    pub fn picture(&mut self, at: usize) -> Result<Vec<u8>, String> {
        let at = at.min(self.len() - 1);
        if self.next == at + 1 && !self.last.is_empty() {
            return Ok(self.last.clone());
        }
        if self.next > at {
            self.mask = Decoder::new();
            self.next = 0;
        }
        let mut mask = None;
        while self.next <= at {
            let packet = self
                .file
                .read_sample_addition(self.bytes.as_slice(), self.track, self.next)
                .map_err(|e| e.to_string())?
                .ok_or("Missing transparency in animation")?;
            mask = self.mask.decode(&packet, self.next as i64).map_err(|e| e.to_string())?.pop();
            self.next += 1;
        }
        let mask = mask.ok_or("Could not decode animation transparency")?;
        let alpha = mask.y.as_u8().ok_or("Expected 8-bit animation transparency")?;
        let (duration, _) = self.color.clip().timing();
        let seconds = (at as f64 + 0.5) * duration / self.len() as f64;
        let pic = self.color.frame_at(seconds).ok_or("Could not decode animation frame")?;
        if (pic.width, pic.height) != (mask.width, mask.height) {
            return Err("Animation mask size mismatch".into());
        }
        let mut out = figcraft_render::Pixmap::new(pic.width, pic.height).ok_or("Invalid animation size")?;
        let width = pic.width as usize;
        for (i, (to, from)) in out.data_mut().as_chunks_mut::<4>().0.iter_mut().zip(pic.rgba.as_chunks::<4>().0).enumerate() {
            let a = alpha[(i / width) * mask.y_stride + i % width];
            for c in 0..3 {
                to[c] = ((u16::from(from[c]) * u16::from(a) + 127) / 255) as u8;
            }
            to[3] = a;
        }
        self.last = figcraft_render::encode_png(&out)?;
        Ok(self.last.clone())
    }
}

// Each export / preview worker holds its own sequential decoders. Retain only
// the last sampled picture per clip, independent of the length of an animation.
thread_local! {
    static PLAYERS: RefCell<VecDeque<(String, Overlay)>> = const { RefCell::new(VecDeque::new()) };
}
pub(super) fn picture(doc: &mut Document, hash: &str, at: usize) -> Result<String, String> {
    let png = PLAYERS.with_borrow_mut(|players| -> Result<_, String> {
        let mut entry = if let Some(i) = players.iter().position(|(key, _)| key == hash) {
            players.remove(i).unwrap()
        } else {
            let bytes = doc.images.get(hash).and_then(|data| data.bytes()).ok_or("Missing animation source")?;
            (hash.to_owned(), Overlay::open(bytes)?)
        };
        let png = entry.1.picture(at)?;
        players.push_front(entry);
        players.truncate(3);
        Ok(png)
    })?;
    figcraft_format::add_image(doc, png).map(|(hash, _, _)| hash).map_err(|e| e.to_string())
}
