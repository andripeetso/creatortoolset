use std::collections::BTreeMap;

use serde_json::{Value, json};

use filmcraft_creator_toolset::{
    EdjTimeline, KeyProp, NleAudioContext, NleRunCommand, RefSpec, TransType, clip_of_ref, run_commands, run_commands_with_context, state_view,
};

const EDJ_FIXTURE: &str = include_str!("../../../../captions/contracts/edj.fixture.json");

fn cmd(id: &str, params: Value, clip_ref: Option<RefSpec>) -> NleRunCommand {
    let map = match params {
        Value::Object(m) => m.into_iter().collect(),
        _ => BTreeMap::new(),
    };
    NleRunCommand { id: id.to_string(), params: map, clip_ref }
}

#[test]
fn state_view_and_clip_of_ref_match_contract() {
    let mut tl: EdjTimeline = serde_json::from_str(EDJ_FIXTURE).expect("parse fixture");
    tl.ensure_keys();
    let v1_first_key = tl.tracks["V1"].items[0].handle.clone().expect("v1_0 key");

    assert_eq!(clip_of_ref(&tl, "V1:1").as_deref(), Some(v1_first_key.as_str()));
    assert!(clip_of_ref(&tl, "V1:99").is_none());
    assert!(clip_of_ref(&tl, "NOPE:1").is_none());

    let view = state_view(&tl, 50, Some(10), Some(100), std::slice::from_ref(&v1_first_key));
    assert_eq!(view["fps"], json!(25.0));
    assert_eq!(view["length"], json!(10.0));
    assert_eq!(view["playhead"], json!(2.0));
    assert_eq!(view["in"], json!(0.4));
    assert_eq!(view["out"], json!(4.0));
    assert_eq!(view["selection"], json!(["V1:1"]));
    assert_eq!(view["tracks"]["V1"]["clips"][0]["ref"], json!("V1:1"));
    assert_eq!(view["tracks"]["V1"]["clips"][1]["ref"], json!("V1:2"));
}

#[test]
fn run_commands_atomic_batches_cover_nle_and_inspector_ops() {
    let mut tl: EdjTimeline = serde_json::from_str(EDJ_FIXTURE).expect("parse fixture");
    tl.ensure_keys();

    // Batch 1: seek + markIn, seek + markOut, seek + addMarker/editMarker, seek + deleteMarker,
    // key, enable, lock
    let batch1 = vec![
        cmd("seek", json!({"seconds": 0.6}), None), // frame 15
        cmd("markIn", json!({}), None),
        cmd("seek", json!({"seconds": 3.6}), None), // frame 90
        cmd("markOut", json!({}), None),
        cmd("seek", json!({"seconds": 2.4}), None), // frame 60
        cmd("addMarker", json!({"name": "Punch", "color": "Green", "note": "boom"}), None),
        cmd("editMarker", json!({"name": "Punch Edited", "color": "Cyan"}), None),
        cmd("seek", json!({"seconds": 8.0}), None), // frame 200
        cmd("deleteMarker", json!({}), None),
        cmd("seek", json!({"seconds": 1.2}), None), // frame 30 (inside V1:1)
        cmd("key", json!({"prop": "zoom", "value": 1.4, "ease": "ease"}), Some(RefSpec::One("V1:1".to_string()))),
        cmd("enable", json!({}), Some(RefSpec::One("V2:1".to_string()))),
        cmd("lock", json!({"track": "V3"}), None),
    ];

    let out1 = run_commands(&tl, 0, &[], &batch1).expect("batch1 ok");
    assert_eq!(out1.in_frame, Some(15));
    assert_eq!(out1.out_frame, Some(90));
    assert!(out1.edj.markers.iter().any(|m| { m.frame == 60 && m.name == "Punch Edited" && m.color == "Cyan" }));
    assert!(!out1.edj.markers.iter().any(|m| m.frame == 200));
    assert_eq!(out1.edj.tracks["V2"].items[0].enabled, Some(false));
    assert_eq!(out1.edj.tracks["V3"].locked, Some(true));
    assert!(out1.edj.tracks["V1"].items[0].keys.as_ref().and_then(|k| k.get(&KeyProp::Zoom)).expect("zoom keys").len() >= 3);

    let cam_err = run_commands(&tl, 0, &[], &[cmd("camera", json!({"pick": "slog3"}), Some(RefSpec::One("V2:1".to_string())))])
        .expect_err("camera must be rejected");
    assert!(cam_err.contains("not a command here"), "unexpected error: {cam_err}");

    // Batch 2: clearMarks + seek(2.4s = frame 60) + split V1:1 + transition on V2:2
    let batch2 = vec![
        cmd("clearMarks", json!({}), None),
        cmd("seek", json!({"seconds": 2.4}), None),
        cmd("split", json!({}), Some(RefSpec::One("V1:1".to_string()))),
        cmd("transition", json!({"type": "dissolve", "frames": 10, "at": "center"}), Some(RefSpec::One("V2:2".to_string()))),
    ];
    let out2 = run_commands_with_context(&tl, 0, Some(10), Some(50), &[], &batch2, &NleAudioContext::default()).expect("batch2 ok");
    assert_eq!(out2.in_frame, None);
    assert_eq!(out2.out_frame, None);
    // V1 had 2 items; splitting V1:1 at frame 60 creates 3 items (0..60, 60..125, 125..250)
    assert_eq!(out2.edj.tracks["V1"].items.len(), 3);
    assert_eq!(out2.edj.tracks["V1"].items[0].len, 60);
    assert_eq!(out2.edj.tracks["V1"].items[1].rec, 60);
    assert_eq!(out2.edj.tracks["V1"].items[1].len, 65);
    // Linked A1:1 also split to stay in sync
    assert_eq!(out2.edj.tracks["A1"].items.len(), 3);
    assert_eq!(out2.edj.tracks["V2"].items[1].trans.as_ref().map(|t| t.kind), Some(TransType::Dissolve));

    // Batch 3: nudgeOn / nudgeBack / setLength / rippleDelete
    let batch3 = vec![
        cmd("nudgeOn", json!({}), Some(RefSpec::One("V2:1".to_string()))),
        cmd("nudgeOn", json!({}), Some(RefSpec::One("V2:1".to_string()))),
        cmd("nudgeBack", json!({}), Some(RefSpec::One("V2:1".to_string()))),
        cmd("setLength", json!({"seconds": 8.0}), None),
    ];
    let out3 = run_commands(&tl, 0, &[], &batch3).expect("batch3 ok");
    assert_eq!(out3.edj.tracks["V2"].items[0].rec, 41); // 40 + 1 + 1 - 1
    assert_eq!(out3.edj.length_frames(), 200); // 8.0s * 25fps

    let batch4 = vec![cmd("rippleDelete", json!({}), Some(RefSpec::One("V1:1".to_string())))];
    let out4 = run_commands(&tl, 0, &[], &batch4).expect("batch4 rippleDelete");
    assert_eq!(out4.edj.tracks["V1"].items.len(), 1);
    assert_eq!(out4.edj.tracks["V1"].items[0].rec, 0); // shifted from 125 -> 0
}

#[test]
fn run_commands_audio_loudness_and_atomic_error_rollback() {
    let mut tl: EdjTimeline = serde_json::from_str(EDJ_FIXTURE).expect("parse fixture");
    tl.ensure_keys();

    let mut ctx = NleAudioContext::default();
    ctx.source_lufs.insert("cam".to_string(), -22.0);
    ctx.source_lufs.insert("song".to_string(), -12.0);
    ctx.speech_spans = vec![(0.0, 125.0), (125.0, 250.0)];

    let audio_cmds =
        vec![cmd("normalize", json!({"target": -16.0}), Some(RefSpec::One("A1:1".to_string()))), cmd("lowerUnderVoice", json!({"track": 4, "amount": 10.0}), None)];
    let out = run_commands_with_context(&tl, 0, None, None, &[], &audio_cmds, &ctx).expect("audio commands ok");
    // -22 LUFS normalized to -16 LUFS => +6 dB
    assert_eq!(out.edj.tracks["A1"].items[0].norm_db, Some(6.0));
    // Ducking keyframes written onto A4:1 gain_db
    assert!(out.edj.tracks["A4"].items[0].keys.as_ref().and_then(|k| k.get(&KeyProp::GainDb)).is_some_and(|ks| !ks.is_empty()));

    // Atomic error: second command references nonexistent clip -> entire batch fails cleanly
    let bad_batch = vec![cmd("markIn", json!({}), None), cmd("enable", json!({}), Some(RefSpec::One("V9:99".to_string())))];
    let err = run_commands(&tl, 0, &[], &bad_batch).expect_err("bad ref must fail");
    assert!(err.contains("V9:99"), "expected bad ref in error, got: {err}");
}

#[test]
fn paste_splitting_existing_clip_produces_unique_handles() {
    let mut tl: EdjTimeline = serde_json::from_str(EDJ_FIXTURE).expect("parse fixture");
    tl.ensure_keys();

    // Copy V2:1 (len 60) and paste it into the middle of V1:1 (which spans 0..125) on V2 at frame 50,
    // plus copy V1:2 and paste it inside V1:1 at frame 20 so V1:1 is split into left + right halves.
    let batch = vec![
        cmd("copy", json!({}), Some(RefSpec::One("V2:1".to_string()))),
        cmd("seek", json!({"seconds": 2.4}), None), // frame 60, right in middle of V2:1 (40..100)
        cmd("paste", json!({}), None),
    ];
    let out = run_commands(&tl, 0, &[], &batch).expect("paste over clip");

    let mut handles = std::collections::BTreeSet::new();
    for tr in out.edj.tracks.values() {
        for it in &tr.items {
            let h = it.handle.as_ref().expect("every item has handle");
            assert!(handles.insert(h.clone()), "duplicate handle `{h}` after paste");
        }
    }
}

#[test]
fn duplicate_frame_keyframes_never_produce_nan() {
    let mut tl: EdjTimeline = serde_json::from_str(EDJ_FIXTURE).expect("parse fixture");
    tl.ensure_keys();
    // Inject duplicate-frame keyframes on V1:1 zoom: two keys at source frame 20.0
    let item = &mut tl.tracks.get_mut("V1").expect("V1").items[0];
    item.keys.get_or_insert_with(BTreeMap::new).insert(
        KeyProp::Zoom,
        vec![
            filmcraft_creator_toolset::EdjKey(20.0, 1.0, filmcraft_creator_toolset::KeyEase::Linear),
            filmcraft_creator_toolset::EdjKey(20.0, 1.5, filmcraft_creator_toolset::KeyEase::Linear),
        ],
    );
    // Add another keyframe at a later frame -> triggers value_at interpolation over the duplicate pair
    let batch = vec![
        cmd("seek", json!({"seconds": 0.8}), None), // frame 20
        cmd("key", json!({"prop": "zoom", "value": 1.25, "ease": "linear"}), Some(RefSpec::One("V1:1".to_string()))),
    ];
    let out = run_commands(&tl, 0, &[], &batch).expect("key over duplicate-frame keys");
    let keys = out.edj.tracks["V1"].items[0].keys.as_ref().and_then(|k| k.get(&KeyProp::Zoom)).expect("zoom keys");
    for k in keys {
        assert!(k.0.is_finite() && k.1.is_finite(), "keyframe must be finite, got {k:?}");
    }
}

#[test]
fn mixed_fps_cut_and_head_trim_stay_whole_and_within_source_dur() {
    let mut sources = BTreeMap::new();
    sources.insert(
        "clip25".to_string(),
        filmcraft_creator_toolset::EdjSource {
            path: Some("/m/clip25.mp4".to_string()),
            fps: Some(25.0),
            dur: Some(150),
            w: Some(1080),
            h: Some(1920),
            ..Default::default()
        },
    );
    let mut tracks = BTreeMap::new();
    tracks.insert(
        "V1".to_string(),
        filmcraft_creator_toolset::EdjTrack { items: vec![filmcraft_creator_toolset::EdjItem::new("clip25", 30, 180, 0.0)], ..Default::default() },
    );
    let mut tl = EdjTimeline {
        edj_version: None,
        timeline: filmcraft_creator_toolset::EdjTimelineHeader {
            fps: 30.0,
            width: Some(1080),
            height: Some(1920),
            duration: None,
            name: Some("Mixed".to_string()),
            processing: None,
            extra: BTreeMap::new(),
        },
        sources,
        tracks,
        markers: Vec::new(),
        captions: None,
        extra: BTreeMap::new(),
    };
    tl.ensure_keys();

    // Blade 19 frames into the clip (19 * 25/30 = 15.833): right half has len 161 (needs 135 source frames), so in_frame must floor to 15.0 (not 16.0)
    let cut_out = run_commands(&tl, 49, &[], &[cmd("split", json!({}), None)]).expect("split");
    let right = &cut_out.edj.tracks["V1"].items[1];
    assert_eq!(right.len, 161);
    assert_eq!(right.in_frame, 15.0);

    // Head-trim inward by 19 frames via rippleStart: same tail-clamping applies
    let trim_out = run_commands(&tl, 49, &[], &[cmd("rippleStart", json!({}), None)]).expect("rippleStart");
    let trimmed = &trim_out.edj.tracks["V1"].items[0];
    assert_eq!(trimmed.len, 161);
    assert_eq!(trimmed.in_frame, 15.0);
}

#[test]
fn state_view_with_options_windows_clips_and_excludes_grade_details() {
    use filmcraft_creator_toolset::{EdjCamera, EdjGrade, StateViewOptions, state_view_with_options};

    let mut tl: EdjTimeline = serde_json::from_str(EDJ_FIXTURE).expect("parse fixture");
    tl.ensure_keys();
    // Add non-default framing + grade (grade must be excluded from details!)
    let v1_0 = &mut tl.tracks.get_mut("V1").expect("V1").items[0];
    v1_0.zoom = Some(1.35);
    v1_0.pan = Some(0.12);
    v1_0.grade = Some(EdjGrade { sat: 1.2, ..Default::default() });
    tl.sources.get_mut("cam").expect("cam").camera =
        Some(EdjCamera { on: true, curve: Some("slog3".to_string()), lut: None, from: None, extra: BTreeMap::new() });

    // Window 5.5..9.5s should only include V1:2 (5..10s) and preserve its global ref "V1:2"
    let view = state_view_with_options(
        &tl,
        150,
        None,
        None,
        &[],
        &StateViewOptions {
            from_s: Some(5.5),
            to_s: Some(9.5),
            include_details: true,
            include_markers: true,
            include_sources: true,
            include_speech_clips: true,
        },
    );

    assert_eq!(view["size"], json!([1080, 1920]));
    assert!(view["counts"]["clips"].as_u64().unwrap_or(0) >= 4);
    assert!(view["counts"]["markers"].as_u64().is_some());
    let v1_clips = view["tracks"]["V1"]["clips"].as_array().expect("V1 clips");
    assert_eq!(v1_clips.len(), 1);
    assert_eq!(v1_clips[0]["ref"], json!("V1:2"));
    assert_eq!(v1_clips[0]["src_key"], json!("cam"));

    // Unwindowed with details: check V1:1 has flat zoom/pan detail fields, and NO grade/camera/lut
    let full = state_view_with_options(
        &tl,
        0,
        None,
        None,
        &[],
        &StateViewOptions { from_s: None, to_s: None, include_details: true, include_markers: false, include_sources: true, include_speech_clips: true },
    );
    let v1_first = &full["tracks"]["V1"]["clips"][0];
    assert_eq!(v1_first["zoom"], json!(1.35));
    assert_eq!(v1_first["pan"], json!(0.12));
    assert!(v1_first.get("grade").is_none());
    assert!(v1_first.get("camera").is_none());
    assert!(full.get("markers").is_none());
    assert!(full["sources"]["cam"].is_object());
    assert!(full["speech_clips"].as_array().is_some_and(|a| !a.is_empty()));
}

#[test]
fn new_nle_run_commands_cover_place_swap_trim_slip_move_speed_audio_framing() {
    let mut tl: EdjTimeline = serde_json::from_str(EDJ_FIXTURE).expect("parse fixture");
    tl.ensure_keys();
    // Register a landscape video source for coverZoom (fixture timeline is 1080x1920 portrait)
    tl.sources.insert(
        "broll_v".to_string(),
        filmcraft_creator_toolset::EdjSource {
            path: Some("broll_v.mp4".to_string()),
            name: Some("broll_v.mp4".to_string()),
            version_id: Some("ver_broll".to_string()),
            fps: Some(25.0),
            dur: Some(200),
            w: Some(1920),
            h: Some(1080),
            ..Default::default()
        },
    );
    tl.sources.insert(
        "sfx_pop".to_string(),
        filmcraft_creator_toolset::EdjSource {
            path: Some("pop.wav".to_string()),
            name: Some("pop.wav".to_string()),
            version_id: Some("ver_pop".to_string()),
            fps: Some(25.0),
            dur: Some(25),
            ..Default::default()
        },
    );

    // 1. placeClip on new track V4 (with coverZoom) + audio SFX on A3
    let place_batch = vec![
        cmd("placeClip", json!({ "src": "broll_v", "track": "V4", "at": 1.0, "in": 0.4, "len": 2.0, "withAudio": false, "coverZoom": true }), None),
        cmd("placeClip", json!({ "src": "sfx_pop", "track": "A3", "at": 1.0, "gainDb": -6.0 }), None),
    ];
    let out1 = run_commands(&tl, 0, &[], &place_batch).expect("placeClip ok");
    let v4_clip = &out1.edj.tracks["V4"].items[0];
    assert_eq!(v4_clip.src, "broll_v");
    assert_eq!(v4_clip.rec, 25);
    assert_eq!(v4_clip.len, 50);
    assert_eq!(v4_clip.in_frame, 10.0);
    // Landscape 1920x1080 in 1080x1920 coverZoom is (1920/1080)^2 ≈ 3.1605
    assert!(v4_clip.zoom.unwrap_or(1.0) > 3.1);
    let a3_clip = &out1.edj.tracks["A3"].items[0];
    assert_eq!(a3_clip.src, "sfx_pop");
    assert_eq!(a3_clip.gain_db, Some(-6.0));

    // Invalid track id fails cleanly
    let bad_track = run_commands(&tl, 0, &[], &[cmd("placeClip", json!({ "src": "broll_v", "track": "V10", "at": 0.0 }), None)]);
    assert!(bad_track.is_err());

    // 2. trimClip (head -0.2s inward, tail -0.2s inward), slipClip, moveClip, setSpeed, setAudio, setFraming
    // Batch refs resolve against start_tl (V4:1) and moveClip preserves selection on the moved clip.
    let edit_batch = vec![
        cmd("trimClip", json!({ "head": -0.2, "tail": -0.2 }), Some(RefSpec::One("V4:1".to_string()))),
        cmd("slipClip", json!({ "delta": 0.4 }), Some(RefSpec::One("V4:1".to_string()))),
        cmd("moveClip", json!({ "at": 3.0, "track": "V5" }), Some(RefSpec::One("V4:1".to_string()))),
        cmd("setSpeed", json!({ "speed": 2.0 }), None),
        cmd("setFraming", json!({ "zoom": 1.25, "pan": 0.05, "tilt": -0.1 }), None),
        cmd("setAudio", json!({ "gainDb": -3.0, "fadeIn": 0.2, "fadeOut": 0.2, "muted": false }), Some(RefSpec::One("A3:1".to_string()))),
    ];
    let out2 = run_commands(&out1.edj, 0, &[], &edit_batch).expect("edit_batch ok");
    assert!(out2.edj.tracks["V4"].items.is_empty());
    let moved = &out2.edj.tracks["V5"].items[0];
    assert_eq!(moved.rec, 75); // 3.0s * 25fps
    // Initial len 50 -> head -5, tail -5 -> len 40 -> speed 2.0 -> len 20
    assert_eq!(moved.len, 20);
    // Initial in 10 -> +5 trim -> +10 slip = 25
    assert_eq!(moved.in_frame, 25.0);
    assert_eq!(moved.speed, Some(2.0));
    assert_eq!(moved.zoom, Some(1.25));
    assert_eq!(moved.pan, Some(0.05));
    assert_eq!(moved.tilt, Some(-0.1));

    let a3 = &out2.edj.tracks["A3"].items[0];
    assert_eq!(a3.gain_db, Some(-3.0));
    assert_eq!(a3.fade_in, Some(5));
    assert_eq!(a3.fade_out, Some(5));

    // 3. swapTake on V1:1 with shorter take (3.0s instead of 5.0s) ripples downstream V1:2 & A1:2
    let swap_batch = vec![cmd("swapTake", json!({ "src": "broll_v", "in": 0.0, "len": 3.0 }), Some(RefSpec::One("V1:1".to_string())))];
    let out3 = run_commands(&tl, 0, &[], &swap_batch).expect("swapTake ok");
    assert_eq!(out3.edj.tracks["V1"].items[0].src, "broll_v");
    assert_eq!(out3.edj.tracks["V1"].items[0].len, 75);
    assert_eq!(out3.edj.tracks["V1"].items[1].rec, 75); // shifted from 125 -> 75
    assert_eq!(out3.edj.tracks["A1"].items[0].src, "broll_v");
    assert_eq!(out3.edj.tracks["A1"].items[0].len, 75);
    assert_eq!(out3.edj.tracks["A1"].items[1].rec, 75);
    // V2 overlay untouched
    assert_eq!(out3.edj.tracks["V2"].items[0].rec, 40);
}

#[test]
fn audit_regressions_unknown_params_ripple_safety_kind_label_and_local_paths() {
    let mut tl: EdjTimeline = serde_json::from_str(EDJ_FIXTURE).expect("parse fixture");
    tl.ensure_keys();

    // 1. Unknown param key is rejected instead of silently ignored
    let unknown_param = run_commands(&tl, 0, &[], &[cmd("lowerUnderVoice", json!({ "track": 4, "by": 10.0 }), None)])
        .expect_err("unknown param must fail");
    assert!(unknown_param.contains("takes no by"), "unexpected error: {unknown_param}");

    // 2. StateViewOptions::validate rejects from_s > to_s
    let bad_opts = filmcraft_creator_toolset::StateViewOptions { from_s: Some(5.0), to_s: Some(2.0), ..Default::default() };
    assert!(bad_opts.validate().is_err());

    // 3. KeyProp::from_name accepts "volume" alias and state_view emits "gain_db"
    assert_eq!(KeyProp::from_name("volume"), Some(KeyProp::GainDb));
    let keyed = run_commands(&tl, 25, &[], &[cmd("key", json!({ "prop": "volume", "value": -4.0 }), Some(RefSpec::One("A1:1".to_string())))])
        .expect("volume alias ok");
    let detail_opts = filmcraft_creator_toolset::StateViewOptions { include_details: true, ..Default::default() };
    let view = filmcraft_creator_toolset::state_view_with_options(&keyed.edj, 25, None, None, &[], &detail_opts);
    assert!(view["tracks"]["A1"]["clips"][0]["keyframes"].get("gain_db").is_some());

    // 4. Negative ripple on V1 clamps overlay track V2 and keeps linked V2+A2 in sync
    let mut tl_col = tl.clone();
    tl_col.sources.insert(
        "broll_v".to_string(),
        filmcraft_creator_toolset::EdjSource { path: Some("broll.mp4".to_string()), fps: Some(25.0), dur: Some(200), w: Some(1920), h: Some(1080), ..Default::default() },
    );
    // V2:1 is [40..90]; place linked V2:2 + A2:1 at [125..165] (at old_end=125).
    // Shrinking V1:1 (0..125) by 60 frames must clamp V2:2 to 90 (delta -35) AND keep A2:1 at 90!
    let mut v2_2 = filmcraft_creator_toolset::EdjItem::new("broll_v", 125, 40, 0.0);
    v2_2.link = Some(filmcraft_creator_toolset::EdjLink::Num(99));
    let mut a2_1 = filmcraft_creator_toolset::EdjItem::new("broll_v", 125, 40, 0.0);
    a2_1.link = Some(filmcraft_creator_toolset::EdjLink::Num(99));
    tl_col.tracks.get_mut("V2").unwrap().items.truncate(1);
    tl_col.tracks.get_mut("V2").unwrap().items.push(v2_2);
    tl_col.tracks.insert("A2".to_string(), filmcraft_creator_toolset::EdjTrack { items: vec![a2_1], ..Default::default() });
    tl_col.ensure_keys();
    let out_col = run_commands(&tl_col, 0, &[], &[cmd("trimClip", json!({ "tail": -2.4 }), Some(RefSpec::One("V1:1".to_string())))])
        .expect("trimClip shrink ok");
    let v2 = &out_col.edj.tracks["V2"].items;
    let a2 = &out_col.edj.tracks["A2"].items;
    assert_eq!(v2[1].rec, 90, "V2:2 should clamp to end of V2:1 (90): {v2:?}");
    assert_eq!(a2[0].rec, 90, "linked A2:1 must move by the exact same clamped delta as V2:2: {a2:?}");

    // 5. Audio-only source rejected on V1 swapTake
    let mut tl_aud = tl.clone();
    tl_aud.sources.insert(
        "sfx_only".to_string(),
        filmcraft_creator_toolset::EdjSource { path: Some("boom.wav".to_string()), fps: Some(25.0), dur: Some(50), ..Default::default() },
    );
    let swap_aud = run_commands(&tl_aud, 0, &[], &[cmd("swapTake", json!({ "src": "sfx_only" }), Some(RefSpec::One("V1:1".to_string())))])
        .expect_err("audio-only swapTake on V1 must fail");
    assert!(swap_aud.contains("audio-only"), "unexpected error: {swap_aud}");

    // 6. source_kind_label classifies video/audio/image edge cases cleanly
    let mut tl_kind = tl.clone();
    tl_kind.sources.insert(
        "vid_no_dims".to_string(),
        filmcraft_creator_toolset::EdjSource { path: Some("clip.mp4".to_string()), fps: Some(25.0), dur: Some(50), ..Default::default() },
    );
    tl_kind.sources.insert(
        "wav_no_dims".to_string(),
        filmcraft_creator_toolset::EdjSource { path: Some("pop.wav".to_string()), fps: Some(25.0), dur: Some(50), ..Default::default() },
    );
    tl_kind.sources.insert(
        "zero_dur_audio".to_string(),
        filmcraft_creator_toolset::EdjSource { path: Some("live.m4a".to_string()), media_kind: Some("audio".to_string()), dur: Some(0), ..Default::default() },
    );
    tl_kind.sources.insert(
        "zero_w_only".to_string(),
        filmcraft_creator_toolset::EdjSource { path: Some("track.bin".to_string()), w: Some(0), dur: Some(50), ..Default::default() },
    );
    let src_view = filmcraft_creator_toolset::state_view_with_options(
        &tl_kind,
        0,
        None,
        None,
        &[],
        &filmcraft_creator_toolset::StateViewOptions { include_sources: true, ..Default::default() },
    );
    assert_eq!(src_view["sources"]["vid_no_dims"]["kind"], json!("video"));
    assert_eq!(src_view["sources"]["wav_no_dims"]["kind"], json!("audio"));
    assert_eq!(src_view["sources"]["zero_dur_audio"]["kind"], json!("audio"));
    assert_eq!(src_view["sources"]["zero_w_only"]["kind"], json!("audio"));
    assert!(!tl_kind.sources["zero_dur_audio"].is_still());

    // 7. EdjSource::strip_local_disk_paths preserves local:true + localPath on un-ingested local clips,
    //    strips host-injected file_path/proxy_path, and strips localPath when local != Some(true).
    let mut local_src: filmcraft_creator_toolset::EdjSource = serde_json::from_value(json!({
        "path": "a.mp4",
        "local": true,
        "localPath": "/tmp/a.mp4",
        "file_path": "/tmp/a.mp4",
        "proxy_path": "/tmp/p.mp4"
    }))
    .expect("parse local source");
    local_src.strip_local_disk_paths();
    assert_eq!(local_src.local, Some(true));
    assert_eq!(local_src.local_path.as_deref(), Some("/tmp/a.mp4"));
    assert!(!local_src.extra.contains_key("file_path"));
    assert!(!local_src.extra.contains_key("proxy_path"));

    let mut ingested_src: filmcraft_creator_toolset::EdjSource = serde_json::from_value(json!({
        "path": "b.mp4",
        "localPath": "/tmp/b.mp4",
        "file_path": "/tmp/b.mp4"
    }))
    .expect("parse ingested source");
    ingested_src.strip_local_disk_paths();
    assert!(ingested_src.local_path.is_none());
    assert!(!ingested_src.extra.contains_key("file_path"));

    // 8. moveClip moves linked overlay partner (V2 + A2) in sync, rejects same-track collision and V1-linked overlays
    let mut tl_link = tl.clone();
    tl_link.tracks.get_mut("V2").unwrap().items[0].link = Some(filmcraft_creator_toolset::EdjLink::Num(42));
    let mut a2_item = tl_link.tracks["V2"].items[0].clone();
    a2_item.handle = None;
    tl_link.tracks.insert(
        "A2".to_string(),
        filmcraft_creator_toolset::EdjTrack { items: vec![a2_item], ..Default::default() },
    );
    tl_link.ensure_keys();
    let moved = run_commands(&tl_link, 0, &[], &[cmd("moveClip", json!({ "at": 3.0, "track": "V4" }), Some(RefSpec::One("V2:1".to_string())))])
        .expect("linked overlay moveClip ok");
    assert_eq!(moved.edj.tracks["V4"].items[0].rec, 75);
    assert_eq!(moved.edj.tracks["A2"].items[0].rec, 75);

    // Reject moving onto linked partner's track (V2 -> V3 where V3 holds linked partner)
    let mut tl_same = tl.clone();
    tl_same.tracks.get_mut("V2").unwrap().items[0].link = Some(filmcraft_creator_toolset::EdjLink::Num(77));
    let mut v3_partner = tl_same.tracks["V2"].items[0].clone();
    v3_partner.handle = None;
    tl_same.tracks.insert("V3".to_string(), filmcraft_creator_toolset::EdjTrack { items: vec![v3_partner], ..Default::default() });
    tl_same.ensure_keys();
    let same_err = run_commands(&tl_same, 0, &[], &[cmd("moveClip", json!({ "track": "V3" }), Some(RefSpec::One("V2:1".to_string())))])
        .expect_err("moving onto linked partner track must fail");
    assert!(same_err.contains("linked partner"), "unexpected error: {same_err}");

    // Reject moving overlay clip linked to main track V1
    let mut tl_main_link = tl.clone();
    let v1_link = tl_main_link.tracks["V1"].items[0].link.clone().unwrap_or(filmcraft_creator_toolset::EdjLink::Num(1));
    tl_main_link.tracks.get_mut("V1").unwrap().items[0].link = Some(v1_link.clone());
    tl_main_link.tracks.get_mut("V2").unwrap().items[0].link = Some(v1_link);
    tl_main_link.ensure_keys();
    let main_err = run_commands(&tl_main_link, 0, &[], &[cmd("moveClip", json!({ "at": 3.0 }), Some(RefSpec::One("V2:1".to_string())))])
        .expect_err("moving overlay linked to V1 must fail");
    assert!(main_err.contains("main track"), "unexpected error: {main_err}");

    // 9. setSpeed rejects freeze-frame clips, handles speed:0.0 safely, and uses rounded speed for dur check
    let mut tl_freeze = tl.clone();
    tl_freeze.tracks.get_mut("V2").unwrap().items[0].freeze = Some(true);
    let freeze_err = run_commands(&tl_freeze, 0, &[], &[cmd("setSpeed", json!({ "speed": 2.0 }), Some(RefSpec::One("V2:1".to_string())))])
        .expect_err("freeze-frame setSpeed must fail");
    assert!(freeze_err.contains("freeze"), "unexpected error: {freeze_err}");

    let mut tl_zero = tl.clone();
    tl_zero.tracks.get_mut("V2").unwrap().items[0].speed = Some(0.0);
    let zero_ok = run_commands(&tl_zero, 0, &[], &[cmd("setSpeed", json!({ "speed": 1.3336 }), Some(RefSpec::One("V2:1".to_string())))])
        .expect("corrupt speed:0.0 falls back to 1.0");
    assert_eq!(zero_ok.edj.tracks["V2"].items[0].speed, Some(1.334));

    // 10. Muted A1 emits empty speech_clips instead of falling back to V1
    let mut tl_muted_a1 = tl.clone();
    tl_muted_a1.tracks.get_mut("A1").unwrap().mute = Some(true);
    let muted_view = filmcraft_creator_toolset::state_view_with_options(
        &tl_muted_a1,
        0,
        None,
        None,
        &[],
        &filmcraft_creator_toolset::StateViewOptions { include_speech_clips: true, ..Default::default() },
    );
    assert_eq!(muted_view["speech_clips"], json!([]));

    // 11. normalize rejects locked tracks and out-of-range LUFS targets
    let mut tl_lock = tl.clone();
    tl_lock.tracks.get_mut("A1").unwrap().locked = Some(true);
    let lock_err = run_commands(&tl_lock, 0, &[], &[cmd("normalize", json!({ "target": -16.0 }), Some(RefSpec::One("A1:1".to_string())))])
        .expect_err("normalize on locked track must fail");
    assert!(lock_err.contains("locked"), "unexpected error: {lock_err}");

    let range_err = run_commands(&tl, 0, &[], &[cmd("normalize", json!({ "target": 12.0 }), Some(RefSpec::One("A1:1".to_string())))])
        .expect_err("normalize out-of-range target must fail");
    assert!(range_err.contains("-60"), "unexpected error: {range_err}");

    // 12. trimClip / moveClip / setSpeed reject multi-clip selections
    let multi_err = run_commands(
        &tl,
        0,
        &[],
        &[cmd("trimClip", json!({ "tail": -0.2 }), Some(RefSpec::Many(vec!["V1:1".to_string(), "V1:2".to_string()])))],
    )
    .expect_err("trimClip with 2 refs must fail");
    assert!(multi_err.contains("one clip"), "unexpected error: {multi_err}");
}

#[test]
fn add_graphic_and_edit_graphic_commands_and_state_view_layers() {
    let tl: EdjTimeline = serde_json::from_str(EDJ_FIXTURE).expect("parse fixture");

    // 1. addGraphic auto-places on free track above occupied V2 and exposes graphic_layers in nle_state
    let added = run_commands(
        &tl,
        25,
        &[],
        &[cmd(
            "addGraphic",
            json!({
                "len": 2.0,
                "name": "Lower Third",
                "layers": [
                    { "kind": "shape", "name": "Bar", "shape": "rectangle", "size": [600, 110], "cornerRadius": 20, "fill": "#111318" },
                    { "kind": "text", "name": "Speaker", "text": "Andri Peetso", "size": 56, "fill": "#FFFFFF", "background": { "color": "#000000", "opacity": 40, "radius": 12 } }
                ]
            }),
            None,
        )],
    )
    .expect("addGraphic ok");

    // V2 (40..90) and V3 (10..135) are occupied in fixture, so [25..75] auto-tracks to V4
    assert_eq!(added.state["selection"], json!(["V4:1"]));
    let v4_clips = added.state["tracks"]["V4"]["clips"].as_array().expect("V4 clips");
    assert_eq!(v4_clips.len(), 1);
    let layers = v4_clips[0]["graphic_layers"].as_array().expect("graphic_layers summary");
    assert_eq!(layers.len(), 2);
    assert_eq!(layers[0]["kind"], json!("shape"));
    assert_eq!(layers[1]["kind"], json!("text"));
    assert_eq!(layers[1]["text"], json!("Andri Peetso"));
    let speaker_uid = layers[1]["uid"].as_u64().expect("speaker uid");

    // 2. editGraphic patches text layer by uid, adds a subtitle layer, and removes shape by name
    let edited = run_commands(
        &added.edj,
        25,
        &[],
        &[cmd(
            "editGraphic",
            json!({
                "name": "Updated Title",
                "layers": [
                    { "uid": speaker_uid, "text": "ANDRI PEETSO", "fill": "#5AD2FF" },
                    { "action": "add", "kind": "text", "name": "Role", "text": "Founder", "size": 36, "position": [540, 1240] }
                ],
                "removeLayers": ["Bar"]
            }),
            Some(RefSpec::One("V4:1".to_string())),
        )],
    )
    .expect("editGraphic ok");

    let detailed = filmcraft_creator_toolset::state_view_with_options(
        &edited.edj,
        25,
        None,
        None,
        &[],
        &filmcraft_creator_toolset::StateViewOptions { include_details: true, include_sources: true, ..Default::default() },
    );
    let v4_after = &detailed["tracks"]["V4"]["clips"][0];
    assert_eq!(v4_after["name"], json!("Updated Title"));
    let layers_after = v4_after["graphic_layers"].as_array().expect("layers after");
    assert_eq!(layers_after.len(), 2);
    assert_eq!(layers_after[0]["text"], json!("ANDRI PEETSO"));
    assert_eq!(layers_after[0]["fill"], json!("#5AD2FF"));
    assert_eq!(layers_after[1]["name"], json!("Role"));
    assert_eq!(layers_after[1]["text"], json!("Founder"));

    // 3. Guardrails: addGraphic refuses V1, editGraphic refuses non-graphic clip
    let v1_err = run_commands(&tl, 0, &[], &[cmd("addGraphic", json!({ "track": "V1", "text": "No" }), None)])
        .expect_err("addGraphic on V1 must fail");
    assert!(v1_err.contains("V2..V9"), "unexpected error: {v1_err}");

    let non_graphic_err = run_commands(&tl, 0, &[], &[cmd("editGraphic", json!({ "text": "Nope" }), Some(RefSpec::One("V1:1".to_string())))])
        .expect_err("editGraphic on video clip must fail");
    assert!(non_graphic_err.contains("not a native graphic clip"), "unexpected error: {non_graphic_err}");
}

