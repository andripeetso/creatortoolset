//! Faithful Rust port of `apps/captions/src/lib/nle/relink.ts` for hot-relinking local pre-ingest
//! clips inside the native editor once ingested into the Media Library.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::edj::{EdjItem, EdjKey, EdjSource, EdjTimeline, KeyProp};

/// Prefix used for local pre-ingest source keys (`local-media.ts` `LOCAL_PREFIX`).
pub const LOCAL_PREFIX: &str = "local_";

/// Summary of one local source's usage on a timeline (`relink.ts` `LocalUsage`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct LocalUsage {
    pub key: String,
    pub name: String,
    pub file_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_path: Option<String>,
    pub size: u64,
    pub media_kind: String,
    pub uses: usize,
    pub tracks: Vec<String>,
    pub seconds: f64,
}

/// Partitioned summary of local sources currently present on a timeline.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct LocalSourcesSummary {
    pub used: Vec<LocalUsage>,
    pub unused: Vec<LocalUsage>,
    pub all: Vec<LocalUsage>,
}

/// Reference statistics for one source key across all tracks.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SourceRefStats {
    pub uses: usize,
    pub tracks: BTreeSet<String>,
}

/// True when a source key/metadata represents a local pre-ingest file (`local-media.ts` `isLocalKey`).
pub fn is_local_key(key: &str, source: Option<&EdjSource>) -> bool {
    source.is_some_and(|s| s.local == Some(true)) || key.starts_with(LOCAL_PREFIX)
}

/// Strip directory prefix and last extension from a file name (`local-media.ts` `stripExtension`).
pub fn strip_extension(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or(name);
    match base.rfind('.') {
        Some(idx) if idx > 0 => base[..idx].to_string(),
        _ => base.to_string(),
    }
}

/// Collect every source key referenced by any track item (including shot-list `under` and `split`).
pub fn referenced_sources(tl: &EdjTimeline) -> BTreeMap<String, SourceRefStats> {
    let mut map: BTreeMap<String, SourceRefStats> = BTreeMap::new();
    let mut bump = |src: &str, track: &str| {
        let entry = map.entry(src.to_string()).or_default();
        entry.uses += 1;
        entry.tracks.insert(track.to_string());
    };
    for (tid, tr) in &tl.tracks {
        for it in &tr.items {
            bump(&it.src, tid);
            if let Some(under_src) = it.extra.get("under").and_then(|u| u.get("src")).and_then(Value::as_str) {
                bump(under_src, tid);
            }
            if let Some(split) = it.extra.get("split").and_then(Value::as_array) {
                for s in split {
                    if let Some(split_src) = s.get("src").and_then(Value::as_str) {
                        bump(split_src, tid);
                    }
                }
            }
        }
    }
    map
}

/// Summarize all local (unprocessed) sources in `tl`, separated into `used` vs `unused` (`relink.ts` `localSourcesSummary`).
pub fn local_sources_summary(tl: &EdjTimeline) -> LocalSourcesSummary {
    let refs = referenced_sources(tl);
    let mut used = Vec::new();
    let mut unused = Vec::new();
    let tl_fps = tl.fps();

    for (key, src) in &tl.sources {
        if !is_local_key(key, Some(src)) {
            continue;
        }
        let r = refs.get(key);
        let file_name = src
            .path
            .as_deref()
            .or(src.name.as_deref())
            .unwrap_or(key)
            .to_string();
        let fps = src.fps.filter(|f| f.is_finite() && *f > 0.0).unwrap_or(tl_fps);
        let dur = src.dur.unwrap_or(0);
        let w = src.w.unwrap_or(0);
        let media_kind = match src.media_kind.as_deref() {
            Some(k @ ("image" | "audio" | "video")) => k.to_string(),
            _ if dur == 0 && w > 0 => "image".to_string(),
            _ if w == 0 => "audio".to_string(),
            _ => "video".to_string(),
        };
        let name = src
            .name
            .as_deref()
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| strip_extension(&file_name));
        let usage = LocalUsage {
            key: key.clone(),
            name,
            file_name,
            local_path: src.local_path.as_deref().filter(|s| !s.is_empty()).map(str::to_string),
            size: src.local_size.unwrap_or(0),
            media_kind,
            uses: r.map(|x| x.uses).unwrap_or(0),
            tracks: r.map(|x| x.tracks.iter().cloned().collect()).unwrap_or_default(),
            seconds: if dur > 0 { dur as f64 / fps } else { 0.0 },
        };
        if usage.uses > 0 {
            used.push(usage);
        } else {
            unused.push(usage);
        }
    }

    let mut all = used.clone();
    all.extend(unused.iter().cloned());
    LocalSourcesSummary { used, unused, all }
}

fn scale_frame(f: f64, old_fps: f64, new_fps: f64, same_fps: bool) -> f64 {
    if same_fps {
        f
    } else {
        ((f / old_fps) * new_fps).round().max(0.0)
    }
}

fn rescale_keys(
    keys: &BTreeMap<KeyProp, Vec<EdjKey>>,
    old_fps: f64,
    new_fps: f64,
    same_fps: bool,
) -> BTreeMap<KeyProp, Vec<EdjKey>> {
    if same_fps {
        return keys.clone();
    }
    let mut out = BTreeMap::new();
    for (&prop, list) in keys {
        let mut seen: BTreeMap<i64, EdjKey> = BTreeMap::new();
        for EdjKey(kf, val, ease) in list {
            let nf = scale_frame(*kf, old_fps, new_fps, false);
            seen.insert(nf.round() as i64, EdjKey(nf, *val, *ease));
        }
        let mut sorted: Vec<EdjKey> = seen.into_values().collect();
        sorted.sort_by(|a, b| a.0.total_cmp(&b.0));
        out.insert(prop, sorted);
    }
    out
}

struct RelinkParams<'a> {
    old_key: &'a str,
    new_key: &'a str,
    tl_fps: f64,
    old_fps: f64,
    new_fps: f64,
    same_fps: bool,
    max_dur: i64,
}

fn rewrite_item_for_relink(it: &EdjItem, p: &RelinkParams<'_>) -> EdjItem {
    let mut next = it.clone();

    if next.src == p.old_key {
        let mut next_in = scale_frame(next.in_frame, p.old_fps, p.new_fps, p.same_fps);
        let mut next_len = next.len;
        if p.max_dur > 0 && next.freeze != Some(true) {
            let speed = next.speed.filter(|s| s.is_finite() && *s > 0.0).unwrap_or(1.0);
            let need_one = (((p.new_fps * speed) / p.tl_fps) - 1e-6).ceil().max(1.0);
            let max_dur_f = p.max_dur as f64;
            if next_in > max_dur_f - need_one {
                next_in = (max_dur_f - need_one).max(0.0);
            }
            let avail_src = (max_dur_f - next_in).max(1.0);
            let max_tl_len = (((avail_src * p.tl_fps) / (p.new_fps * speed)) + 1e-6).floor().max(1.0) as i64;
            if next_len > max_tl_len {
                next_len = max_tl_len;
            }
        }
        if let Some(fi) = next.fade_in {
            next.fade_in = Some(fi.min(next_len));
        }
        if let Some(fo) = next.fade_out {
            next.fade_out = Some(fo.min((next_len - next.fade_in.unwrap_or(0)).max(0)));
        }
        next.src = p.new_key.to_string();
        next.in_frame = next_in;
        next.len = next_len;
        if let Some(keys) = &next.keys {
            next.keys = Some(rescale_keys(keys, p.old_fps, p.new_fps, p.same_fps));
        }
    }

    if let Some(Value::Object(under)) = next.extra.get_mut("under")
        && under.get("src").and_then(Value::as_str) == Some(p.old_key)
    {
        under.insert("src".to_string(), Value::String(p.new_key.to_string()));
        if let Some(in_f) = under.get("in").and_then(Value::as_f64) {
            let scaled = scale_frame(in_f, p.old_fps, p.new_fps, p.same_fps);
            under.insert("in".to_string(), frame_json_value(scaled));
        }
    }

    if let Some(Value::Array(split)) = next.extra.get_mut("split") {
        for entry in split.iter_mut() {
            if let Value::Object(obj) = entry
                && obj.get("src").and_then(Value::as_str) == Some(p.old_key)
            {
                obj.insert("src".to_string(), Value::String(p.new_key.to_string()));
                if let Some(in_f) = obj.get("in").and_then(Value::as_f64) {
                    let scaled = scale_frame(in_f, p.old_fps, p.new_fps, p.same_fps);
                    obj.insert("in".to_string(), frame_json_value(scaled));
                }
            }
        }
    }

    next
}

fn frame_json_value(f: f64) -> Value {
    if f.is_finite() && (f - f.round()).abs() < 1e-9 {
        Value::from(f.round() as i64)
    } else {
        Value::from(f)
    }
}

fn merge_relinked_source(old_src: &EdjSource, existing_target: Option<&EdjSource>, server_source: &EdjSource, new_key: &str) -> EdjSource {
    let mut merged = old_src.clone();
    if let Some(existing) = existing_target {
        overlay_source(&mut merged, existing);
    }
    overlay_source(&mut merged, server_source);

    merged.version_id = Some(server_source.version_id.clone().unwrap_or_else(|| new_key.to_string()));
    if let Some(name) = &server_source.name {
        merged.path = Some(name.clone());
    }
    merged.local = None;
    merged.local_path = None;
    merged.local_size = None;
    merged.file = None;
    if server_source.media_kind.is_none() {
        merged.media_kind = None;
    }
    merged
}

fn overlay_source(dst: &mut EdjSource, src: &EdjSource) {
    if src.path.is_some() { dst.path = src.path.clone(); }
    if src.version_id.is_some() { dst.version_id = src.version_id.clone(); }
    if src.name.is_some() { dst.name = src.name.clone(); }
    if src.fps.is_some() { dst.fps = src.fps; }
    if src.tc.is_some() { dst.tc = src.tc; }
    if src.drop.is_some() { dst.drop = src.drop; }
    if src.dur.is_some() { dst.dur = src.dur; }
    if src.w.is_some() { dst.w = src.w; }
    if src.h.is_some() { dst.h = src.h; }
    if src.file.is_some() { dst.file = src.file.clone(); }
    if src.kind.is_some() { dst.kind = src.kind.clone(); }
    if src.design.is_some() { dst.design = src.design.clone(); }
    if src.frame.is_some() { dst.frame = src.frame.clone(); }
    if src.camera.is_some() { dst.camera = src.camera.clone(); }
    if src.media_kind.is_some() { dst.media_kind = src.media_kind.clone(); }
    for (k, v) in &src.extra {
        dst.extra.insert(k.clone(), v.clone());
    }
}

/// Pure immutable relink: replaces a local source `old_key` with its ingested Media Library
/// `new_key` and `server_source`, rescaling `in` points and keyframes if fps changed, rewriting
/// `under`/`split`/`captions.from`, stripping local-only fields, and clamping transitions (`relink.ts` `relinkTimelineSource`).
pub fn relink_timeline_source(
    tl: &EdjTimeline,
    old_key: &str,
    new_key: &str,
    server_source: &EdjSource,
) -> EdjTimeline {
    let Some(old_src) = tl.sources.get(old_key) else {
        return tl.clone();
    };
    let tl_fps = tl.fps();
    let old_fps = old_src.fps.filter(|f| f.is_finite() && *f > 0.0).unwrap_or(tl_fps);
    let new_fps = server_source.fps.filter(|f| f.is_finite() && *f > 0.0).unwrap_or(old_fps);
    let same_fps = (old_fps - new_fps).abs() < 1e-3;
    let is_still = server_source.is_still();
    let max_dur = if !is_still { server_source.dur.filter(|&d| d > 0).unwrap_or(0) } else { 0 };

    let params = RelinkParams { old_key, new_key, tl_fps, old_fps, new_fps, same_fps, max_dur };

    let mut out = tl.clone();
    for tr in out.tracks.values_mut() {
        tr.items = tr.items.iter().map(|it| rewrite_item_for_relink(it, &params)).collect();
    }

    let merged = merge_relinked_source(old_src, tl.sources.get(new_key), server_source, new_key);
    out.sources.remove(old_key);
    out.sources.insert(new_key.to_string(), merged);

    if let Some(captions) = &mut out.captions {
        for entry in &mut captions.from {
            if entry.2 == old_key {
                entry.2 = new_key.to_string();
                entry.3 = scale_frame(entry.3, old_fps, new_fps, same_fps);
            }
        }
    }

    out.fix_trans();
    out
}

/// Remove any source keys from `keys` that are NOT referenced on any track (`relink.ts` `removeUnusedSources`).
pub fn remove_unused_sources(tl: &EdjTimeline, keys: &[String]) -> EdjTimeline {
    if keys.is_empty() {
        return tl.clone();
    }
    let refs = referenced_sources(tl);
    let to_drop: Vec<&String> = keys
        .iter()
        .filter(|k| tl.sources.contains_key(*k) && !refs.contains_key(*k))
        .collect();
    if to_drop.is_empty() {
        return tl.clone();
    }
    let mut out = tl.clone();
    for k in to_drop {
        out.sources.remove(k);
    }
    out
}
