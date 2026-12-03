use std::collections::BTreeMap;

use serde_json::{Value, json};

use filmcraft_creator_toolset::{
    EdjTimeline, KeyProp, NleAudioContext, NleRunCommand, RefSpec, TransType, clip_of_ref,
    run_commands, run_commands_with_context, state_view,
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
        cmd(
            "key",
            json!({"prop": "zoom", "value": 1.4, "ease": "ease"}),
            Some(RefSpec::One("V1:1".to_string())),
        ),
        cmd("enable", json!({}), Some(RefSpec::One("V2:1".to_string()))),
        cmd("lock", json!({"track": "V3"}), None),
    ];

    let out1 = run_commands(&tl, 0, &[], &batch1).expect("batch1 ok");
    assert_eq!(out1.in_frame, Some(15));
    assert_eq!(out1.out_frame, Some(90));
    assert!(out1.edj.markers.iter().any(|m| {
        m.frame == 60 && m.name == "Punch Edited" && m.color == "Cyan"
    }));
    assert!(!out1.edj.markers.iter().any(|m| m.frame == 200));
    assert_eq!(
        out1.edj.sources["roll"].camera.as_ref().map(|c| c.on),
        Some(true)
    );
    assert_eq!(
        out1.edj.sources["roll"].camera.as_ref().and_then(|c| c.curve.as_deref()),
        Some("slog3")
    );
    assert_eq!(out1.edj.tracks["V2"].items[0].enabled, Some(false));
    assert_eq!(out1.edj.tracks["V3"].locked, Some(true));
    assert!(
        out1.edj.tracks["V1"].items[0]
            .keys
            .as_ref()
            .and_then(|k| k.get(&KeyProp::Zoom))
            .expect("zoom keys")
            .len()
            >= 3
    );

    // Batch 2: clearMarks + seek(2.4s = frame 60) + split V1:1 + transition on V2:2
    let batch2 = vec![
        cmd("clearMarks", json!({}), None),
        cmd("seek", json!({"seconds": 2.4}), None),
        cmd("split", json!({}), Some(RefSpec::One("V1:1".to_string()))),
        cmd(
            "transition",
            json!({"type": "dissolve", "frames": 10, "at": "center"}),
            Some(RefSpec::One("V2:2".to_string())),
        ),
    ];
    let out2 = run_commands_with_context(
        &tl,
        0,
        Some(10),
        Some(50),
        &[],
        &batch2,
        &NleAudioContext::default(),
    )
    .expect("batch2 ok");
    assert_eq!(out2.in_frame, None);
    assert_eq!(out2.out_frame, None);
    // V1 had 2 items; splitting V1:1 at frame 60 creates 3 items (0..60, 60..125, 125..250)
    assert_eq!(out2.edj.tracks["V1"].items.len(), 3);
    assert_eq!(out2.edj.tracks["V1"].items[0].len, 60);
    assert_eq!(out2.edj.tracks["V1"].items[1].rec, 60);
    assert_eq!(out2.edj.tracks["V1"].items[1].len, 65);
    // Linked A1:1 also split to stay in sync
    assert_eq!(out2.edj.tracks["A1"].items.len(), 3);
    assert_eq!(
        out2.edj.tracks["V2"].items[1].trans.as_ref().map(|t| t.kind),
        Some(TransType::Dissolve)
    );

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

    let audio_cmds = vec![
        cmd("normalize", json!({"target": -16.0}), Some(RefSpec::One("A1:1".to_string()))),
        cmd("lowerUnderVoice", json!({"track": 4, "by": 10.0}), None),
    ];
    let out = run_commands_with_context(&tl, 0, None, None, &[], &audio_cmds, &ctx)
        .expect("audio commands ok");
    // -22 LUFS normalized to -16 LUFS => +6 dB
    assert_eq!(out.edj.tracks["A1"].items[0].norm_db, Some(6.0));
    // Ducking keyframes written onto A4:1 gain_db
    assert!(
        out.edj.tracks["A4"].items[0]
            .keys
            .as_ref()
            .and_then(|k| k.get(&KeyProp::GainDb))
            .is_some_and(|ks| !ks.is_empty())
    );

    // Atomic error: second command references nonexistent clip -> entire batch fails cleanly
    let bad_batch = vec![
        cmd("markIn", json!({}), None),
        cmd("enable", json!({}), Some(RefSpec::One("V9:99".to_string()))),
    ];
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
        cmd(
            "key",
            json!({"prop": "zoom", "value": 1.25, "ease": "linear"}),
            Some(RefSpec::One("V1:1".to_string())),
        ),
    ];
    let out = run_commands(&tl, 0, &[], &batch).expect("key over duplicate-frame keys");
    let keys = out.edj.tracks["V1"].items[0]
        .keys
        .as_ref()
        .and_then(|k| k.get(&KeyProp::Zoom))
        .expect("zoom keys");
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
        filmcraft_creator_toolset::EdjTrack {
            items: vec![filmcraft_creator_toolset::EdjItem::new("clip25", 30, 180, 0.0)],
            ..Default::default()
        },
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


