//! Creator Toolset AI Chat NLE bridge (`nle_state` and `nle_run`).
//!
//! Faithful Rust port of `apps/captions/src/lib/nle/commands.ts`, `inspector-commands.ts`,
//! `model.ts`, `keyframes.ts`, `trans.ts`, and `loudness.ts` so the AI Chat tool loop operates
//! atomically against stable pre-batch `"V1:1"` clip refs inside the native editor.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::edj::{
    EdjCamera, EdjItem, EdjKey, EdjLink, EdjMarker, EdjTimeline, EdjTrack, EdjTransition, KeyEase, KeyProp, MARKER_COLORS, TransAlign, TransType,
    is_video_track, room_at_in_slice, round3, track_number, trans_max_len,
};

/// Single or multiple clip refs (`"V1:1"` or `["V1:1", "V1:2"]`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum RefSpec {
    One(String),
    Many(Vec<String>),
}

impl RefSpec {
    pub fn as_vec(&self) -> Vec<String> {
        match self {
            RefSpec::One(s) => vec![s.clone()],
            RefSpec::Many(v) => v.clone(),
        }
    }
}

/// One command in an `nle_run` batch (`commands.ts` `NleRun`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct NleRunCommand {
    pub id: String,
    #[serde(default)]
    pub params: BTreeMap<String, Value>,
    #[serde(default, skip_serializing_if = "Option::is_none", rename = "ref")]
    pub clip_ref: Option<RefSpec>,
}

/// Optional audio analysis context supplied by the host for `normalize` and `lowerUnderVoice`.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct NleAudioContext {
    /// Measured 400 ms BS.1770-4 block energies (10 blocks/sec) keyed by `edj.sources` key.
    #[serde(default)]
    pub measured_blocks: BTreeMap<String, Vec<f64>>,
    /// Pre-computed integrated loudness (LUFS) per `edj.sources` key, used if `measured_blocks` has no entry.
    #[serde(default)]
    pub source_lufs: BTreeMap<String, f64>,
    /// Spoken timeline frame spans `[start, end)` on A1; if empty, `lowerUnderVoice` falls back to enabled A1 clip extents.
    #[serde(default)]
    pub speech_spans: Vec<(f64, f64)>,
}

/// Result of an atomic `run_commands` batch.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct NleRunOutcome {
    pub edj: EdjTimeline,
    pub playhead_frame: i64,
    pub in_frame: Option<i64>,
    pub out_frame: Option<i64>,
    pub selected_keys: Vec<String>,
    pub label: String,
    pub state: Value,
}

// -------------------------------------------------------------------------------------------------
// nle_state (`commands.ts` `stateView`)
// -------------------------------------------------------------------------------------------------

/// Serialize the timeline state in the exact JSON shape expected by Creator Toolset AI Chat (`nle_state`).
pub fn state_view(
    edj: &EdjTimeline,
    playhead_frame: i64,
    in_frame: Option<i64>,
    out_frame: Option<i64>,
    selected_keys: &[String],
) -> Value {
    let fps = edj.fps();
    let sec = |f: i64| round3(f as f64 / fps);

    let mut key_to_ref: BTreeMap<String, String> = BTreeMap::new();
    let mut tracks_map = Map::new();

    for (tid, tr) in &edj.tracks {
        let mut items: Vec<&EdjItem> = tr.items.iter().collect();
        items.sort_by_key(|i| i.rec);

        let mut clips = Vec::with_capacity(items.len());
        for (idx, it) in items.iter().enumerate() {
            let clip_ref = format!("{tid}:{}", idx + 1);
            if let Some(k) = &it.handle {
                key_to_ref.insert(k.clone(), clip_ref.clone());
            }
            let src_raw = edj
                .sources
                .get(&it.src)
                .and_then(|s| s.path.as_deref())
                .unwrap_or(&it.src);
            let src_name = src_raw.rsplit('/').next().unwrap_or(src_raw);

            let mut obj = Map::new();
            obj.insert("ref".to_string(), Value::String(clip_ref));
            obj.insert("rec".to_string(), json!(sec(it.rec)));
            obj.insert("len".to_string(), json!(sec(it.len)));
            if let Some(name) = it.extra.get("name").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                obj.insert("name".to_string(), Value::String(name.to_string()));
            }
            obj.insert("src".to_string(), Value::String(src_name.to_string()));
            if it.enabled == Some(false) {
                obj.insert("off".to_string(), Value::Bool(true));
            }
            if let Some(link) = &it.link {
                obj.insert("link".to_string(), Value::String(link.as_canonical_string()));
            }
            clips.push(Value::Object(obj));
        }

        let mut tr_obj = Map::new();
        if let Some(name) = tr.name.as_deref().filter(|s| !s.is_empty()) {
            tr_obj.insert("name".to_string(), Value::String(name.to_string()));
        }
        if tr.is_locked() {
            tr_obj.insert("locked".to_string(), Value::Bool(true));
        }
        tr_obj.insert("clips".to_string(), Value::Array(clips));
        tracks_map.insert(tid.clone(), Value::Object(tr_obj));
    }

    let selection: Vec<Value> = selected_keys
        .iter()
        .filter_map(|k| key_to_ref.get(k).cloned())
        .map(Value::String)
        .collect();

    json!({
        "fps": fps,
        "length": sec(edj.length_frames()),
        "playhead": sec(playhead_frame),
        "in": in_frame.map(sec),
        "out": out_frame.map(sec),
        "selection": selection,
        "tracks": Value::Object(tracks_map),
    })
}

/// Resolve `"V2:3"` (1-based index in `rec`-sorted track order) to the clip's `_k` handle (`commands.ts` `clipOfRef`).
pub fn clip_of_ref(tl: &EdjTimeline, clip_ref: &str) -> Option<String> {
    let trimmed = clip_ref.trim();
    let (track_id, idx_str) = trimmed.split_once(':')?;
    if !(track_id.starts_with('V') || track_id.starts_with('A'))
        || track_id.len() < 2
        || !track_id[1..].bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let idx = idx_str.parse::<usize>().ok()?.checked_sub(1)?;
    let tr = tl.tracks.get(track_id)?;
    let mut items: Vec<&EdjItem> = tr.items.iter().collect();
    items.sort_by_key(|i| i.rec);
    items.get(idx)?.handle.clone()
}

// -------------------------------------------------------------------------------------------------
// Atomic nle_run executor
// -------------------------------------------------------------------------------------------------

struct RunState {
    tl: EdjTimeline,
    playhead: i64,
    in_frame: Option<i64>,
    out_frame: Option<i64>,
    sel: Vec<String>,
    clipboard: Vec<(String, EdjItem)>,
    audio_ctx: NleAudioContext,
}

/// Execute Creator Toolset AI Chat commands atomically against stable pre-batch `"V1:1"` refs.
pub fn run_commands(
    edj: &EdjTimeline,
    playhead_frame: i64,
    selected_keys: &[String],
    commands: &[NleRunCommand],
) -> Result<NleRunOutcome, String> {
    run_commands_with_context(edj, playhead_frame, None, None, selected_keys, commands, &NleAudioContext::default())
}

/// Execute AI Chat commands with explicit In/Out marks and optional audio loudness/speech context.
pub fn run_commands_with_context(
    edj: &EdjTimeline,
    playhead_frame: i64,
    in_frame: Option<i64>,
    out_frame: Option<i64>,
    selected_keys: &[String],
    commands: &[NleRunCommand],
    audio_ctx: &NleAudioContext,
) -> Result<NleRunOutcome, String> {
    let mut start_tl = edj.clone();
    start_tl.ensure_keys();

    let mut state = RunState {
        tl: start_tl.clone(),
        playhead: playhead_frame.max(0),
        in_frame,
        out_frame,
        sel: selected_keys.iter().filter(|k| start_tl.find_by_key(k).is_some()).cloned().collect(),
        clipboard: Vec::new(),
        audio_ctx: audio_ctx.clone(),
    };

    for (idx, cmd) in commands.iter().enumerate() {
        let prefix = |why: &str| format!("Command {} ({}): {why}", idx + 1, cmd.id);
        if let Some(ref_spec) = &cmd.clip_ref {
            let refs = ref_spec.as_vec();
            let mut resolved = Vec::with_capacity(refs.len());
            for r in &refs {
                let key = clip_of_ref(&start_tl, r).ok_or_else(|| prefix(&format!("no clip {r}")))?;
                if state.tl.find_by_key(&key).is_some() {
                    resolved.push(key);
                }
            }
            state.sel = resolved;
        }
        dispatch_command(&mut state, cmd).map_err(|why| prefix(&why))?;
    }

    state.sel.retain(|k| state.tl.find_by_key(k).is_some());
    let ids: Vec<&str> = commands.iter().map(|c| c.id.as_str()).collect();
    let label = format!("chat: {}", ids.join(", "));
    let view = state_view(&state.tl, state.playhead, state.in_frame, state.out_frame, &state.sel);

    Ok(NleRunOutcome {
        edj: state.tl,
        playhead_frame: state.playhead,
        in_frame: state.in_frame,
        out_frame: state.out_frame,
        selected_keys: state.sel,
        label,
        state: view,
    })
}

fn dispatch_command(s: &mut RunState, cmd: &NleRunCommand) -> Result<(), String> {
    match cmd.id.as_str() {
        "seek" | "select" | "deselect" | "selectAll" | "selectForward" | "selectBack" | "frameBack" | "frameOn" | "secondBack" | "secondOn"
        | "prevEdit" | "nextEdit" | "start" | "end" | "markIn" | "markOut" | "clearMarks" | "clearIn" | "clearOut" => {
            exec_nav_select_mark(s, cmd)
        }
        "split" | "delete" | "rippleDelete" | "rippleStart" | "rippleEnd" | "closeGap" | "move" | "setLength" | "enable" | "freezeFrame"
        | "nudgeBack" | "nudgeOn" | "nudgeBack5" | "nudgeOn5" | "lock" | "copy" | "cut" | "paste" | "duplicate" => {
            exec_timeline_edit(s, cmd)
        }
        "addMarker" | "editMarker" | "deleteMarker" | "prevMarker" | "nextMarker" => exec_marker_cmd(s, cmd),
        "addDissolve" | "addDipToBlack" | "addDipToWhite" | "transition" => exec_transition_cmd(s, cmd),
        "key" | "deleteKey" | "prevKey" | "nextKey" | "camera" | "burnCaptions" => exec_inspector_cmd(s, cmd),
        "normalize" | "lowerUnderVoice" => exec_audio_cmd(s, cmd),
        _ => Err("not a command here".to_string()),
    }
}

// -------------------------------------------------------------------------------------------------
// Parameter extraction helpers
// -------------------------------------------------------------------------------------------------

fn req_num(params: &BTreeMap<String, Value>, key: &str) -> Result<f64, String> {
    let v = params.get(key).ok_or_else(|| format!("needs {key}"))?;
    v.as_f64().filter(|n| n.is_finite()).ok_or_else(|| format!("{key} is a number"))
}

fn opt_num(params: &BTreeMap<String, Value>, key: &str) -> Result<Option<f64>, String> {
    let Some(v) = params.get(key) else { return Ok(None) };
    v.as_f64()
        .filter(|n| n.is_finite())
        .map(Some)
        .ok_or_else(|| format!("{key} is a number"))
}

fn req_str<'a>(params: &'a BTreeMap<String, Value>, key: &str) -> Result<&'a str, String> {
    let v = params.get(key).ok_or_else(|| format!("needs {key}"))?;
    v.as_str().ok_or_else(|| format!("{key} is text"))
}

fn opt_str<'a>(params: &'a BTreeMap<String, Value>, key: &str) -> Result<Option<&'a str>, String> {
    let Some(v) = params.get(key) else { return Ok(None) };
    v.as_str().map(Some).ok_or_else(|| format!("{key} is text"))
}

fn frames_from_params(s: &RunState, params: &BTreeMap<String, Value>) -> Result<i64, String> {
    if let Some(f) = opt_num(params, "frames")? {
        return Ok(f.round() as i64);
    }
    if let Some(secs) = opt_num(params, "seconds")? {
        return Ok((secs * s.tl.fps()).round() as i64);
    }
    Err("give frames or seconds".to_string())
}

fn require_picked(s: &RunState) -> Result<(), String> {
    if s.sel.is_empty() {
        return Err("nothing to do it on: pick clips with ref".to_string());
    }
    Ok(())
}

// -------------------------------------------------------------------------------------------------
// Navigation, selection & marks
// -------------------------------------------------------------------------------------------------

fn exec_nav_select_mark(s: &mut RunState, cmd: &NleRunCommand) -> Result<(), String> {
    let fps = s.tl.fps();
    match cmd.id.as_str() {
        "seek" => {
            let secs = req_num(&cmd.params, "seconds")?;
            s.playhead = (secs * fps).round().max(0.0) as i64;
        }
        "select" => {}
        "deselect" => s.sel.clear(),
        "selectAll" => {
            s.sel = s
                .tl
                .tracks
                .values()
                .flat_map(|t| t.items.iter().filter_map(|i| i.handle.clone()))
                .collect();
        }
        "selectForward" => {
            s.sel = clips_from(&s.tl, s.playhead, true);
        }
        "selectBack" => {
            s.sel = clips_from(&s.tl, s.playhead, false);
        }
        "frameBack" => s.playhead = (s.playhead - 1).max(0),
        "frameOn" => s.playhead += 1,
        "secondBack" => s.playhead = (s.playhead - fps.round() as i64).max(0),
        "secondOn" => s.playhead += fps.round() as i64,
        "prevEdit" => {
            if let Some(e) = edit_points(&s.tl).into_iter().rfind(|&x| x < s.playhead) {
                s.playhead = e;
            }
        }
        "nextEdit" => {
            if let Some(e) = edit_points(&s.tl).into_iter().find(|&x| x > s.playhead) {
                s.playhead = e;
            }
        }
        "start" => s.playhead = 0,
        "end" => s.playhead = (s.tl.length_frames() - 1).max(0),
        "markIn" => {
            let f = s.playhead;
            s.in_frame = Some(f);
            if s.out_frame.is_some_and(|o| o < f) {
                s.out_frame = None;
            }
        }
        "markOut" => {
            let f = s.playhead;
            s.out_frame = Some(f);
            if s.in_frame.is_some_and(|i| i > f) {
                s.in_frame = None;
            }
        }
        "clearMarks" => {
            s.in_frame = None;
            s.out_frame = None;
        }
        "clearIn" => s.in_frame = None,
        "clearOut" => s.out_frame = None,
        _ => return Err("unknown navigation command".to_string()),
    }
    Ok(())
}

fn clips_from(tl: &EdjTimeline, f: i64, forward: bool) -> Vec<String> {
    tl.tracks
        .values()
        .filter(|t| !t.is_locked())
        .flat_map(|t| {
            t.items
                .iter()
                .filter(move |i| if forward { i.end() > f } else { i.rec < f })
                .filter_map(|i| i.handle.clone())
        })
        .collect()
}

fn edit_points(tl: &EdjTimeline) -> Vec<i64> {
    let mut pts: BTreeSet<i64> = BTreeSet::from([0]);
    for tr in tl.tracks.values() {
        for it in &tr.items {
            pts.insert(it.rec);
            pts.insert(it.end());
        }
    }
    pts.into_iter().collect()
}

// -------------------------------------------------------------------------------------------------
// Core timeline editing commands
// -------------------------------------------------------------------------------------------------

fn exec_timeline_edit(s: &mut RunState, cmd: &NleRunCommand) -> Result<(), String> {
    match cmd.id.as_str() {
        "split" => {
            let under: Vec<String> = s
                .sel
                .iter()
                .filter(|k| s.tl.find_by_key(k).is_some_and(|(_, i)| i.rec < s.playhead && s.playhead < i.end()))
                .cloned()
                .collect();
            let keys = if under.is_empty() { None } else { Some(under.as_slice()) };
            s.tl = blade_tl(&s.tl, s.playhead, keys);
        }
        "delete" => exec_delete_or_ripple(s, false)?,
        "rippleDelete" => exec_delete_or_ripple(s, true)?,
        "rippleStart" => {
            let hit_rec = clip_at(&s.tl, s.playhead, &s.sel).map(|(_, i)| i.rec);
            let next = ripple_to_playhead(&s.tl, s.playhead, true, &s.sel);
            if next != s.tl
                && let Some(r) = hit_rec
            {
                s.playhead = r;
            }
            s.tl = next;
        }
        "rippleEnd" => {
            s.tl = ripple_to_playhead(&s.tl, s.playhead, false, &s.sel);
        }
        "closeGap" => exec_close_gap(s, cmd)?,
        "move" => {
            require_picked(s)?;
            let d = frames_from_params(s, &cmd.params)?;
            s.tl = move_clips(&s.tl, &s.sel, d);
        }
        "nudgeBack" => {
            require_picked(s)?;
            s.tl = move_clips(&s.tl, &s.sel, -1);
        }
        "nudgeOn" => {
            require_picked(s)?;
            s.tl = move_clips(&s.tl, &s.sel, 1);
        }
        "nudgeBack5" => {
            require_picked(s)?;
            s.tl = move_clips(&s.tl, &s.sel, -5);
        }
        "nudgeOn5" => {
            require_picked(s)?;
            s.tl = move_clips(&s.tl, &s.sel, 5);
        }
        "setLength" => {
            let secs = req_num(&cmd.params, "seconds")?;
            let f = (secs * s.tl.fps()).round().max(1.0) as i64;
            s.tl = length_to(&s.tl, f);
        }
        "enable" => {
            require_picked(s)?;
            let first_off = s.tl.find_by_key(&s.sel[0]).is_some_and(|(_, i)| i.enabled == Some(false));
            let next_val = if first_off { None } else { Some(false) };
            s.tl = patch_items_enabled(&s.tl, &s.sel, next_val);
        }
        "freezeFrame" => {
            let next = freeze_frame_tl(&s.tl, &s.sel, s.playhead);
            if next == s.tl {
                return Err("nothing to do it on: pick a V1 clip under the playhead".to_string());
            }
            s.tl = next;
        }
        "lock" => {
            let tid = match cmd.params.get("track") {
                Some(Value::Number(n)) => {
                    let f = n.as_f64().ok_or_else(|| "track is a number".to_string())?;
                    format!("V{}", f.round() as i64)
                }
                Some(Value::String(s)) if !s.is_empty() => s.clone(),
                None => return Err("needs track".to_string()),
                _ => return Err("track is a track id or number".to_string()),
            };
            if let Some(tr) = s.tl.tracks.get_mut(&tid) {
                tr.locked = if tr.is_locked() { None } else { Some(true) };
            }
        }
        "copy" => {
            require_picked(s)?;
            s.clipboard = copy_clips(&s.tl, &s.sel);
        }
        "cut" => {
            require_picked(s)?;
            s.clipboard = copy_clips(&s.tl, &s.sel);
            s.tl = remove_clips(&s.tl, &s.sel, false);
        }
        "paste" => {
            if s.clipboard.is_empty() {
                return Err("nothing to do it on: copy first".to_string());
            }
            let (next_tl, keys) = paste_clips(&s.tl, &s.clipboard, s.playhead);
            s.tl = next_tl;
            s.sel = keys;
        }
        "duplicate" => {
            require_picked(s)?;
            let all = s.tl.with_linked(&s.sel);
            let max_end = all
                .iter()
                .filter_map(|k| s.tl.find_by_key(k).map(|(_, i)| i.end()))
                .max()
                .unwrap_or(0);
            let clip_buf = copy_clips(&s.tl, &s.sel);
            let (next_tl, keys) = paste_clips(&s.tl, &clip_buf, max_end);
            s.tl = next_tl;
            s.sel = keys;
        }
        _ => return Err("unknown editing command".to_string()),
    }
    Ok(())
}

fn marked_range(s: &RunState) -> Option<(i64, i64)> {
    let (a, b) = (s.in_frame?, s.out_frame?);
    (b >= a).then_some((a, b + 1))
}

fn exec_delete_or_ripple(s: &mut RunState, ripple: bool) -> Result<(), String> {
    if !s.sel.is_empty() {
        s.tl = remove_clips(&s.tl, &s.sel, ripple);
        return Ok(());
    }
    if let Some((a, b)) = marked_range(s) {
        s.tl = if ripple { extract_range(&s.tl, a, b) } else { lift_range(&s.tl, a, b) };
        return Ok(());
    }
    Err("nothing to do it on: pick clips with ref or set In/Out marks".to_string())
}

fn exec_close_gap(s: &mut RunState, cmd: &NleRunCommand) -> Result<(), String> {
    let track_id = opt_str(&cmd.params, "track")?
        .map(str::to_string)
        .or_else(|| s.sel.first().and_then(|k| s.tl.find_by_key(k).map(|(t, _)| t.to_string())))
        .unwrap_or_else(|| "V1".to_string());
    let (from, to) = gap_at(&s.tl, &track_id, s.playhead).ok_or_else(|| "no gap at playhead".to_string())?;
    if to <= from {
        return Err("no gap at playhead".to_string());
    }
    let mut out = s.tl.clone();
    if ripple_tracks(&mut out, to, from - to, &BTreeSet::new(), false) != 0 {
        out.fix_trans();
        s.tl = out;
    }
    Ok(())
}

fn gap_at(tl: &EdjTimeline, track: &str, f: i64) -> Option<(i64, i64)> {
    let tr = tl.tracks.get(track)?;
    if tr.is_locked() || tr.items.iter().any(|i| i.rec <= f && f < i.end()) {
        return None;
    }
    let next = tr.items.iter().filter(|i| i.rec > f).map(|i| i.rec).min()?;
    let prev = tr.items.iter().filter(|i| i.end() <= f).map(EdjItem::end).max().unwrap_or(0);
    Some((prev, next))
}

fn locked_any(tl: &EdjTimeline, keys: &[String]) -> bool {
    keys.iter()
        .any(|k| tl.find_by_key(k).is_some_and(|(tid, _)| tl.tracks.get(tid).is_some_and(EdjTrack::is_locked)))
}

fn snap_in(tl: &EdjTimeline, item: &EdjItem, raw_in: f64, len: i64) -> f64 {
    let mut f = raw_in.round().max(0.0);
    if item.freeze != Some(true)
        && let Some(src) = tl.sources.get(&item.src)
        && src.media_kind.as_deref() != Some("image")
        && let Some(dur) = src.dur.filter(|&d| d > 0)
    {
        let rate = tl.rate_of(item);
        let need = ((len as f64) * rate - 1e-6).ceil();
        if f + need > dur as f64 && raw_in + (len as f64) * rate <= dur as f64 + 1e-3 {
            f = raw_in.floor().max(0.0);
        }
    }
    f
}

fn cut_item_at(tl: &EdjTimeline, item: &EdjItem, f: i64, new_handle: String) -> (EdjItem, EdjItem) {
    let d = f - item.rec;
    let mut left = item.clone();
    left.len = d;
    left.fade_out = None;

    let mut right = item.clone();
    right.trans = None;
    right.handle = Some(new_handle);
    right.rec = f;
    right.len = item.len - d;
    right.in_frame = snap_in(tl, item, item.in_frame + d as f64 * tl.rate_of(item), right.len);
    right.fade_in = None;
    (left, right)
}

fn clear_range_on_track(tl: &mut EdjTimeline, track: &str, a: i64, b: i64, keep: &BTreeSet<String>) {
    let Some(items) = tl.tracks.get(track).map(|t| t.items.clone()) else { return };
    let mut out = Vec::with_capacity(items.len());
    for it in items {
        let is_kept = it.handle.as_ref().is_some_and(|h| keep.contains(h));
        if is_kept || it.end() <= a || it.rec >= b {
            out.push(it);
            continue;
        }
        if it.rec < a {
            let h = tl.next_handle();
            out.push(cut_item_at(tl, &it, a, h).0);
        }
        if it.end() > b {
            if it.rec < b {
                let h = tl.next_handle();
                out.push(cut_item_at(tl, &it, b, h).1);
            } else {
                out.push(it);
            }
        }
    }
    if let Some(tr) = tl.tracks.get_mut(track) {
        tr.items = out;
    }
}

fn ripple_tracks(tl: &mut EdjTimeline, at: i64, mut d: i64, skip: &BTreeSet<String>, head: bool) -> i64 {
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
                let anchor = if head { lm } else { at };
                d = d.max(before_max - anchor);
                d = d.max(-at.min(lm));
            } else {
                d = d.max(-at);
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
    let cut = if head && d < 0 { at } else { at + d.min(0) };
    for m in &mut tl.markers {
        if m.frame >= cut {
            m.frame = (m.frame + d).max(cut);
        }
    }
    d
}

fn blade_tl(tl: &EdjTimeline, f: i64, keys: Option<&[String]>) -> EdjTimeline {
    let want: Option<BTreeSet<String>> = keys
        .filter(|k| !k.is_empty())
        .map(|k| tl.with_linked(k).into_iter().collect());
    let mut out = tl.clone();
    let mut any = false;
    let tids: Vec<String> = out.tracks.keys().cloned().collect();

    for tid in tids {
        if out.tracks.get(&tid).is_none_or(EdjTrack::is_locked) {
            continue;
        }
        let items = out.tracks.get(&tid).map(|t| t.items.clone()).unwrap_or_default();
        let mut next_items = Vec::with_capacity(items.len());
        for it in items {
            let matches_want = want
                .as_ref()
                .is_none_or(|w| it.handle.as_ref().is_some_and(|h| w.contains(h)));
            if !matches_want || f <= it.rec || f >= it.end() {
                next_items.push(it);
                continue;
            }
            any = true;
            let h = out.next_handle();
            let (left, mut right) = cut_item_at(&out, &it, f, h);
            if let Some(lk) = &right.link {
                right.link = Some(EdjLink::Str(format!("{}@{f}", lk.as_canonical_string())));
            }
            next_items.push(left);
            next_items.push(right);
        }
        if let Some(tr) = out.tracks.get_mut(&tid) {
            tr.items = next_items;
        }
    }
    if any {
        out.ensure_keys();
        out.fix_trans();
        out
    } else {
        tl.clone()
    }
}

fn move_clips(tl: &EdjTimeline, keys: &[String], mut d: i64) -> EdjTimeline {
    let all = tl.with_linked(keys);
    if all.is_empty() || locked_any(tl, &all) {
        return tl.clone();
    }
    let min_rec = all
        .iter()
        .filter_map(|k| tl.find_by_key(k).map(|(_, i)| i.rec))
        .min()
        .unwrap_or(0);
    d = d.max(-min_rec);
    if d == 0 {
        return tl.clone();
    }
    let moved: BTreeSet<String> = all.into_iter().collect();
    let mut out = tl.clone();
    let mut landed: Vec<(String, EdjItem)> = Vec::new();
    for (tid, tr) in &mut out.tracks {
        let mut kept = Vec::with_capacity(tr.items.len());
        for mut it in tr.items.drain(..) {
            if it.handle.as_ref().is_some_and(|h| moved.contains(h)) {
                it.rec += d;
                landed.push((tid.clone(), it));
            } else {
                kept.push(it);
            }
        }
        tr.items = kept;
    }
    for (tid, it) in &landed {
        clear_range_on_track(&mut out, tid, it.rec, it.end(), &moved);
    }
    for (tid, it) in landed {
        if let Some(tr) = out.tracks.get_mut(&tid) {
            tr.items.push(it);
        }
    }
    for tr in out.tracks.values_mut() {
        tr.items.sort_by_key(|i| i.rec);
    }
    out.fix_trans();
    out
}

fn remove_clips(tl: &EdjTimeline, keys: &[String], ripple: bool) -> EdjTimeline {
    let all = tl.with_linked(keys);
    if all.is_empty() || locked_any(tl, &all) {
        return tl.clone();
    }
    let a = all.iter().filter_map(|k| tl.find_by_key(k).map(|(_, i)| i.rec)).min().unwrap_or(0);
    let b = all.iter().filter_map(|k| tl.find_by_key(k).map(|(_, i)| i.end())).max().unwrap_or(0);
    let gone: BTreeSet<String> = all.into_iter().collect();
    let mut out = tl.clone();
    for tr in out.tracks.values_mut() {
        tr.items.retain(|i| !i.handle.as_ref().is_some_and(|h| gone.contains(h)));
    }
    if ripple && b > a {
        ripple_tracks(&mut out, b, a - b, &BTreeSet::new(), false);
    }
    out.fix_trans();
    out
}

fn lift_range(tl: &EdjTimeline, a: i64, b: i64) -> EdjTimeline {
    if b <= a {
        return tl.clone();
    }
    let hit = tl
        .tracks
        .values()
        .any(|t| !t.is_locked() && t.items.iter().any(|i| i.rec < b && i.end() > a));
    if !hit {
        return tl.clone();
    }
    let mut out = tl.clone();
    let tids: Vec<String> = out.tracks.keys().cloned().collect();
    for tid in tids {
        if out.tracks.get(&tid).is_some_and(|t| !t.is_locked()) {
            clear_range_on_track(&mut out, &tid, a, b, &BTreeSet::new());
        }
    }
    out.fix_trans();
    out
}

fn extract_range(tl: &EdjTimeline, a: i64, b: i64) -> EdjTimeline {
    if b <= a {
        return tl.clone();
    }
    let mut out = lift_range(tl, a, b);
    ripple_tracks(&mut out, b, a - b, &BTreeSet::new(), false);
    out.fix_trans();
    out
}

fn clip_at<'a>(tl: &'a EdjTimeline, f: i64, picked: &[String]) -> Option<(&'a str, &'a EdjItem)> {
    let mut hits: Vec<(&str, &EdjItem)> = Vec::new();
    for (tid, tr) in &tl.tracks {
        if tr.is_locked() {
            continue;
        }
        for it in &tr.items {
            if it.rec < f && f < it.end() {
                hits.push((tid.as_str(), it));
            }
        }
    }
    let mine: Vec<(&str, &EdjItem)> = hits
        .iter()
        .copied()
        .filter(|(_, it)| it.handle.as_ref().is_some_and(|h| picked.contains(h)))
        .collect();
    let mut pool = if mine.is_empty() { hits } else { mine };
    pool.sort_by_key(|(t, _)| (if is_video_track(t) { 0 } else { 1000 }) + track_number(t));
    pool.first().copied()
}

fn trim_clip(tl: &EdjTimeline, key: &str, head: bool, mut d: i64, ripple: bool) -> EdjTimeline {
    let Some((_, hit_item)) = tl.find_by_key(key) else { return tl.clone() };
    if d == 0 {
        return tl.clone();
    }
    let at = if head { hit_item.rec } else { hit_item.end() };
    let group: Vec<String> = tl
        .with_linked(&[key.to_string()])
        .into_iter()
        .filter(|k| tl.find_by_key(k).is_some_and(|(_, i)| (if head { i.rec } else { i.end() }) == at))
        .collect();
    if locked_any(tl, &group) {
        return tl.clone();
    }
    let skip: BTreeSet<String> = group.iter().cloned().collect();
    for k in &group {
        let Some((tid, it)) = tl.find_by_key(k) else { continue };
        let (before, after) = tl.room_of(it);
        let near: Vec<&EdjItem> = tl
            .tracks
            .get(tid)
            .into_iter()
            .flat_map(|t| t.items.iter())
            .filter(|x| !x.handle.as_ref().is_some_and(|h| skip.contains(h)))
            .collect();
        if !head {
            d = d.max(1 - it.len);
            if let Some(a) = after {
                d = d.min(a);
            }
            if !ripple && let Some(next_rec) = near.iter().filter(|x| x.rec >= it.end()).map(|x| x.rec).min() {
                d = d.min(next_rec - it.end());
            }
        } else if ripple {
            d = d.min(it.len - 1).max(-before);
        } else {
            d = d.min(it.len - 1).max(-before).max(-it.rec);
            if let Some(prev_end) = near.iter().filter(|x| x.end() <= it.rec).map(|x| x.end()).max() {
                d = d.max(prev_end - it.rec);
            }
        }
    }
    if d == 0 {
        return tl.clone();
    }
    let mut out = tl.clone();
    if ripple {
        let want_shift = if head { -d } else { d };
        let shift = ripple_tracks(&mut out, at, want_shift, &skip, head);
        if shift == 0 {
            return tl.clone();
        }
        d = if head { -shift } else { shift };
    }
    for k in &group {
        let snapped = out.find_by_key(k).map(|(_, i)| snap_in(&out, i, i.in_frame + d as f64 * out.rate_of(i), i.len - d));
        for tr in out.tracks.values_mut() {
            if let Some(it) = tr.items.iter_mut().find(|i| i.handle.as_deref() == Some(k.as_str())) {
                if !head {
                    it.len += d;
                } else {
                    if let Some(new_in) = snapped {
                        it.in_frame = new_in;
                    }
                    it.len -= d;
                    if !ripple {
                        it.rec += d;
                    }
                }
            }
        }
    }
    for tr in out.tracks.values_mut() {
        tr.items.sort_by_key(|i| i.rec);
    }
    out.fix_trans();
    out
}

fn ripple_to_playhead(tl: &EdjTimeline, f: i64, head: bool, picked: &[String]) -> EdjTimeline {
    let Some((_, item)) = clip_at(tl, f, picked) else { return tl.clone() };
    let Some(key) = &item.handle else { return tl.clone() };
    let edge_pos = if head { item.rec } else { item.end() };
    trim_clip(tl, key, head, f - edge_pos, true)
}

fn length_to(tl: &EdjTimeline, f: i64) -> EdjTimeline {
    let last_v1 = tl
        .tracks
        .get("V1")
        .and_then(|t| t.items.iter().max_by_key(|i| i.end()));
    let longer = match last_v1 {
        Some(last) if last.end() < f => match &last.handle {
            Some(k) => trim_clip(tl, k, false, f - last.end(), false),
            None => tl.clone(),
        },
        _ => tl.clone(),
    };
    let mut out = blade_tl(&longer, f, None);
    for tr in out.tracks.values_mut() {
        if !tr.is_locked() {
            tr.items.retain(|i| i.rec < f);
        }
    }
    out.fix_trans();
    out
}

fn patch_items_enabled(tl: &EdjTimeline, keys: &[String], enabled: Option<bool>) -> EdjTimeline {
    if keys.is_empty() || locked_any(tl, keys) {
        return tl.clone();
    }
    let set: BTreeSet<&str> = keys.iter().map(String::as_str).collect();
    let mut out = tl.clone();
    for tr in out.tracks.values_mut() {
        for it in &mut tr.items {
            if it.handle.as_deref().is_some_and(|h| set.contains(h)) {
                it.enabled = enabled;
            }
        }
    }
    out.fix_trans();
    out
}

fn freeze_frame_tl(tl: &EdjTimeline, keys: &[String], f: i64) -> EdjTimeline {
    let Some(v1) = tl.tracks.get("V1") else { return tl.clone() };
    if v1.is_locked() {
        return tl.clone();
    }
    let hit = keys.iter().find_map(|k| {
        tl.find_by_key(k)
            .filter(|(t, i)| *t == "V1" && i.rec <= f && f < i.end())
    });
    let Some((_, item)) = hit else { return tl.clone() };
    if item.freeze == Some(true) || item.rev == Some(true) {
        return tl.clone();
    }
    let mut cut = if item.rec < f {
        let Some(k) = &item.handle else { return tl.clone() };
        blade_tl(tl, f, Some(std::slice::from_ref(k)))
    } else {
        tl.clone()
    };
    if let Some(tr) = cut.tracks.get_mut("V1")
        && let Some(target) = tr.items.iter_mut().find(|i| i.rec == f)
    {
        target.freeze = Some(true);
    }
    cut.fix_trans();
    cut
}

fn copy_clips(tl: &EdjTimeline, keys: &[String]) -> Vec<(String, EdjItem)> {
    let all = tl.with_linked(keys);
    let hits: Vec<(String, EdjItem)> = all
        .iter()
        .filter_map(|k| tl.find_by_key(k).map(|(t, i)| (t.to_string(), i.clone())))
        .collect();
    let min_rec = hits.iter().map(|(_, i)| i.rec).min().unwrap_or(0);
    hits.into_iter()
        .map(|(t, mut i)| {
            i.rec -= min_rec;
            (t, i)
        })
        .collect()
}

fn paste_clips(tl: &EdjTimeline, clip_buf: &[(String, EdjItem)], at: i64) -> (EdjTimeline, Vec<String>) {
    let mut out = tl.clone();
    let mut placed: Vec<(String, EdjItem)> = Vec::new();
    for (tid, item) in clip_buf {
        if out.tracks.get(tid).is_none_or(EdjTrack::is_locked) {
            continue;
        }
        let mut it = item.clone();
        it.rec = (at + it.rec).max(0);
        it.len = it.len.max(1);
        it.handle = None;
        placed.push((tid.clone(), it));
    }
    for (tid, it) in &placed {
        clear_range_on_track(&mut out, tid, it.rec, it.end(), &BTreeSet::new());
    }
    let mut link_map: BTreeMap<String, String> = BTreeMap::new();
    let mut keys = Vec::with_capacity(placed.len());
    for (tid, mut it) in placed {
        let h = out.next_handle();
        it.handle = Some(h.clone());
        if let Some(lk) = &it.link {
            let orig = lk.as_canonical_string();
            let mapped = link_map.entry(orig).or_insert_with(|| format!("l{h}")).clone();
            it.link = Some(EdjLink::Str(mapped));
        }
        keys.push(h);
        if let Some(tr) = out.tracks.get_mut(&tid) {
            tr.items.push(it);
            tr.items.sort_by_key(|i| i.rec);
        }
    }
    out.fix_trans();
    (out, keys)
}

// -------------------------------------------------------------------------------------------------
// Marker commands
// -------------------------------------------------------------------------------------------------

fn marker_at(tl: &EdjTimeline, f: i64) -> Option<usize> {
    tl.markers
        .iter()
        .position(|m| f >= m.frame && f < m.frame + m.dur.unwrap_or(1).max(1))
}

fn validate_marker_color(color: &str) -> Result<String, String> {
    if let Some((canonical, _)) = MARKER_COLORS.iter().find(|(k, _)| *k == color) {
        return Ok((*canonical).to_string());
    }
    let allowed: Vec<&str> = MARKER_COLORS.iter().map(|(k, _)| *k).collect();
    Err(format!("color is one of {}", allowed.join(", ")))
}

fn exec_marker_cmd(s: &mut RunState, cmd: &NleRunCommand) -> Result<(), String> {
    match cmd.id.as_str() {
        "addMarker" => {
            if marker_at(&s.tl, s.playhead).is_some() {
                return Err("a marker is already at the playhead".to_string());
            }
            let frame = s.playhead.max(0);
            let name = opt_str(&cmd.params, "name")?
                .map(str::to_string)
                .unwrap_or_else(|| format!("Marker {}", s.tl.markers.len() + 1));
            let color = match opt_str(&cmd.params, "color")? {
                Some(c) => validate_marker_color(c)?,
                None => "Blue".to_string(),
            };
            let note = opt_str(&cmd.params, "note")?.filter(|n| !n.is_empty()).map(str::to_string);
            s.tl.markers.push(EdjMarker {
                frame,
                name,
                color,
                note,
                dur: None,
                extra: BTreeMap::new(),
            });
            s.tl.markers.sort_by_key(|m| m.frame);
        }
        "editMarker" => {
            let idx = marker_at(&s.tl, s.playhead).ok_or_else(|| "no marker at playhead".to_string())?;
            if let Some(name) = opt_str(&cmd.params, "name")? {
                s.tl.markers[idx].name = name.to_string();
            }
            if let Some(c) = opt_str(&cmd.params, "color")? {
                s.tl.markers[idx].color = validate_marker_color(c)?;
            }
            if let Some(note) = opt_str(&cmd.params, "note")? {
                s.tl.markers[idx].note = if note.is_empty() { None } else { Some(note.to_string()) };
            }
            if let Some(frames) = opt_num(&cmd.params, "frames")? {
                let d = frames.round() as i64;
                s.tl.markers[idx].dur = if d > 1 { Some(d) } else { None };
            }
        }
        "deleteMarker" => {
            let idx = marker_at(&s.tl, s.playhead).ok_or_else(|| "no marker at playhead".to_string())?;
            s.tl.markers.remove(idx);
        }
        "prevMarker" => {
            if let Some(f) = s.tl.markers.iter().map(|m| m.frame).filter(|&x| x < s.playhead).max() {
                s.playhead = f;
            }
        }
        "nextMarker" => {
            if let Some(f) = s.tl.markers.iter().map(|m| m.frame).filter(|&x| x > s.playhead).min() {
                s.playhead = f;
            }
        }
        _ => return Err("unknown marker command".to_string()),
    }
    Ok(())
}

// -------------------------------------------------------------------------------------------------
// Transition commands (`trans.ts`)
// -------------------------------------------------------------------------------------------------

fn exec_transition_cmd(s: &mut RunState, cmd: &NleRunCommand) -> Result<(), String> {
    match cmd.id.as_str() {
        "addDissolve" => s.tl = add_trans_at_playhead(&s.tl, &s.sel, s.playhead, TransType::Dissolve),
        "addDipToBlack" => s.tl = add_trans_at_playhead(&s.tl, &s.sel, s.playhead, TransType::DipBlack),
        "addDipToWhite" => s.tl = add_trans_at_playhead(&s.tl, &s.sel, s.playhead, TransType::DipWhite),
        "transition" => exec_edit_transition(s, cmd)?,
        _ => return Err("unknown transition command".to_string()),
    }
    Ok(())
}

fn handles_at_key(tl: &EdjTimeline, key: &str) -> Option<(i64, i64)> {
    let (tid, _) = tl.find_by_key(key)?;
    let tr = tl.tracks.get(tid)?;
    let idx = tr.items.iter().position(|i| i.handle.as_deref() == Some(key))?;
    room_at_in_slice(tl, &tr.items, idx)
}

fn at_cut_group(tl: &EdjTimeline, key: &str) -> Vec<(String, String)> {
    let Some((tid, item)) = tl.find_by_key(key) else { return Vec::new() };
    if tl.tracks.get(tid).is_none_or(EdjTrack::is_locked) {
        return Vec::new();
    }
    let rec = item.rec;
    tl.with_linked(&[key.to_string()])
        .into_iter()
        .filter_map(|k| {
            let (t, i) = tl.find_by_key(&k)?;
            if i.rec == rec && !tl.tracks.get(t).is_some_and(EdjTrack::is_locked) {
                Some((t.to_string(), k))
            } else {
                None
            }
        })
        .collect()
}

fn add_transition(tl: &EdjTimeline, key: &str, kind: Option<TransType>, len: i64, at: TransAlign, sound: bool) -> EdjTimeline {
    let group = at_cut_group(tl, key);
    let Some((pre, post)) = handles_at_key(tl, key) else { return tl.clone() };
    if group.is_empty() || trans_max_len(pre, post, at) < 1 {
        return tl.clone();
    }
    let primary_video = is_video_track(&group[0].0);
    let mut out = tl.clone();
    for (tid, k) in group {
        let v = is_video_track(&tid);
        if v != primary_video && !sound {
            continue;
        }
        let t_kind = if v == primary_video {
            kind.unwrap_or(if v { TransType::Dissolve } else { TransType::Crossfade })
        } else if v {
            TransType::Dissolve
        } else {
            TransType::Crossfade
        };
        if let Some(tr) = out.tracks.get_mut(&tid)
            && let Some(it) = tr.items.iter_mut().find(|i| i.handle.as_deref() == Some(k.as_str()))
        {
            it.trans = Some(EdjTransition { kind: t_kind, len, at, extra: BTreeMap::new() });
        }
    }
    out.fix_trans();
    out
}

fn add_trans_at_playhead(tl: &EdjTimeline, sel: &[String], playhead: i64, kind: TransType) -> EdjTimeline {
    let mut on: Vec<String> = Vec::new();
    for k in sel {
        if let Some((tid, _)) = tl.find_by_key(k)
            && !on.iter().any(|t| t == tid)
        {
            on.push(tid.to_string());
        }
    }
    let tracks: Vec<String> = if on.iter().any(|t| is_video_track(t)) {
        on.into_iter().filter(|t| is_video_track(t)).collect()
    } else if !on.is_empty() {
        on
    } else {
        vec!["V1".to_string()]
    };
    let len = tl.fps().round().max(1.0) as i64;
    let mut out = tl.clone();
    for tid in tracks {
        let Some(tr) = tl.tracks.get(&tid) else { continue };
        if tr.is_locked() {
            continue;
        }
        let nearest = tr
            .items
            .iter()
            .filter_map(|i| {
                let k = i.handle.as_deref()?;
                handles_at_key(tl, k)?;
                Some((i.rec.abs_diff(playhead), k.to_string()))
            })
            .min_by_key(|(dist, _)| *dist);
        if let Some((_, k)) = nearest {
            let t_kind = if is_video_track(&tid) { Some(kind) } else { None };
            out = add_transition(&out, &k, t_kind, len, TransAlign::Center, true);
        }
    }
    out
}

fn exec_edit_transition(s: &mut RunState, cmd: &NleRunCommand) -> Result<(), String> {
    let key = s
        .sel
        .first()
        .filter(|k| s.tl.find_by_key(k).is_some_and(|(_, i)| i.trans.is_some()))
        .cloned()
        .ok_or_else(|| "nothing to do it on: pick a clip with a transition".to_string())?;
    let new_type = match opt_str(&cmd.params, "type")? {
        Some(t) => Some(TransType::from_name(t).ok_or_else(|| "type is one of dissolve, dip_black, dip_white, crossfade".to_string())?),
        None => None,
    };
    let new_len = opt_num(&cmd.params, "frames")?.map(|f| (f.round() as i64).max(1));
    let new_at = match opt_str(&cmd.params, "at")? {
        Some(a) => Some(TransAlign::from_name(a).ok_or_else(|| "at is one of center, start, end".to_string())?),
        None => None,
    };
    let sound_opt = opt_num(&cmd.params, "sound")?;

    let group = at_cut_group(&s.tl, &key);
    for (tid, k) in &group {
        if let Some(tr) = s.tl.tracks.get_mut(tid)
            && let Some(it) = tr.items.iter_mut().find(|i| i.handle.as_deref() == Some(k.as_str()))
            && let Some(existing) = &mut it.trans
        {
            if k == &key
                && let Some(nt) = new_type
            {
                existing.kind = nt;
            }
            if let Some(nl) = new_len {
                existing.len = nl;
            }
            if let Some(na) = new_at {
                existing.at = na;
            }
        }
    }
    if sound_opt == Some(1.0)
        && let Some((_, it)) = s.tl.find_by_key(&key)
        && let Some(tr) = it.trans.clone()
    {
        s.tl = add_transition(&s.tl, &key, Some(tr.kind), tr.len, tr.at, true);
    } else if sound_opt == Some(0.0) {
        for (tid, k) in &group {
            if !is_video_track(tid)
                && let Some(tr) = s.tl.tracks.get_mut(tid)
                && let Some(it) = tr.items.iter_mut().find(|i| i.handle.as_deref() == Some(k.as_str()))
            {
                it.trans = None;
            }
        }
    }
    s.tl.fix_trans();
    Ok(())
}

// -------------------------------------------------------------------------------------------------
// Inspector commands (keyframes, camera, burnCaptions)
// -------------------------------------------------------------------------------------------------

fn ease_quintic(u: f64) -> f64 {
    let u = u.clamp(0.0, 1.0);
    if u < 0.5 {
        16.0 * u.powi(5)
    } else {
        1.0 - (2.0 - 2.0 * u).powi(5) / 2.0
    }
}

fn value_at(tl: &EdjTimeline, it: &EdjItem, prop: KeyProp, f: f64) -> f64 {
    let Some(keys) = it.keys.as_ref().and_then(|m| m.get(&prop)).filter(|v| !v.is_empty()) else {
        return it.prop_value(prop).unwrap_or_else(|| prop.static_default());
    };
    let s = it.in_frame + (f - it.rec as f64) * tl.rate_of(it);
    if s <= keys[0].0 {
        return keys[0].1;
    }
    if let Some(last) = keys.last()
        && s >= last.0
    {
        return last.1;
    }
    for win in keys.windows(2) {
        let (a, b) = (&win[0], &win[1]);
        if s >= a.0 && s <= b.0 {
            if (b.0 - a.0).abs() <= f64::EPSILON {
                return b.1;
            }
            let u = (s - a.0) / (b.0 - a.0);
            let factor = match a.2 {
                KeyEase::Hold => 0.0,
                KeyEase::Linear => u,
                KeyEase::Ease => ease_quintic(u),
            };
            return a.1 + (b.1 - a.1) * factor;
        }
    }
    it.prop_value(prop).unwrap_or_else(|| prop.static_default())
}

fn shot_to_keys(it: &mut EdjItem, rate: f64) {
    if !it.extra.contains_key("zoom_to") {
        return;
    }
    let (u0, u1) = it
        .extra
        .get("move")
        .and_then(Value::as_array)
        .filter(|a| a.len() >= 2)
        .and_then(|a| Some((a[0].as_f64()?, a[1].as_f64()?)))
        .unwrap_or((0.0, 1.0));
    let how = if it.extra.get("ease").and_then(Value::as_str) == Some("linear") {
        KeyEase::Linear
    } else {
        KeyEase::Ease
    };
    let len = it.len.max(1) as f64;
    let mut keys = it.keys.clone().unwrap_or_default();

    for (prop, to_key) in [(KeyProp::Zoom, "zoom_to"), (KeyProp::Pan, "pan_to"), (KeyProp::Tilt, "tilt_to")] {
        let a = it.prop_value(prop).unwrap_or_else(|| prop.static_default());
        let Some(b) = it.extra.get(to_key).and_then(Value::as_f64) else { continue };
        if (b - a).abs() < 1e-12 {
            continue;
        }
        if (u1 - u0).abs() < 1e-12 {
            let g = if how == KeyEase::Linear { u0.clamp(0.0, 1.0) } else { ease_quintic(u0) };
            it.set_prop_value(prop, Some(a + (b - a) * g));
        } else {
            let k0 = (-u0 * len) / (u1 - u0);
            let k1 = ((1.0 - u0) * len) / (u1 - u0);
            keys.insert(
                prop,
                vec![
                    EdjKey(it.in_frame + k0 * rate, a, how),
                    EdjKey(it.in_frame + k1 * rate, b, how),
                ],
            );
        }
    }
    for k in ["zoom_to", "pan_to", "tilt_to", "move", "ease"] {
        it.extra.remove(k);
    }
    it.keys = if keys.is_empty() { None } else { Some(keys) };
}

fn set_key_on_clip(tl: &EdjTimeline, key: &str, prop: KeyProp, f: f64, value: Option<f64>, how: Option<KeyEase>) -> EdjTimeline {
    let Some((tid, item)) = tl.find_by_key(key) else { return tl.clone() };
    if tl.tracks.get(tid).is_none_or(EdjTrack::is_locked) {
        return tl.clone();
    }
    let rate = tl.rate_of(item);
    let mut next_item = item.clone();
    shot_to_keys(&mut next_item, rate);
    let s = round3(next_item.in_frame + (f - next_item.rec as f64) * rate);
    let v = value.unwrap_or_else(|| value_at(tl, &next_item, prop, f));
    let mut map = next_item.keys.take().unwrap_or_default();
    let existing = map.remove(&prop).unwrap_or_default();
    let had_ease = existing.iter().find(|k| (k.0 - s).abs() < 1e-3).map(|k| k.2);
    let mut list: Vec<EdjKey> = existing.into_iter().filter(|k| (k.0 - s).abs() >= 1e-3).collect();
    list.push(EdjKey(s, v, how.or(had_ease).unwrap_or(KeyEase::Linear)));
    list.sort_by(|a, b| a.0.total_cmp(&b.0));
    map.insert(prop, list);
    next_item.keys = Some(map);

    let mut out = tl.clone();
    if let Some(tr) = out.tracks.get_mut(tid)
        && let Some(slot) = tr.items.iter_mut().find(|i| i.handle.as_deref() == Some(key))
    {
        *slot = next_item;
    }
    out
}

fn del_key_on_clip(tl: &EdjTimeline, key: &str, prop: KeyProp, f: f64) -> EdjTimeline {
    let Some((tid, item)) = tl.find_by_key(key) else { return tl.clone() };
    if tl.tracks.get(tid).is_none_or(EdjTrack::is_locked) {
        return tl.clone();
    }
    let Some(list) = item.keys.as_ref().and_then(|m| m.get(&prop)) else { return tl.clone() };
    let s = round3(item.in_frame + (f - item.rec as f64) * tl.rate_of(item));
    let Some(gone_idx) = list.iter().position(|k| (k.0 - s).abs() < 1e-3) else { return tl.clone() };
    let gone_val = list[gone_idx].1;
    let mut left = list.clone();
    left.remove(gone_idx);

    let mut out = tl.clone();
    if let Some(tr) = out.tracks.get_mut(tid)
        && let Some(slot) = tr.items.iter_mut().find(|i| i.handle.as_deref() == Some(key))
    {
        let mut map = slot.keys.take().unwrap_or_default();
        if left.is_empty() {
            map.remove(&prop);
            slot.set_prop_value(prop, Some(gone_val));
        } else {
            map.insert(prop, left);
        }
        slot.keys = if map.is_empty() { None } else { Some(map) };
    }
    out
}

fn keys_in_clip(tl: &EdjTimeline, key: &str, prop: KeyProp) -> Vec<f64> {
    let Some((_, it)) = tl.find_by_key(key) else { return Vec::new() };
    let rate = tl.rate_of(it);
    let Some(list) = it.keys.as_ref().and_then(|m| m.get(&prop)) else { return Vec::new() };
    list.iter()
        .map(|k| it.rec as f64 + (k.0 - it.in_frame) / rate)
        .filter(|&f| f >= it.rec as f64 - 1e-6 && f < it.end() as f64 - 1e-6)
        .collect()
}

fn camera_of(was: Option<&EdjCamera>, pick: &str) -> Result<Option<EdjCamera>, String> {
    if pick == "none" {
        return Ok(was.map(|w| {
            let mut c = w.clone();
            c.on = false;
            c
        }));
    }
    if pick == "file" {
        return match was {
            Some(w) if w.from.as_deref() == Some("file") && w.curve.is_some() => Ok(Some(EdjCamera {
                curve: w.curve.clone(),
                lut: None,
                from: Some("file".to_string()),
                on: true,
                extra: BTreeMap::new(),
            })),
            _ => Err("file is not a camera here".to_string()),
        };
    }
    if matches!(pick, "slog3" | "flog" | "flog2" | "applelog" | "vlog" | "clog2" | "clog3") {
        return Ok(Some(EdjCamera {
            curve: Some(pick.to_string()),
            lut: None,
            from: None,
            on: true,
            extra: BTreeMap::new(),
        }));
    }
    if pick.starts_with("lut_")
        && pick.len() > 4
        && pick[4..].bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Ok(Some(EdjCamera {
            curve: None,
            lut: Some(pick.to_string()),
            from: None,
            on: true,
            extra: BTreeMap::new(),
        }));
    }
    Err(format!("{pick} is not a camera here"))
}

fn exec_inspector_cmd(s: &mut RunState, cmd: &NleRunCommand) -> Result<(), String> {
    match cmd.id.as_str() {
        "key" => {
            require_picked(s)?;
            let prop_name = req_str(&cmd.params, "prop")?;
            let prop = KeyProp::from_name(prop_name)
                .ok_or_else(|| "prop is one of zoom, pan, tilt, rot, opacity, gain_db".to_string())?;
            let val = opt_num(&cmd.params, "value")?;
            let ease = match opt_str(&cmd.params, "ease")? {
                Some(e) => Some(KeyEase::from_name(e).ok_or_else(|| "ease is one of ease, linear, hold".to_string())?),
                None => None,
            };
            let sel = s.sel.clone();
            for k in &sel {
                s.tl = set_key_on_clip(&s.tl, k, prop, s.playhead as f64, val, ease);
            }
        }
        "deleteKey" => {
            let prop_name = req_str(&cmd.params, "prop")?;
            let prop = KeyProp::from_name(prop_name)
                .ok_or_else(|| "prop is one of zoom, pan, tilt, rot, opacity, gain_db".to_string())?;
            let on_key: Vec<String> = s
                .sel
                .iter()
                .filter(|k| keys_in_clip(&s.tl, k, prop).iter().any(|&f| (f - s.playhead as f64).abs() < 1e-2))
                .cloned()
                .collect();
            for k in &on_key {
                s.tl = del_key_on_clip(&s.tl, k, prop, s.playhead as f64);
            }
        }
        "prevKey" | "nextKey" => {
            require_picked(s)?;
            let prop_name = req_str(&cmd.params, "prop")?;
            let prop = KeyProp::from_name(prop_name)
                .ok_or_else(|| "prop is one of zoom, pan, tilt, rot, opacity, gain_db".to_string())?;
            let mut frames: Vec<i64> = s
                .sel
                .iter()
                .flat_map(|k| keys_in_clip(&s.tl, k, prop).into_iter().map(|f| f.round() as i64))
                .collect();
            frames.sort_unstable();
            frames.dedup();
            if cmd.id == "prevKey" {
                if let Some(f) = frames.into_iter().rfind(|&x| x < s.playhead) {
                    s.playhead = f;
                }
            } else if let Some(f) = frames.into_iter().find(|&x| x > s.playhead) {
                s.playhead = f;
            }
        }
        "camera" => {
            require_picked(s)?;
            let pick = req_str(&cmd.params, "pick")?;
            let srcs: Vec<String> = s
                .sel
                .iter()
                .filter_map(|k| s.tl.find_by_key(k).map(|(_, i)| i.src.clone()))
                .collect();
            for src_key in srcs {
                let Some(src) = s.tl.sources.get_mut(&src_key) else { continue };
                if src.is_design() {
                    continue;
                }
                if let Some(cam) = camera_of(src.camera.as_ref(), pick)? {
                    src.camera = Some(cam);
                }
            }
        }
        "burnCaptions" => {
            let Some(caps) = &mut s.tl.captions else {
                return Err("nothing to do it on: timeline has no captions".to_string());
            };
            caps.burn = match opt_num(&cmd.params, "on")? {
                Some(v) => v != 0.0,
                None => !caps.burn,
            };
        }
        _ => return Err("unknown inspector command".to_string()),
    }
    Ok(())
}

// -------------------------------------------------------------------------------------------------
// Audio commands (`loudness.ts`: normalize, lowerUnderVoice)
// -------------------------------------------------------------------------------------------------

fn energy_to_lufs(e: f64) -> f64 {
    if e > 0.0 { -0.691 + 10.0 * e.log10() } else { f64::NEG_INFINITY }
}

fn lufs_to_energy(l: f64) -> f64 {
    10.0_f64.powf((l + 0.691) / 10.0)
}

fn gated_lufs(blocks: &[f64]) -> Option<f64> {
    let abs_thr = lufs_to_energy(-70.0);
    let (mut e, mut n) = (0.0, 0usize);
    for &b in blocks {
        if b >= abs_thr {
            e += b;
            n += 1;
        }
    }
    if n == 0 {
        return None;
    }
    let rel_thr = lufs_to_energy(energy_to_lufs(e / n as f64) - 10.0);
    let (mut e2, mut n2) = (0.0, 0usize);
    for &b in blocks {
        if b >= abs_thr && b >= rel_thr {
            e2 += b;
            n2 += 1;
        }
    }
    if n2 == 0 {
        None
    } else {
        Some(energy_to_lufs(e2 / n2 as f64))
    }
}

fn blocks_in_clip(tl: &EdjTimeline, it: &EdjItem, blocks: &[f64]) -> Vec<f64> {
    let fps = tl.fps();
    let sfps = tl.sources.get(&it.src).and_then(|s| s.fps).filter(|f| *f > 0.0).unwrap_or(fps);
    let from = it.in_frame / sfps;
    let dur = (it.len as f64 * tl.rate_of(it)) / sfps;
    let i0 = ((from * 10.0 - 1e-9).ceil().max(0.0)) as usize;
    let i1_f = ((from + dur - 0.4) * 10.0 + 1e-9).floor();
    if i1_f < 0.0 {
        return Vec::new();
    }
    let i1 = (i1_f as usize).min(blocks.len().saturating_sub(1));
    if i0 > i1 || blocks.is_empty() {
        return Vec::new();
    }
    blocks[i0..=i1].to_vec()
}

fn default_norm_target(track: &str) -> f64 {
    match track {
        "A1" => -15.0,
        "A4" => -30.0,
        _ => -14.0,
    }
}

fn exec_audio_cmd(s: &mut RunState, cmd: &NleRunCommand) -> Result<(), String> {
    match cmd.id.as_str() {
        "normalize" => exec_normalize(s, cmd),
        "lowerUnderVoice" => exec_lower_under_voice(s, cmd),
        _ => Err("unknown audio command".to_string()),
    }
}

fn exec_normalize(s: &mut RunState, cmd: &NleRunCommand) -> Result<(), String> {
    let sound_keys: Vec<(String, String)> = s
        .sel
        .iter()
        .filter_map(|k| {
            let (tid, _) = s.tl.find_by_key(k)?;
            if !is_video_track(tid) { Some((tid.to_string(), k.clone())) } else { None }
        })
        .collect();
    if sound_keys.is_empty() {
        return Err("nothing to do it on: pick sound clips with ref".to_string());
    }
    let target = opt_num(&cmd.params, "target")?.unwrap_or_else(|| default_norm_target(&sound_keys[0].0));
    let relative = opt_num(&cmd.params, "relative")? == Some(1.0);

    let mut clip_lufs: Vec<(String, String, f64)> = Vec::new();
    let mut pooled_blocks: Vec<f64> = Vec::new();

    for (tid, k) in &sound_keys {
        let Some((_, it)) = s.tl.find_by_key(k) else { continue };
        if let Some(blocks) = s.audio_ctx.measured_blocks.get(&it.src) {
            let sub = blocks_in_clip(&s.tl, it, blocks);
            if let Some(l) = gated_lufs(&sub) {
                clip_lufs.push((tid.clone(), k.clone(), l));
                pooled_blocks.extend(sub);
            }
        } else if let Some(&l) = s.audio_ctx.source_lufs.get(&it.src) && l.is_finite() {
            clip_lufs.push((tid.clone(), k.clone(), l));
            pooled_blocks.push(lufs_to_energy(l));
        }
    }

    if clip_lufs.is_empty() {
        return Err("selected sound clips have not been measured for loudness yet".to_string());
    }

    if relative {
        let Some(all_lufs) = gated_lufs(&pooled_blocks) else {
            return Err("selected sound clips are silent".to_string());
        };
        let gain = ((target - all_lufs) * 10.0).round() / 10.0;
        for (tid, k, _) in clip_lufs {
            if let Some(tr) = s.tl.tracks.get_mut(&tid)
                && !tr.is_locked()
                && let Some(it) = tr.items.iter_mut().find(|i| i.handle.as_deref() == Some(k.as_str()))
            {
                it.norm_db = Some(gain);
            }
        }
    } else {
        for (tid, k, l) in clip_lufs {
            let gain = ((target - l) * 10.0).round() / 10.0;
            if let Some(tr) = s.tl.tracks.get_mut(&tid)
                && !tr.is_locked()
                && let Some(it) = tr.items.iter_mut().find(|i| i.handle.as_deref() == Some(k.as_str()))
            {
                it.norm_db = Some(gain);
            }
        }
    }
    Ok(())
}

fn merge_spans(spans: &[(f64, f64)], gap: f64) -> Vec<(f64, f64)> {
    let mut sorted: Vec<(f64, f64)> = spans.iter().copied().filter(|(a, b)| b > a).collect();
    sorted.sort_by(|x, y| x.0.total_cmp(&y.0));
    let mut out: Vec<(f64, f64)> = Vec::new();
    for (a, b) in sorted {
        if let Some(last) = out.last_mut()
            && a <= last.1 + gap
        {
            last.1 = last.1.max(b);
        } else {
            out.push((a, b));
        }
    }
    out
}

fn exec_lower_under_voice(s: &mut RunState, cmd: &NleRunCommand) -> Result<(), String> {
    let track_num = req_num(&cmd.params, "track")?.round() as i64;
    let tid = format!("A{track_num}");
    if tid == "A1" {
        return Err("A1 is the voice: lower another sound track under it".to_string());
    }
    let tr = s.tl.tracks.get(&tid).ok_or_else(|| format!("{tid} has no clips"))?;
    if tr.items.is_empty() {
        return Err(format!("{tid} has no clips"));
    }
    if tr.is_locked() {
        return Err(format!("{tid} is locked"));
    }

    let raw_spans: Vec<(f64, f64)> = if !s.audio_ctx.speech_spans.is_empty() {
        s.audio_ctx.speech_spans.clone()
    } else {
        s.tl.tracks
            .get("A1")
            .filter(|t| t.is_live())
            .into_iter()
            .flat_map(|t| t.items.iter().filter(|i| i.is_enabled()).map(|i| (i.rec as f64, i.end() as f64)))
            .collect()
    };
    if raw_spans.is_empty() {
        return Err("No speech on A1 is known yet".to_string());
    }

    let amount = -opt_num(&cmd.params, "amount")?.unwrap_or(12.0).abs();
    let attack_ms = opt_num(&cmd.params, "attack")?.unwrap_or(150.0);
    let release_ms = opt_num(&cmd.params, "release")?.unwrap_or(400.0);

    let fps = s.tl.fps();
    let att = ((attack_ms / 1000.0) * fps).max(1.0);
    let rel = ((release_ms / 1000.0) * fps).max(1.0);
    let ducks = merge_spans(&raw_spans, att + rel);

    let clip_info: Vec<(String, i64, i64, f64)> = s
        .tl
        .tracks
        .get(&tid)
        .into_iter()
        .flat_map(|t| t.items.iter())
        .filter_map(|i| Some((i.handle.clone()?, i.rec, i.end(), i.gain_db.unwrap_or(0.0))))
        .collect();

    for (k, rec, end, base) in clip_info {
        if let Some(tr) = s.tl.tracks.get_mut(&tid)
            && let Some(it) = tr.items.iter_mut().find(|i| i.handle.as_deref() == Some(k.as_str()))
            && let Some(map) = &mut it.keys
        {
            map.remove(&KeyProp::GainDb);
            if map.is_empty() {
                it.keys = None;
            }
        }
        for &(a, b) in &ducks {
            if b + rel <= rec as f64 || a - att >= end as f64 {
                continue;
            }
            s.tl = set_key_on_clip(&s.tl, &k, KeyProp::GainDb, a - att, Some(base), None);
            s.tl = set_key_on_clip(&s.tl, &k, KeyProp::GainDb, a, Some(base + amount), None);
            s.tl = set_key_on_clip(&s.tl, &k, KeyProp::GainDb, b, Some(base + amount), None);
            s.tl = set_key_on_clip(&s.tl, &k, KeyProp::GainDb, b + rel, Some(base), None);
        }
    }
    Ok(())
}
