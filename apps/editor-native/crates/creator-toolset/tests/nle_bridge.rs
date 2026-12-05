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
    // camera, key, enable, lock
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
        cmd("camera", json!({"pick": "slog3"}), Some(RefSpec::One("V2:1".to_string()))),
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
    assert_eq!(out1.edj.sources["roll"].camera.as_ref().map(|c| c.on), Some(true));
    assert_eq!(out1.edj.sources["roll"].camera.as_ref().and_then(|c| c.curve.as_deref()), Some("slog3"));
    assert_eq!(out1.edj.tracks["V2"].items[0].enabled, Some(false));
    assert_eq!(out1.edj.tracks["V3"].locked, Some(true));
    assert!(out1.edj.tracks["V1"].items[0].keys.as_ref().and_then(|k| k.get(&KeyProp::Zoom)).expect("zoom keys").len() >= 3);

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
        vec![cmd("normalize", json!({"target": -16.0}), Some(RefSpec::One("A1:1".to_string()))), cmd("lowerUnderVoice", json!({"track": 4, "by": 10.0}), None)];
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
