//! Take Picker logic: faithful Rust port of `apps/captions/src/lib/editor-takes.ts`, plus
//! non-destructive Try/Keep/Drop preview state and ±1-frame ripple tail trim.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};

use crate::edj::{EdjItem, EdjLink, EdjMarker, EdjSource, EdjTimeline, LineTakes, TakeCut, VersionPlan, is_video_track};

/// Errors produced by take swapping and ripple trimming.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum TakeError {
    #[error("{0}")]
    Message(String),
}

/// A resolved clip on the timeline (with its track id and transient handle).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ClipHit {
    pub key: String,
    pub track: String,
    pub item: EdjItem,
}

/// One row in the Take Picker list for a script line (`editor-takes.ts` `TakeRow`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct TakeRow {
    pub take: TakeCut,
    /// 1-based rank, best first as ranked by the script.
    pub n: usize,
    /// Other versions whose script uses this take (their letters, or titles when single-version).
    pub used: Vec<String>,
    /// True when the open timeline currently plays this take on the active clip.
    pub here: bool,
}

/// Non-destructive Try snapshot for auditioning a take before Keeping or Dropping it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct TakeTryState {
    pub base_edj: EdjTimeline,
    pub preview_edj: EdjTimeline,
    pub line_id: String,
    pub take_num: usize,
    pub label: String,
}

impl TakeTryState {
    /// Swap `line_id` to take `to` (1-based `take_num`) against `base_edj`, keeping `base_edj` intact.
    pub fn try_take(
        base_edj: &EdjTimeline,
        line_id: &str,
        lines: &[String],
        take_num: usize,
        to: &TakeCut,
        source: Option<&EdjSource>,
    ) -> Result<Self, TakeError> {
        let preview_edj = swap_take(base_edj, line_id, lines, to, source)?;
        Ok(Self {
            base_edj: base_edj.clone(),
            preview_edj,
            line_id: line_id.to_string(),
            take_num,
            label: format!("Try {line_id} · Take {take_num}"),
        })
    }

    /// Audition a different take of the same line against the original `base_edj` (never compounding swaps).
    pub fn try_another(
        &self,
        lines: &[String],
        take_num: usize,
        to: &TakeCut,
        source: Option<&EdjSource>,
    ) -> Result<Self, TakeError> {
        Self::try_take(&self.base_edj, &self.line_id, lines, take_num, to, source)
    }

    /// Commit the previewed take, returning `(committed_edj, history_label)`.
    pub fn keep(self) -> (EdjTimeline, String) {
        let label = format!("Keep {} · Take {}", self.line_id, self.take_num);
        (self.preview_edj, label)
    }

    /// Discard the previewed take and restore the original timeline before Try began.
    pub fn drop(self) -> EdjTimeline {
        self.base_edj
    }
}

/// The clip the Take Picker is about: the first picked clip, with an audio clip resolving to its
/// linked picture on `V1` (`editor-takes.ts` `clipFor`).
pub fn clip_for(tl: &EdjTimeline, picked: &[String]) -> Option<ClipHit> {
    let key = picked.first()?;
    let (track, item) = tl.find_by_key(key)?;
    if is_video_track(track) || item.link.is_none() {
        return Some(ClipHit { key: key.clone(), track: track.to_string(), item: item.clone() });
    }
    let link_key = item.link.as_ref().map(EdjLink::as_canonical_string);
    if let Some(v1) = tl.tracks.get("V1")
        && let Some(pic) = v1
            .items
            .iter()
            .find(|i| i.link.as_ref().map(EdjLink::as_canonical_string) == link_key)
        && let Some(pic_key) = &pic.handle
    {
        return Some(ClipHit { key: pic_key.clone(), track: "V1".to_string(), item: pic.clone() });
    }
    Some(ClipHit { key: key.clone(), track: track.to_string(), item: item.clone() })
}

fn line_marks<'a>(tl: &'a EdjTimeline, lines: &[String]) -> Vec<&'a EdjMarker> {
    let mut marks: Vec<&EdjMarker> = tl
        .markers
        .iter()
        .filter(|m| lines.iter().any(|l| l == &m.name))
        .collect();
    marks.sort_by_key(|m| m.frame);
    marks
}

/// The script line a V1 clip plays: the last line marker at or before `item.rec` (`editor-takes.ts` `lineOf`).
pub fn line_of(tl: &EdjTimeline, item: &EdjItem, lines: &[String]) -> Option<String> {
    line_marks(tl, lines)
        .into_iter()
        .rfind(|m| m.frame <= item.rec)
        .map(|m| m.name.clone())
}

/// A line's timeline frame span `[start, end)`: from its marker to the next line's marker, or the
/// end of `V1` (`editor-takes.ts` `lineSpan`).
pub fn line_span(tl: &EdjTimeline, line: &str, lines: &[String]) -> Option<(i64, i64)> {
    let marks = line_marks(tl, lines);
    let idx = marks.iter().position(|m| m.name == line)?;
    let v1_end = tl
        .tracks
        .get("V1")
        .map(|t| t.items.iter().map(EdjItem::end).max().unwrap_or(0))
        .unwrap_or(0);
    let end = marks.get(idx + 1).map(|m| m.frame).unwrap_or(v1_end);
    Some((marks[idx].frame, end))
}

/// The letter a version goes by among several (`"A"`, `"B"`, …), or `""` with one version (`editor-takes.ts` `letterOf`).
pub fn letter_of(plans: &[VersionPlan], name: &str) -> String {
    if plans.len() <= 1 {
        return String::new();
    }
    match plans.iter().position(|p| p.name == name) {
        Some(i) if i < 26 => ((b'A' + i as u8) as char).to_string(),
        _ => String::new(),
    }
}

/// The takes of a line, side by side: `here` marks the take with the greatest frame overlap with
/// `clip` in the same recording (`editor-takes.ts` `takeRows`).
pub fn take_rows(
    plans: &[VersionPlan],
    open_version: &str,
    tl: &EdjTimeline,
    clip: &EdjItem,
    lt: &LineTakes,
) -> Vec<TakeRow> {
    let fps = tl.fps();
    let sfps = tl
        .sources
        .get(&clip.src)
        .and_then(|s| s.fps)
        .filter(|f| f.is_finite() && *f > 0.0)
        .unwrap_or(fps);
    let a = clip.in_frame;
    let b = clip.in_frame + ((clip.len as f64 * sfps) / fps).round();

    let overlap = |t: &TakeCut| -> f64 {
        if t.src != clip.src {
            return 0.0;
        }
        t.cut.iter().map(|&[x, y]| (b.min(y) - a.max(x)).max(0.0)).sum()
    };

    let mut best_idx: Option<usize> = None;
    let mut best_ov: f64 = 0.0;
    for (i, t) in lt.takes.iter().enumerate() {
        let ov = overlap(t);
        if ov > 0.0 && (best_idx.is_none() || ov > best_ov) {
            best_idx = Some(i);
            best_ov = ov;
        }
    }

    lt.takes
        .iter()
        .enumerate()
        .map(|(i, take)| {
            let used = plans
                .iter()
                .filter(|p| {
                    p.name != open_version
                        && p.lines
                            .iter()
                            .any(|l| l.line == lt.line && l.take.first == take.first && l.take.last == take.last)
                })
                .map(|p| {
                    let letter = letter_of(plans, &p.name);
                    if letter.is_empty() { p.title.clone() } else { letter }
                })
                .collect();
            TakeRow {
                take: take.clone(),
                n: i + 1,
                used,
                here: best_idx == Some(i),
            }
        })
        .collect()
}

/// Strip cut-specific fields when creating replacement take clips (`editor-takes.ts` `bare`).
fn bare_template(item: &EdjItem) -> EdjItem {
    let mut out = item.clone();
    out.keys = None;
    out.trans = None;
    out.fade_in = None;
    out.fade_out = None;
    out.speed = None;
    out.freeze = None;
    out.handle = None;
    out.link = None;
    out.processing = None;
    out.norm_db = None;
    out.extra.remove("ramp");
    out.extra.remove("path");
    out
}

/// Strip framing fields when switching to a different recording (`editor-takes.ts` `reframed`).
fn strip_framing(mut item: EdjItem) -> EdjItem {
    item.zoom = None;
    item.pan = None;
    item.tilt = None;
    item.crop = None;
    item.extra.remove("focus");
    item.extra.remove("frame");
    item.extra.remove("split");
    item
}

struct LineParts<'a> {
    pics: Vec<(&'a str, &'a EdjItem)>,
    voices: Vec<(&'a str, &'a EdjItem)>,
    links: BTreeSet<String>,
    span: (i64, i64),
    pic_bounds: (i64, i64),
    pic_track: String,
    voice_track: String,
    pic_template: EdjItem,
    voice_template: EdjItem,
}

fn validate_line_for_swap<'a>(tl: &'a EdjTimeline, line: &str, lines: &[String]) -> Result<LineParts<'a>, TakeError> {
    let span = line_span(tl, line, lines).ok_or_else(|| TakeError::Message("That line isn't on this timeline".to_string()))?;
    let in_line = |i: &EdjItem| i.rec >= span.0 && i.rec < span.1;

    let links: BTreeSet<String> = tl
        .tracks
        .get("V1")
        .into_iter()
        .flat_map(|t| t.items.iter())
        .filter(|i| in_line(i))
        .filter_map(|i| i.link.as_ref().map(EdjLink::as_canonical_string))
        .collect();

    let mut old: Vec<(&str, &EdjItem)> = Vec::new();
    for (tid, tr) in &tl.tracks {
        for it in &tr.items {
            let is_mine = if tid == "V1" {
                in_line(it)
            } else {
                !is_video_track(tid) && it.link.as_ref().is_some_and(|l| links.contains(&l.as_canonical_string()))
            };
            if is_mine {
                old.push((tid.as_str(), it));
            }
        }
    }
    old.sort_by_key(|(_, it)| it.rec);

    let pics: Vec<(&str, &EdjItem)> = old.iter().copied().filter(|(t, _)| is_video_track(t)).collect();
    let voices: Vec<(&str, &EdjItem)> = old.iter().copied().filter(|(t, _)| !is_video_track(t)).collect();

    let &(pic_track, pic_first) = pics
        .first()
        .ok_or_else(|| TakeError::Message("That line isn't on this timeline".to_string()))?;

    if old.iter().any(|(t, _)| tl.tracks.get(*t).is_some_and(crate::edj::EdjTrack::is_locked)) {
        return Err(TakeError::Message("The line is on a locked track: unlock it to change its take".to_string()));
    }

    let all_linked = pics.iter().all(|(_, p)| {
        let Some(pl) = p.link.as_ref().map(EdjLink::as_canonical_string) else { return false };
        voices.iter().any(|(_, v)| v.link.as_ref().map(EdjLink::as_canonical_string).as_deref() == Some(pl.as_str()))
    });
    if !all_linked {
        return Err(TakeError::Message(format!("{line}'s voice isn't linked to its picture")));
    }

    let pic_link = pic_first.link.as_ref().map(EdjLink::as_canonical_string);
    let &(voice_track, voice_first) = voices
        .iter()
        .find(|(_, v)| v.link.as_ref().map(EdjLink::as_canonical_string) == pic_link)
        .ok_or_else(|| TakeError::Message(format!("{line}'s voice isn't linked to its picture")))?;

    let a = pics.iter().map(|(_, i)| i.rec).min().unwrap_or(0);
    let b = pics.iter().map(|(_, i)| i.end()).max().unwrap_or(0);
    let va = voices.iter().map(|(_, i)| i.rec).min().unwrap_or(0);
    let vb = voices.iter().map(|(_, i)| i.end()).max().unwrap_or(0);
    if va != a || vb != b {
        return Err(TakeError::Message(format!(
            "{line}'s voice and picture don't start together: trim them flush, then try again"
        )));
    }

    Ok(LineParts {
        pics,
        voices,
        links,
        span,
        pic_bounds: (a, b),
        pic_track: pic_track.to_string(),
        voice_track: voice_track.to_string(),
        pic_template: pic_first.clone(),
        voice_template: voice_first.clone(),
    })
}

fn copy_end_fades_and_trans(old: &[(&str, &EdjItem)], made: &mut [EdjItem]) {
    if let (Some(&(_, first)), Some(m_first)) = (old.first(), made.first_mut()) {
        if let Some(tr) = &first.trans {
            m_first.trans = Some(tr.clone());
        }
        if let Some(fi) = first.fade_in {
            m_first.fade_in = Some(fi);
        }
    }
    if let (Some(&(_, last)), Some(m_last)) = (old.last(), made.last_mut())
        && let Some(fo) = last.fade_out
    {
        m_last.fade_out = Some(fo);
    }
}

fn total_room_for_bed(tl: &EdjTimeline, item: &EdjItem) -> Option<i64> {
    let src = tl.sources.get(&item.src)?;
    let dur = src.bounded_dur()?;
    let rate = tl.rate_of(item);
    Some(((dur as f64 - item.in_frame) / rate).floor().max(0.0) as i64)
}

fn ripple_clip_around_swap(tl: &EdjTimeline, item: &EdjItem, a: i64, b: i64, c: i64, d: i64) -> EdjItem {
    let mut out = item.clone();
    let e = out.end();
    if out.rec >= b {
        out.rec += d;
    } else if e <= a {
        // untouched
    } else if out.rec <= a && e >= b {
        let cap = total_room_for_bed(tl, &out).map(|r| out.len.max(r));
        let grown = out.len + d;
        out.len = match cap {
            Some(max_len) => grown.min(max_len).max(1),
            None => grown.max(1),
        };
    } else if out.rec < a {
        if d < 0 && e > c {
            out.len = (c - out.rec).max(1);
        }
    } else if e > b || (d < 0 && out.rec >= c) {
        out.rec = (out.rec + d).max(a);
    } else if d < 0 && e > c {
        out.len = (c - out.rec).max(1);
    }
    out
}

/// Deterministic unique tag for replacement link IDs within `tl`.
fn unique_swap_tag(tl: &EdjTimeline, line: &str, to: &TakeCut) -> String {
    let base = format!("t{}", to.first);
    let exists = |tag: &str| {
        let prefix = format!("{line}.{tag}.");
        tl.tracks.values().any(|tr| {
            tr.items
                .iter()
                .any(|i| i.link.as_ref().is_some_and(|l| l.as_canonical_string().starts_with(&prefix)))
        })
    };
    if !exists(&base) {
        return base;
    }
    let mut n = 1u32;
    loop {
        let cand = format!("{base}_{n}");
        if !exists(&cand) {
            return cand;
        }
        n += 1;
    }
}

/// Ripple-replace `line` on `tl` with take `to` (`editor-takes.ts` `swapTake`).
pub fn swap_take(
    tl: &EdjTimeline,
    line: &str,
    lines: &[String],
    to: &TakeCut,
    source: Option<&EdjSource>,
) -> Result<EdjTimeline, TakeError> {
    let fps = tl.fps();
    let lp = validate_line_for_swap(tl, line, lines)?;
    let (a, b) = lp.pic_bounds;

    let mut sources = tl.sources.clone();
    if !sources.contains_key(&to.src) {
        let src = source.ok_or_else(|| TakeError::Message("This take's recording isn't in the edit's footage".to_string()))?;
        sources.insert(to.src.clone(), src.clone());
    }
    let sfps = sources
        .get(&to.src)
        .and_then(|s| s.fps)
        .filter(|f| f.is_finite() && *f > 0.0)
        .unwrap_or(fps);

    let parts: Vec<(f64, i64)> = to
        .cut
        .iter()
        .map(|&[x, y]| (x, (((y - x) * fps) / sfps).round() as i64))
        .filter(|&(_, len)| len > 0)
        .collect();
    if parts.is_empty() {
        return Err(TakeError::Message(format!("Take {}: nothing of it is left once cut", to.first)));
    }

    let total_new_len: i64 = parts.iter().map(|&(_, l)| l).sum();
    let d = total_new_len - (b - a);

    let look = if lp.pic_template.src == to.src {
        bare_template(&lp.pic_template)
    } else {
        strip_framing(bare_template(&lp.pic_template))
    };
    let voice_base = bare_template(&lp.voice_template);

    let tag = unique_swap_tag(tl, line, to);
    let mut new_pics = Vec::with_capacity(parts.len());
    let mut new_voices = Vec::with_capacity(parts.len());
    let mut rec = a;
    for (k, &(x, len)) in parts.iter().enumerate() {
        let link = Some(EdjLink::Str(format!("{line}.{tag}.{k}")));
        let mut p = look.clone();
        p.src = to.src.clone();
        p.rec = rec;
        p.len = len;
        p.in_frame = x;
        p.link = link.clone();
        new_pics.push(p);

        let mut v = voice_base.clone();
        v.src = to.src.clone();
        v.rec = rec;
        v.len = len;
        v.in_frame = x;
        v.link = link;
        new_voices.push(v);

        rec += len;
    }

    copy_end_fades_and_trans(&lp.pics, &mut new_pics);
    copy_end_fades_and_trans(&lp.voices, &mut new_voices);

    let mut made: BTreeMap<String, Vec<EdjItem>> = BTreeMap::new();
    made.insert(lp.pic_track, new_pics);
    made.insert(lp.voice_track, new_voices);

    let c = b + d.min(0);
    let in_line = |i: &EdjItem| i.rec >= lp.span.0 && i.rec < lp.span.1;
    let is_mine = |tid: &str, i: &EdjItem| -> bool {
        if tid == "V1" {
            in_line(i)
        } else {
            !is_video_track(tid) && i.link.as_ref().is_some_and(|l| lp.links.contains(&l.as_canonical_string()))
        }
    };

    let mut tracks = BTreeMap::new();
    for (tid, tr) in &tl.tracks {
        if tr.is_locked() {
            tracks.insert(tid.clone(), tr.clone());
            continue;
        }
        let mut sorted: Vec<&EdjItem> = tr.items.iter().filter(|i| !is_mine(tid, i)).collect();
        sorted.sort_by_key(|i| i.rec);
        let mut items: Vec<EdjItem> = Vec::with_capacity(sorted.len());
        let mut prev_end: i64 = 0;
        for i in sorted {
            let mut out = ripple_clip_around_swap(tl, i, a, b, c, d);
            if d < 0 && i.rec >= c && i.rec < b {
                let shifted_rec = out.rec;
                let new_rec = shifted_rec.max(prev_end);
                if i.end() <= b {
                    if new_rec >= c {
                        continue;
                    }
                    let trim = new_rec - shifted_rec;
                    let max_len = c - new_rec;
                    let new_len = (out.len - trim).min(max_len);
                    if new_len <= 0 {
                        continue;
                    }
                    out.in_frame += trim as f64 * tl.rate_of(i);
                    out.rec = new_rec;
                    out.len = new_len;
                } else {
                    let trim = new_rec - shifted_rec;
                    if trim >= out.len {
                        continue;
                    }
                    out.in_frame += trim as f64 * tl.rate_of(i);
                    out.rec = new_rec;
                    out.len -= trim;
                }
            }
            prev_end = prev_end.max(out.end());
            items.push(out);
        }
        if let Some(added) = made.remove(tid) {
            items.extend(added);
        }
        items.sort_by_key(|i| i.rec);
        let mut next_tr = tr.clone();
        next_tr.items = items;
        tracks.insert(tid.clone(), next_tr);
    }

    let markers: Vec<EdjMarker> = tl
        .markers
        .iter()
        .map(|m| {
            let mut nm = m.clone();
            if nm.frame >= c {
                nm.frame = (nm.frame + d).max(c);
            }
            nm
        })
        .collect();

    let mut out = tl.clone();
    out.sources = sources;
    out.tracks = tracks;
    out.markers = markers;
    out.ensure_keys();
    out.fix_trans();
    Ok(out)
}

/// Ripple-trim the tail edge of clip `key` (and its linked clips ending at the same frame) by
/// `delta_frames` (e.g., `+1` or `-1` frame). Shifts all subsequent unlocked clips and markers.
pub fn ripple_tail_trim(tl: &EdjTimeline, key: &str, delta_frames: i64) -> Result<EdjTimeline, TakeError> {
    if delta_frames == 0 {
        return Ok(tl.clone());
    }
    let (_, hit_item) = tl
        .find_by_key(key)
        .ok_or_else(|| TakeError::Message(format!("Clip {key} not found")))?;
    let at = hit_item.end();

    let group: Vec<String> = tl
        .with_linked(&[key.to_string()])
        .into_iter()
        .filter(|k| tl.find_by_key(k).is_some_and(|(_, i)| i.end() == at))
        .collect();

    for k in &group {
        if let Some((tid, _)) = tl.find_by_key(k)
            && tl.tracks.get(tid).is_some_and(crate::edj::EdjTrack::is_locked)
        {
            return Err(TakeError::Message(format!("Track {tid} is locked")));
        }
    }

    let mut d = delta_frames;
    for k in &group {
        if let Some((_, it)) = tl.find_by_key(k) {
            d = d.max(1 - it.len);
            let (_, after) = tl.room_of(it);
            if let Some(max_after) = after {
                d = d.min(max_after);
            }
        }
    }
    if d == 0 {
        return Ok(tl.clone());
    }

    let skip: BTreeSet<String> = group.iter().cloned().collect();
    let mut out = tl.clone();
    let shift = apply_ripple(&mut out, at, d, &skip);
    if shift == 0 {
        return Ok(tl.clone());
    }
    d = shift;

    for tr in out.tracks.values_mut() {
        for it in &mut tr.items {
            if it.handle.as_ref().is_some_and(|h| skip.contains(h)) {
                it.len += d;
            }
        }
        tr.items.sort_by_key(|i| i.rec);
    }
    out.fix_trans();
    Ok(out)
}

fn apply_ripple(tl: &mut EdjTimeline, at: i64, mut d: i64, skip: &BTreeSet<String>) -> i64 {
    if d < 0 {
        for tr in tl.tracks.values().filter(|t| !t.is_locked()) {
            let before_max = tr
                .items
                .iter()
                .filter(|i| !i.handle.as_ref().is_some_and(|h| skip.contains(h)) && i.rec < at)
                .map(EdjItem::end)
                .max()
                .unwrap_or(0);
            let later_min = tr
                .items
                .iter()
                .filter(|i| !i.handle.as_ref().is_some_and(|h| skip.contains(h)) && i.rec >= at)
                .map(|i| i.rec)
                .min();
            if let Some(lm) = later_min {
                d = d.max((before_max - at).min(0));
                d = d.max((-at.min(lm)).min(0));
            } else {
                d = d.max((-at).min(0));
            }
        }
    }
    if d == 0 {
        return 0;
    }
    for tr in tl.tracks.values_mut().filter(|t| !t.is_locked()) {
        for it in &mut tr.items {
            if !it.handle.as_ref().is_some_and(|h| skip.contains(h)) && it.rec >= at {
                it.rec += d;
            }
        }
    }
    let cut = at + d.min(0);
    for m in &mut tl.markers {
        if m.frame >= cut {
            m.frame = (m.frame + d).max(cut);
        }
    }
    d
}

/// Find the next script line after `current_line` (in marker frame order) and its first V1 clip.
pub fn next_line_clip(tl: &EdjTimeline, current_line: &str, lines: &[String]) -> Option<(String, ClipHit)> {
    let marks = line_marks(tl, lines);
    let idx = marks.iter().position(|m| m.name == current_line)?;
    let next_mark = marks.get(idx + 1)?;
    let next_name = next_mark.name.clone();
    let (start, end) = line_span(tl, &next_name, lines)?;
    let v1 = tl.tracks.get("V1")?;
    let mut candidates: Vec<&EdjItem> = v1.items.iter().filter(|i| i.rec >= start && i.rec < end).collect();
    candidates.sort_by_key(|i| i.rec);
    let first = candidates.first()?;
    let key = first
        .handle
        .clone()
        .unwrap_or_else(|| format!("{}:{}", first.src, first.rec));
    Some((
        next_name,
        ClipHit {
            key,
            track: "V1".to_string(),
            item: (*first).clone(),
        },
    ))
}
