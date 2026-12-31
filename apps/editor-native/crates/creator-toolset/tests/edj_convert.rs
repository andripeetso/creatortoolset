use std::collections::BTreeMap;

use filmcraft_geom::Vec2;
use filmcraft_project::{
    Interpolation, Interpretation, ItemKind, Keyframe, Label, Marker, MarkerKind, MediaClip,
    MediaRef, ParamValue, TrackItem, Transition, TransitionAlign, effect, find_effect,
};
use filmcraft_time::Tick;
use serde_json::{Value, json};

use filmcraft_creator_toolset::{
    DraftMarker, DraftTimeline, EdjCrop, EdjGrade, EdjItem, EdjKey, EdjLink, EdjSource,
    EdjTimeline, EdjTrack, EdjTransition, KeyEase, KeyProp, LOCAL_PREFIX, MediaBinding, TransAlign,
    TransType, draft_to_edj, edj_color_to_label, edj_to_project_with_seq, fps_to_frame_rate,
    fractional_frame_to_tick, frame_to_tick, label_to_edj_color, project_to_edj, sequence_id,
    tick_to_frame,
};

const EDJ_FIXTURE: &str = include_str!("../../../../captions/contracts/edj.fixture.json");

#[test]
fn program_monitor_fits_draft_footage_before_zoom_and_rotation() {
    let draft: DraftTimeline = serde_json::from_value(json!({
        "name": "Portrait", "width": 1080, "height": 1920, "fps": 30,
        "sources": { "portrait": { "w": 2160, "h": 3840 }, "wide": { "w": 3840, "h": 2160 } },
        "tracks": { "V1": { "items": [
            { "src": "portrait", "rec": 0, "in": 0, "len": 30 },
            { "src": "portrait", "rec": 30, "in": 0, "len": 30, "zoom": 1.15 },
            { "src": "wide", "rec": 60, "in": 0, "len": 30, "rot": 90 },
            { "src": "wide", "rec": 90, "in": 0, "len": 30, "rot": 90, "zoom": 16.0 / 9.0 }
        ] } }
    }))
    .unwrap();
    let edj = draft_to_edj(&draft);
    let (project, id) = edj_to_project_with_seq(&edj, &BTreeMap::new(), "portrait").unwrap();
    let seq = project.sequence(id).unwrap();
    for (index, zoom) in [1.0, 1.15, 0.5625, 1.0].into_iter().enumerate() {
        let clip = &seq.video_tracks[0].items[index];
        let size = project.source_size(clip.item).unwrap();
        let matrix = filmcraft_render::motion_matrix(seq, clip, size, project.source_par(clip.item), Tick::ZERO);
        let bounds = matrix.bounds(&filmcraft_geom::Rect::new(0.0, 0.0, size.0.into(), size.1.into()));
        assert!((bounds.w - 1080.0 * zoom).abs() < 0.01 && (bounds.h - 1920.0 * zoom).abs() < 0.01, "clip {index}: {bounds:?}");
        assert!((bounds.x + bounds.w / 2.0 - 540.0).abs() < 0.01 && (bounds.y + bounds.h / 2.0 - 960.0).abs() < 0.01);
    }
    let saved = project_to_edj(&project, id, Some(&edj)).unwrap();
    assert_eq!(saved.tracks["V1"].items, edj.tracks["V1"].items);
}

#[test]
fn golden_fixture_serde_lossless_roundtrip() {
    let parsed: EdjTimeline = serde_json::from_str(EDJ_FIXTURE).expect("parse edj.fixture.json");
    assert_eq!(parsed.edj_version, Some(2));
    assert_eq!(parsed.timeline.name.as_deref(), Some("Tiny Acrobatics reel"));
    assert_eq!(parsed.timeline.fps, 25.0);
    assert_eq!(parsed.timeline.width, Some(1080));
    assert_eq!(parsed.timeline.height, Some(1920));
    assert_eq!(parsed.timeline.extra.get("start"), Some(&json!(90000)));
    assert_eq!(parsed.timeline.duration, Some(250));
    assert_eq!(parsed.sources.len(), 4);
    assert_eq!(parsed.tracks.len(), 5);
    assert_eq!(parsed.markers.len(), 3);
    assert!(parsed.captions.is_some());
    assert_eq!(parsed.extra.get("project"), Some(&json!("Tiny Acrobatics")));
    assert_eq!(parsed.extra.get("draft"), Some(&json!("v2")));
    assert_eq!(parsed.extra.get("words"), Some(&json!([])));

    let orig_val: Value = serde_json::from_str(EDJ_FIXTURE).expect("parse fixture value");
    let rt_val: Value = serde_json::to_value(&parsed).expect("serialize edj back to value");
    assert_json_equiv(&rt_val, &orig_val, "$");
}

fn assert_json_equiv(a: &Value, b: &Value, path: &str) {
    match (a, b) {
        (Value::Number(na), Value::Number(nb)) => {
            let fa = na.as_f64().expect("num a");
            let fb = nb.as_f64().expect("num b");
            assert!((fa - fb).abs() < 1e-9, "mismatch at {path}: {fa} != {fb}");
        }
        (Value::Array(aa), Value::Array(ab)) => {
            assert_eq!(aa.len(), ab.len(), "array len mismatch at {path}");
            for (i, (xa, xb)) in aa.iter().zip(ab.iter()).enumerate() {
                assert_json_equiv(xa, xb, &format!("{path}[{i}]"));
            }
        }
        (Value::Object(oa), Value::Object(ob)) => {
            assert_eq!(oa.len(), ob.len(), "object keys mismatch at {path}: {oa:?} vs {ob:?}");
            for (k, va) in oa {
                let vb = ob.get(k).unwrap_or_else(|| panic!("missing key {path}.{k}"));
                assert_json_equiv(va, vb, &format!("{path}.{k}"));
            }
        }
        _ => assert_eq!(a, b, "mismatch at {path}"),
    }
}

#[test]
fn golden_fixture_project_roundtrip_preserves_all_semantics() {
    let edj: EdjTimeline = serde_json::from_str(EDJ_FIXTURE).expect("parse fixture");
    let mut bindings = BTreeMap::new();
    bindings.insert(
        "cam".to_string(),
        MediaBinding {
            file_path: "/local/cache/cam.mp4".to_string(),
            proxy_path: Some("/local/cache/cam_proxy.mp4".to_string()),
            has_audio: Some(true),
            sample_rate: Some(48_000),
            channels: Some(2),
        },
    );

    let (proj, seq_id) = edj_to_project_with_seq(&edj, &bindings, "Tiny Acrobatics")
        .expect("convert edj to filmcraft project");
    assert_eq!(sequence_id(&proj), Some(seq_id));

    let seq = proj.sequence(seq_id).expect("sequence exists");
    assert_eq!(seq.settings.width, 1080);
    assert_eq!(seq.settings.height, 1920);
    assert_eq!(seq.settings.frame_rate, fps_to_frame_rate(25.0));
    assert_eq!(seq.video_tracks.len(), 3);
    assert_eq!(seq.audio_tracks.len(), 2);
    assert_eq!(seq.video_tracks[0].name, "TALENT");
    assert_eq!(seq.video_tracks[1].name, "B-ROLL");
    assert_eq!(seq.video_tracks[2].name, "MOTION GRAPHICS");
    assert_eq!(seq.audio_tracks[0].name, "VO");
    assert_eq!(seq.audio_tracks[1].name, "MUSIC");
    assert_eq!(seq.markers.len(), 3);

    // Round-trip both with `base = Some(&edj)` and `base = None` (pure sidecar recovery).
    for use_base in [true, false] {
        let rt = project_to_edj(&proj, seq_id, use_base.then_some(&edj))
            .expect("convert filmcraft project back to edj");
        assert_fixture_header_and_sources(&rt);
        assert_fixture_video_tracks(&rt);
        assert_fixture_audio_and_markers(&rt, &edj);
    }
}

fn assert_fixture_header_and_sources(rt: &EdjTimeline) {
    assert_eq!(rt.edj_version, Some(2));
    assert_eq!(rt.timeline.name.as_deref(), Some("Tiny Acrobatics reel"));
    assert_eq!(rt.timeline.fps, 25.0);
    assert_eq!(rt.timeline.width, Some(1080));
    assert_eq!(rt.timeline.height, Some(1920));
    assert_eq!(rt.timeline.extra.get("start"), Some(&json!(90000)));
    assert_eq!(rt.extra.get("project"), Some(&json!("Tiny Acrobatics")));
    assert_eq!(rt.extra.get("draft"), Some(&json!("v2")));

    let cam = rt.sources.get("cam").expect("cam source");
    assert_eq!(cam.path.as_deref(), Some("/m/cam.mp4"));
    assert_eq!(cam.camera.as_ref().and_then(|c| c.curve.as_deref()), Some("slog3"));
    assert_eq!(cam.camera.as_ref().map(|c| c.on), Some(true));

    let roll = rt.sources.get("roll").expect("roll source");
    assert_eq!(roll.camera.as_ref().and_then(|c| c.lut.as_deref()), Some("lut_ab12"));
    assert_eq!(roll.camera.as_ref().map(|c| c.on), Some(false));

    let title = rt.sources.get("title").expect("title source");
    assert_eq!(title.kind.as_deref(), Some("design"));
    assert_eq!(title.design.as_deref(), Some("d_tiny01"));
    assert_eq!(title.frame.as_deref(), Some("f1"));
}

fn assert_fixture_video_tracks(rt: &EdjTimeline) {
    let v1 = &rt.tracks.get("V1").expect("V1").items;
    assert_eq!(v1.len(), 2);
    assert_eq!(v1[0].src, "cam");
    assert_eq!(v1[0].rec, 0);
    assert_eq!(v1[0].len, 125);
    assert_eq!(v1[0].in_frame, 200.0);
    assert_eq!(v1[0].link, Some(EdjLink::Num(1)));
    assert_eq!(v1[0].extra.get("line"), Some(&json!("L01")));
    assert_eq!(v1[0].extra.get("why"), Some(&json!("the hook")));

    let v1_keys = v1[0].keys.as_ref().expect("V1[0] keys");
    assert_eq!(
        v1_keys.get(&KeyProp::Zoom),
        Some(&vec![EdjKey(200.0, 1.0, KeyEase::Ease), EdjKey(400.0, 1.3, KeyEase::Linear)])
    );
    assert_eq!(
        v1_keys.get(&KeyProp::Pan),
        Some(&vec![EdjKey(250.0, 0.0, KeyEase::Linear), EdjKey(350.0, 40.0, KeyEase::Hold)])
    );
    assert_eq!(
        v1_keys.get(&KeyProp::Tilt),
        Some(&vec![EdjKey(200.0, 0.0, KeyEase::Hold), EdjKey(300.0, -20.0, KeyEase::Ease)])
    );

    let g = v1[0].grade.as_ref().expect("V1[0] grade");
    assert_eq!(g.lift, [0.01, 0.0, 0.0]);
    assert_eq!(g.gamma, [0.0, 0.02, 0.0]);
    assert_eq!(g.gain, [1.05, 1.0, 0.98]);
    assert_eq!(g.contrast, 1.1);
    assert_eq!(g.pivot, 0.435);
    assert_eq!(g.sat, 1.05);

    assert_eq!(v1[1].speed, Some(1.5));
    assert_eq!(
        v1[1].trans,
        Some(EdjTransition { kind: TransType::Dissolve, len: 12, at: TransAlign::Center, extra: BTreeMap::new() })
    );

    let v2 = &rt.tracks.get("V2").expect("V2").items;
    assert_eq!(v2.len(), 3);
    assert_eq!(
        v2[0].keys.as_ref().and_then(|k| k.get(&KeyProp::Rot)),
        Some(&vec![EdjKey(100.0, 0.0, KeyEase::Linear), EdjKey(149.0, 5.0, KeyEase::Linear)])
    );
    assert_eq!(
        v2[1].trans,
        Some(EdjTransition { kind: TransType::DipBlack, len: 10, at: TransAlign::Start, extra: BTreeMap::new() })
    );
    assert_eq!(
        v2[2].trans,
        Some(EdjTransition { kind: TransType::DipWhite, len: 8, at: TransAlign::End, extra: BTreeMap::new() })
    );

    let v3 = &rt.tracks.get("V3").expect("V3").items;
    assert_eq!(
        v3[0].keys.as_ref().and_then(|k| k.get(&KeyProp::Opacity)),
        Some(&vec![
            EdjKey(0.0, 0.0, KeyEase::Ease),
            EdjKey(12.0, 1.0, KeyEase::Hold),
            EdjKey(113.0, 1.0, KeyEase::Ease),
            EdjKey(125.0, 0.0, KeyEase::Linear),
        ])
    );
}

fn assert_fixture_audio_and_markers(rt: &EdjTimeline, orig: &EdjTimeline) {
    let a1 = &rt.tracks.get("A1").expect("A1").items;
    assert_eq!(a1.len(), 2);
    assert_eq!(a1[0].norm_db, Some(-3.2));
    assert_eq!(a1[0].link, Some(EdjLink::Num(1)));
    assert_eq!(a1[1].norm_db, Some(-2.5));
    assert_eq!(a1[1].speed, Some(1.5));
    assert_eq!(
        a1[1].trans,
        Some(EdjTransition { kind: TransType::Crossfade, len: 12, at: TransAlign::Center, extra: BTreeMap::new() })
    );

    let a4 = &rt.tracks.get("A4").expect("A4").items;
    assert_eq!(a4.len(), 1);
    assert_eq!(a4[0].gain_db, Some(-18.0));
    assert_eq!(
        a4[0].keys.as_ref().and_then(|k| k.get(&KeyProp::GainDb)),
        Some(&vec![
            EdjKey(0.0, -30.0, KeyEase::Linear),
            EdjKey(25.0, -18.0, KeyEase::Hold),
            EdjKey(200.0, -18.0, KeyEase::Linear),
            EdjKey(250.0, -40.0, KeyEase::Linear),
        ])
    );

    assert_eq!(rt.markers.len(), 3);
    assert_eq!(rt.markers[0].frame, 0);
    assert_eq!(rt.markers[0].name, "L01 Hook");
    assert_eq!(rt.markers[0].color, "Blue");
    assert_eq!(rt.markers[1].frame, 125);
    assert_eq!(rt.markers[1].color, "Lavender");
    assert_eq!(rt.markers[1].note.as_deref(), Some("the roll lands here"));
    assert_eq!(rt.markers[1].dur, Some(25));
    assert_eq!(rt.markers[2].frame, 200);
    assert_eq!(rt.markers[2].color, "Red");
    assert_eq!(rt.markers[2].note.as_deref(), Some(""));
    assert_eq!(rt.captions, orig.captions);
}

#[test]
fn shot_list_and_extra_fields_survive_project_roundtrip() {
    let raw = json!({
        "edj_version": 2,
        "custom_root_field": {"hello": "world"},
        "timeline": { "name": "Shot List Test", "fps": 25, "width": 1080, "height": 1920 },
        "sources": {
            "local_cam": {
                "path": "local_cam.mov",
                "fps": 25,
                "dur": 500,
                "w": 1920,
                "h": 1080,
                "local": true,
                "localPath": "/Users/test/Movies/cam.mov",
                "localSize": 1234567,
                "source_extra": 42
            }
        },
        "tracks": {
            "V1": {
                "name": "A-ROLL",
                "mute": true,
                "locked": true,
                "track_extra": "kept",
                "items": [{
                    "src": "local_cam",
                    "rec": 0,
                    "len": 100,
                    "in": 10,
                    "freeze": true,
                    "rev": true,
                    "enabled": false,
                    "fade_in": 6,
                    "fade_out": 8,
                    "crop": [0.1, 0.2, 0.05, 0.05],
                    "frame": "closeup",
                    "under": {"src": "local_cam", "in": 50},
                    "split": [{"src": "local_cam", "in": 70}],
                    "focus": [0.5, 0.3],
                    "path": "M0,0 L10,10",
                    "fx": ["glow"],
                    "look": "film_kodak",
                    "ramp": {"in": 1.0, "out": 2.0},
                    "enter": "slide_up",
                    "processing": {"denoise": true},
                    "item_extra": {"nested": true}
                }]
            }
        },
        "markers": [
            { "frame": 25, "name": "Beat", "color": "Cyan", "marker_extra": "ok" }
        ]
    });

    let edj: EdjTimeline = serde_json::from_value(raw).expect("parse shot-list edj");
    let (proj, seq_id) = edj_to_project_with_seq(&edj, &BTreeMap::new(), "Shot List")
        .expect("edj -> project");
    let rt = project_to_edj(&proj, seq_id, Some(&edj)).expect("project -> edj");

    assert_eq!(rt.extra.get("custom_root_field"), Some(&json!({"hello": "world"})));
    let src = rt.sources.get("local_cam").expect("local_cam source");
    assert_eq!(src.local, Some(true));
    assert_eq!(src.local_path.as_deref(), Some("/Users/test/Movies/cam.mov"));
    assert_eq!(src.local_size, Some(1_234_567));
    assert_eq!(src.extra.get("source_extra"), Some(&json!(42)));

    let v1 = rt.tracks.get("V1").expect("V1 track");
    assert_eq!(v1.mute, Some(true));
    assert_eq!(v1.locked, Some(true));
    assert_eq!(v1.extra.get("track_extra"), Some(&json!("kept")));

    let item = &v1.items[0];
    assert_eq!(item.freeze, Some(true));
    assert_eq!(item.rev, Some(true));
    assert_eq!(item.enabled, Some(false));
    assert_eq!(item.fade_in, Some(6));
    assert_eq!(item.fade_out, Some(8));
    assert_eq!(item.crop, Some(EdjCrop::Rect([0.1, 0.2, 0.05, 0.05])));
    assert_eq!(item.extra.get("frame"), Some(&json!("closeup")));
    assert_eq!(item.extra.get("under"), Some(&json!({"src": "local_cam", "in": 50})));
    assert_eq!(item.extra.get("split"), Some(&json!([{"src": "local_cam", "in": 70}])));
    assert_eq!(item.extra.get("focus"), Some(&json!([0.5, 0.3])));
    assert_eq!(item.extra.get("path"), Some(&json!("M0,0 L10,10")));
    assert_eq!(item.extra.get("fx"), Some(&json!(["glow"])));
    assert_eq!(item.extra.get("look"), Some(&json!("film_kodak")));
    assert_eq!(item.extra.get("ramp"), Some(&json!({"in": 1.0, "out": 2.0})));
    assert_eq!(item.extra.get("enter"), Some(&json!("slide_up")));
    assert_eq!(
        item.processing.as_ref().and_then(|p| p.get("denoise")),
        Some(&json!(true))
    );
    assert_eq!(item.extra.get("item_extra"), Some(&json!({"nested": true})));

    assert_eq!(rt.markers[0].color, "Cyan");
    assert_eq!(rt.markers[0].extra.get("marker_extra"), Some(&json!("ok")));
}

#[test]
fn filmcraft_project_mutations_reflect_in_exported_edj() {
    let edj: EdjTimeline = serde_json::from_str(EDJ_FIXTURE).expect("parse fixture");
    let (mut proj, seq_id) =
        edj_to_project_with_seq(&edj, &BTreeMap::new(), "Edit Test").expect("to project");

    let v1_clip0 = proj.sequence(seq_id).expect("seq").video_tracks[0].items[0].clone();
    let v1_clip0_media_id = v1_clip0.item;

    let new_clip_id = proj.alloc_id();
    let new_clip_id_2 = proj.alloc_id();
    let new_trans_id = proj.alloc_id();
    let new_marker_id = proj.alloc_id();
    let new_track_id = proj.alloc_id();

    let new_media = MediaClip {
        media: MediaRef::File { path: "/m/extra.mp4".to_string() },
        info: filmcraft_media::MediaInfo {
            name: "extra.mp4".to_string(),
            kind: filmcraft_media::MediaKind::Movie,
            duration: frame_to_tick(200, 25.0),
            video: Some(filmcraft_media::VideoStreamInfo {
                width: 1920,
                height: 1080,
                frame_rate: fps_to_frame_rate(25.0),
                par: (1, 1),
                codec: String::new(),
                pixel_format: String::new(),
                color: filmcraft_color::ColorInfo::REC709,
                has_alpha: false,
                bitrate: None,
                hdr: None,
                color_assumed: None,
            }),
            audio_streams: Vec::new(),
            container: String::new(),
            start_timecode: None,
            file_size: None,
        },
        interpret: Interpretation::default(),
        mark_in: None,
        mark_out: None,
        markers: Vec::new(),
        offline: false,
        proxy: None,
        identity: None,
    };
    let extra_item_id =
        proj.add_item("extra", Label::Iris, ItemKind::Media(Box::new(new_media)), None);

    {
        let seq = proj.sequence_mut(seq_id).expect("seq mut");

        // Mutate V1[0]
        let c0 = &mut seq.video_tracks[0].items[0];
        c0.start = frame_to_tick(10, 25.0);
        c0.duration = frame_to_tick(100, 25.0);
        c0.source_in = frame_to_tick(220, 50.0); // cam is 50fps
        c0.speed = 2.0;
        c0.enabled = false;
        for fx in &mut c0.effects {
            if fx.effect == "motion" {
                if let Some(p) = fx.param_mut("scale") {
                    p.value = ParamValue::Float(150.0);
                    p.keyframes.clear();
                }
                if let Some(p) = fx.param_mut("position") {
                    p.value = ParamValue::Vec2(Vec2::new(600.0, 900.0));
                    p.keyframes.clear();
                }
                if let Some(p) = fx.param_mut("rotation") {
                    p.value = ParamValue::Float(-15.0);
                    p.keyframes.clear();
                }
            } else if fx.effect == "opacity"
                && let Some(p) = fx.param_mut("opacity")
            {
                p.value = ParamValue::Float(75.0);
                p.keyframes.clear();
            }
        }

        // Delete V2[1] (the middle B-roll clip)
        seq.video_tracks[1].items.remove(1);

        // Append a new clip on V1 using `v1_clip0_media_id`
        let split_cid = filmcraft_project::ClipId(new_clip_id);
        let mut split_half = TrackItem {
            id: split_cid,
            item: v1_clip0_media_id,
            name: "cam_split".to_string(),
            start: frame_to_tick(250, 25.0),
            duration: frame_to_tick(50, 25.0),
            source_in: frame_to_tick(500, 50.0),
            speed: 1.0,
            reverse: false,
            enabled: true,
            link: None,
            effects: effect::intrinsic_video(),
            ..v1_clip0.clone()
        };
        split_half.frame_hold = None;
        let prev_cid = seq.video_tracks[0].items[1].id;
        seq.video_tracks[0].items.push(split_half);

        // Add a dip-to-black transition on V1[2] (at rec=250)
        seq.video_tracks[0].transitions.push(Transition {
            id: filmcraft_project::TransitionId(new_trans_id),
            effect: find_effect("dip_to_black").expect("dip_to_black").instance(),
            start: frame_to_tick(250, 25.0),
            duration: frame_to_tick(10, 25.0),
            from: Some(prev_cid),
            to: Some(split_cid),
            align: TransitionAlign::StartAtCut,
            reverse: false,
        });

        // Add a brand-new video track V4 with our newly added media item
        let mut v4 = filmcraft_project::Track::new(
            filmcraft_project::TrackId(new_track_id),
            filmcraft_project::TrackKind::Video,
            "OVERLAY".to_string(),
        );
        v4.items.push(TrackItem {
            id: filmcraft_project::ClipId(new_clip_id_2),
            item: extra_item_id,
            name: "extra".to_string(),
            start: frame_to_tick(20, 25.0),
            duration: frame_to_tick(40, 25.0),
            source_in: Tick::ZERO,
            speed: 1.0,
            reverse: false,
            enabled: true,
            link: None,
            effects: effect::intrinsic_video(),
            ..v1_clip0
        });
        seq.video_tracks.push(v4);

        // Mutate A4[0] gain_db from -18 -> -12
        seq.audio_tracks[1].items[0].gain_db = -12.0;

        // Edit marker 0, delete marker 2, add a new marker
        seq.markers[0].name = "Updated Hook".to_string();
        seq.markers[0].color = Label::Green;
        seq.markers.remove(2);
        seq.markers.push(Marker {
            url: String::new(),
            author: String::new(),
            custom_color: None,
            id: filmcraft_project::MarkerId(new_marker_id),
            start: frame_to_tick(180, 25.0),
            duration: frame_to_tick(10, 25.0),
            name: "New Beat".to_string(),
            comment: "fresh".to_string(),
            color: Label::Yellow,
            kind: MarkerKind::Comment,
        });
    }

    let exported = project_to_edj(&proj, seq_id, Some(&edj)).expect("export mutated edj");
    assert_mutated_edj(&exported);
}

fn assert_mutated_edj(exported: &EdjTimeline) {
    // Verify V1[0] mutations
    let v1 = &exported.tracks.get("V1").expect("V1").items;
    assert_eq!(v1.len(), 3);
    assert_eq!(v1[0].rec, 10);
    assert_eq!(v1[0].len, 100);
    assert_eq!(v1[0].in_frame, 220.0);
    assert_eq!(v1[0].speed, Some(2.0));
    assert_eq!(v1[0].enabled, Some(false));
    // A 150% fitted scale for a 16:9 source on 9:16 V1 is 1.5 × (9/16)² in cover units.
    assert!((v1[0].zoom.unwrap() * (16.0_f64 / 9.0).powi(2) - 1.5).abs() < 2e-6);
    assert_eq!(v1[0].pan, Some(60.0)); // 600 - 1080/2
    assert_eq!(v1[0].tilt, Some(60.0)); // 1920/2 - 900
    assert_eq!(v1[0].rot, Some(15.0));
    assert_eq!(v1[0].opacity, Some(0.75));
    assert!(v1[0].keys.is_none());

    // Verify new split clip & transition on V1[2]
    assert_eq!(v1[2].src, "cam");
    assert_eq!(v1[2].rec, 250);
    assert_eq!(v1[2].len, 50);
    assert_eq!(v1[2].in_frame, 500.0);
    assert_eq!(
        v1[2].trans,
        Some(EdjTransition {
            kind: TransType::DipBlack,
            len: 10,
            at: TransAlign::Start,
            extra: BTreeMap::new(),
        })
    );

    assert_mutated_tracks_and_markers(exported);
}

fn assert_mutated_tracks_and_markers(exported: &EdjTimeline) {
    // Verify V2 deletion, V4 new track & synthesized source, A4 gain_db, and markers
    assert_eq!(exported.tracks.get("V2").expect("V2").items.len(), 2);
    let v4 = exported.tracks.get("V4").expect("V4 track");
    assert_eq!(v4.name.as_deref(), Some("OVERLAY"));
    assert_eq!(v4.items.len(), 1);
    assert_eq!(v4.items[0].rec, 20);
    assert_eq!(v4.items[0].len, 40);
    let synth_src = exported
        .sources
        .get(&v4.items[0].src)
        .expect("synthesized source registered");
    assert_eq!(synth_src.path.as_deref(), Some("/m/extra.mp4"));

    assert_eq!(exported.tracks.get("A4").expect("A4").items[0].gain_db, Some(-12.0));

    assert_eq!(exported.markers.len(), 3);
    assert_eq!(exported.markers[0].name, "Updated Hook");
    assert_eq!(exported.markers[0].color, "Green");
    assert_eq!(exported.markers[2].frame, 180);
    assert_eq!(exported.markers[2].name, "New Beat");
    assert_eq!(exported.markers[2].color, "Yellow");
    assert_eq!(exported.markers[2].note.as_deref(), Some("fresh"));
    assert_eq!(exported.markers[2].dur, Some(10));
}

#[test]
fn draft_timeline_roundtrip_and_color_bijection() {
    let mut sources = BTreeMap::new();
    sources.insert(
        "cam".to_string(),
        EdjSource {
            path: Some("/m/cam.mp4".to_string()),
            fps: Some(25.0),
            dur: Some(300),
            w: Some(1920),
            h: Some(1080),
            ..EdjSource::default()
        },
    );
    let mut item = EdjItem::new("cam", 0, 100, 10.0);
    item.grade = Some(EdjGrade { contrast: 1.15, ..EdjGrade::default() });
    let mut tracks = BTreeMap::new();
    tracks.insert(
        "V1".to_string(),
        EdjTrack {
            name: Some("TALENT".to_string()),
            items: vec![item],
            ..EdjTrack::default()
        },
    );

    let draft = DraftTimeline {
        name: "My Draft".to_string(),
        fps: 25.0,
        width: 1080,
        height: 1920,
        sources,
        tracks,
        markers: vec![DraftMarker {
            rec: 0,
            name: "L01".to_string(),
            color: "MAGENTA".to_string(),
            note: "hook".to_string(),
            dur: Some(12),
            extra: BTreeMap::new(),
        }],
        processing: None,
        extra: BTreeMap::new(),
    };

    let edj = draft_to_edj(&draft);
    assert_eq!(edj.edj_version_needed(), 2);
    assert_eq!(edj.timeline.fps, 25.0);
    assert_eq!(edj.markers[0].color, "Lavender");

    // Verify every Resolve marker color maps bijectively to FilmCraft Label
    for color in ["Red", "Yellow", "Green", "Cyan", "Blue", "Purple", "Pink", "Lavender"] {
        let label = edj_color_to_label(color);
        assert_eq!(label_to_edj_color(label), color);
    }

    // Verify exact frame <-> tick conversion across common framerates
    for fps in [23.976, 24.0, 25.0, 29.97, 30.0, 50.0, 60.0] {
        for f in [0_i64, 1, 24, 125, 1000, 90000] {
            let t = frame_to_tick(f, fps);
            assert_eq!(tick_to_frame(t, fps), f, "fps={fps} frame={f}");
        }
    }

    let (proj, seq_id) = edj_to_project_with_seq(&edj, &BTreeMap::new(), "Draft").expect("edj_to_project_with_seq");
    assert_eq!(sequence_id(&proj), Some(seq_id));
}

fn kf_float(time: Tick, val: f64, interp: Interpolation) -> Keyframe {
    let mut kf = Keyframe::new(time, ParamValue::Float(val));
    kf.interp = interp;
    kf
}

#[test]
fn edited_keyframes_and_lumetri_roundtrip_to_edj() {
    let edj: EdjTimeline = serde_json::from_str(EDJ_FIXTURE).expect("parse fixture");
    let (mut proj, seq_id) = edj_to_project_with_seq(&edj, &BTreeMap::new(), "Edit Keys").expect("import");
    let fps = edj.fps();

    {
        let seq = proj.sequence_mut(seq_id).expect("seq");
        // Edit V1[0] Motion scale & opacity keyframes + Lumetri contrast/saturation
        let clip = &mut seq.video_tracks[0].items[0];
        let motion = clip.effects.iter_mut().find(|e| e.effect == "motion").expect("motion");
        if let Some(scale) = motion.param_mut("scale") {
            scale.keyframes = vec![
                kf_float(frame_to_tick(0, fps), 110.0, Interpolation::Linear),
                kf_float(frame_to_tick(50, fps), 140.0, Interpolation::Bezier),
            ];
        }
        if let Some(rot) = motion.param_mut("rotation") {
            rot.keyframes = vec![kf_float(frame_to_tick(10, fps), -5.0, Interpolation::Hold)];
        }
        let op = clip.effects.iter_mut().find(|e| e.effect == "opacity").expect("opacity");
        if let Some(p) = op.param_mut("opacity") {
            p.keyframes = vec![
                kf_float(frame_to_tick(0, fps), 50.0, Interpolation::Linear),
                kf_float(frame_to_tick(25, fps), 100.0, Interpolation::Linear),
            ];
        }
        let lumetri = clip.effects.iter_mut().find(|e| e.effect == "lumetri").expect("lumetri");
        if let Some(c) = lumetri.param_mut("contrast") {
            c.value = ParamValue::Float(25.0);
        }
        if let Some(s) = lumetri.param_mut("saturation") {
            s.value = ParamValue::Float(130.0);
        }

        // Edit A4[0] volume keyframes
        let music = &mut seq.audio_tracks[1].items[0];
        let vol = music.effects.iter_mut().find(|e| e.effect == "volume").expect("volume");
        if let Some(lvl) = vol.param_mut("level") {
            lvl.keyframes = vec![
                kf_float(frame_to_tick(0, fps), -6.0, Interpolation::Linear),
                kf_float(frame_to_tick(50, fps), -18.0, Interpolation::Bezier),
            ];
        }
    }

    let exported = project_to_edj(&proj, seq_id, Some(&edj)).expect("export");
    let v1_0 = &exported.tracks["V1"].items[0];
    let keys = v1_0.keys.as_ref().expect("v1_0 keys");
    let zoom_keys = keys.get(&KeyProp::Zoom).expect("zoom keys");
    assert_eq!(zoom_keys.len(), 2);
    assert!((zoom_keys[0].1 - 1.1).abs() < 1e-6);
    assert!((zoom_keys[1].1 - 1.4).abs() < 1e-6);
    assert_eq!(zoom_keys[1].2, KeyEase::Ease);

    let rot_keys = keys.get(&KeyProp::Rot).expect("rot keys");
    assert_eq!(rot_keys.len(), 1);
    assert!((rot_keys[0].1 - 5.0).abs() < 1e-6);
    assert_eq!(rot_keys[0].2, KeyEase::Hold);

    let op_keys = keys.get(&KeyProp::Opacity).expect("opacity keys");
    assert_eq!(op_keys.len(), 2);
    assert!((op_keys[0].1 - 0.5).abs() < 1e-6);
    assert!((op_keys[1].1 - 1.0).abs() < 1e-6);

    let grade = v1_0.grade.as_ref().expect("grade");
    assert!((grade.contrast - 1.25).abs() < 1e-6);
    assert!((grade.sat - 1.30).abs() < 1e-6);

    let a4_keys = exported.tracks["A4"].items[0].keys.as_ref().expect("a4 keys");
    let gain_keys = a4_keys.get(&KeyProp::GainDb).expect("gain_db keys");
    assert_eq!(gain_keys.len(), 2);
    assert!((gain_keys[0].1 - (-6.0)).abs() < 1e-6);
    assert!((gain_keys[1].1 - (-18.0)).abs() < 1e-6);
}

#[test]
fn razor_split_preserves_sidecar_grade_crop_extra_and_norm_db() {
    let mut edj: EdjTimeline = serde_json::from_str(EDJ_FIXTURE).expect("parse fixture");
    // Give V1[0] a crop, grade, and extra field, and A1[0] norm_db = -3.0 + gain_db = -2.0
    edj.tracks.get_mut("V1").expect("V1").items[0].crop = Some(EdjCrop::Rect([0.05, 0.1, 0.05, 0.1]));
    edj.tracks.get_mut("V1").expect("V1").items[0].extra.insert("shot_note".to_string(), json!("hero"));
    edj.tracks.get_mut("A1").expect("A1").items[0].norm_db = Some(-3.0);
    edj.tracks.get_mut("A1").expect("A1").items[0].gain_db = Some(-2.0);

    let (mut proj, seq_id) = edj_to_project_with_seq(&edj, &BTreeMap::new(), "Razor").expect("import");
    let fps = edj.fps();

    // Simulate FilmCraft Razor split on V1[0] and A1[0] (allocating fresh ClipIds for the right halves)
    let right_v_id = filmcraft_project::ClipId(proj.alloc_id());
    let right_a_id = filmcraft_project::ClipId(proj.alloc_id());
    {
        let seq = proj.sequence_mut(seq_id).expect("seq");
        let split_len = frame_to_tick(60, fps);
        let orig_v = seq.video_tracks[0].items[0].clone();
        seq.video_tracks[0].items[0].duration = split_len;
        let mut right_v = orig_v;
        right_v.id = right_v_id;
        right_v.start = split_len;
        right_v.duration = frame_to_tick(65, fps);
        right_v.source_in = Tick(right_v.source_in.0 + split_len.0);
        seq.video_tracks[0].items.insert(1, right_v);

        let orig_a = seq.audio_tracks[0].items[0].clone();
        seq.audio_tracks[0].items[0].duration = split_len;
        let mut right_a = orig_a;
        right_a.id = right_a_id;
        right_a.start = split_len;
        right_a.duration = frame_to_tick(65, fps);
        right_a.source_in = Tick(right_a.source_in.0 + split_len.0);
        seq.audio_tracks[0].items.insert(1, right_a);
    }

    let exported = project_to_edj(&proj, seq_id, Some(&edj)).expect("export after split");
    let v1_right = &exported.tracks["V1"].items[1];
    assert_eq!(v1_right.crop, Some(EdjCrop::Rect([0.05, 0.1, 0.05, 0.1])));
    assert_eq!(v1_right.extra.get("shot_note"), Some(&json!("hero")));
    assert!(v1_right.grade.is_some(), "right split half must preserve grade");

    let a1_right = &exported.tracks["A1"].items[1];
    assert_eq!(a1_right.norm_db, Some(-3.0));
    assert_eq!(a1_right.gain_db, Some(-2.0), "norm_db must not be folded into gain_db on split");
}

#[test]
fn local_media_synthesis_source_pruning_and_path_stripping() {
    let mut edj: EdjTimeline = serde_json::from_str(EDJ_FIXTURE).expect("parse fixture");
    // Inject local disk path keys into an existing source's extra to verify to_saved strips them
    let cam = edj.sources.get_mut("cam").expect("cam");
    cam.extra.insert("file_path".to_string(), json!("/Users/secret/cam.mp4"));
    cam.extra.insert("proxy_path".to_string(), json!("/Users/secret/cam_proxy.mp4"));
    cam.extra.insert("thumb_path".to_string(), json!("/Users/secret/cam.jpg"));

    let saved = edj.to_saved();
    assert!(!saved.sources["cam"].extra.contains_key("file_path"));
    assert!(!saved.sources["cam"].extra.contains_key("proxy_path"));
    assert!(!saved.sources["cam"].extra.contains_key("thumb_path"));

    let (mut proj, seq_id) = edj_to_project_with_seq(&edj, &BTreeMap::new(), "Local").expect("import");
    let fps = edj.fps();

    let v1_clip0 = proj.sequence(seq_id).expect("seq").video_tracks[0].items[0].clone();
    // Delete all clips on V3 (the only user of the "card" design source) so "card" becomes unreferenced
    // and add a fresh unprobed MediaRef::File clip on V1.
    let unprobed_media = MediaClip {
        media: MediaRef::File { path: "/tmp/dropped.mov".to_string() },
        info: filmcraft_media::MediaInfo {
            name: "dropped.mov".to_string(),
            kind: filmcraft_media::MediaKind::Movie,
            duration: frame_to_tick(60, fps),
            video: None,
            audio_streams: Vec::new(),
            container: String::new(),
            start_timecode: None,
            file_size: None,
        },
        interpret: Interpretation::default(),
        mark_in: None,
        mark_out: None,
        markers: Vec::new(),
        offline: false,
        proxy: None,
        identity: None,
    };
    let new_media = proj.add_item("dropped.mov", Label::Iris, ItemKind::Media(Box::new(unprobed_media)), None);
    let new_clip_id = filmcraft_project::ClipId(proj.alloc_id());
    {
        let seq = proj.sequence_mut(seq_id).expect("seq");
        seq.video_tracks[2].items.clear(); // removes all references to "card"
        seq.video_tracks[0].items.push(TrackItem {
            id: new_clip_id,
            item: new_media,
            name: "dropped.mov".to_string(),
            start: frame_to_tick(250, fps),
            duration: frame_to_tick(30, fps),
            source_in: Tick::ZERO,
            speed: 1.0,
            reverse: false,
            enabled: true,
            link: None,
            effects: effect::intrinsic_video(),
            ..v1_clip0
        });
    }

    let exported = project_to_edj(&proj, seq_id, Some(&edj)).expect("export");
    // Unreferenced "card" source must NOT be resurrected from base.sources
    assert!(!exported.sources.contains_key("card"), "deleted clip's source should not be resurrected");

    // Newly added local file clip must get local_ prefix, local=true, localPath, and w/h=Some(0)
    let added_item = exported.tracks["V1"].items.last().expect("added item");
    assert!(added_item.src.starts_with(LOCAL_PREFIX), "expected local_ key, got {}", added_item.src);
    let local_src = exported.sources.get(&added_item.src).expect("local source");
    assert_eq!(local_src.local, Some(true));
    assert_eq!(local_src.local_path.as_deref(), Some("/tmp/dropped.mov"));
    assert_eq!(local_src.w, Some(0));
    assert_eq!(local_src.h, Some(0));
}

#[test]
fn mixed_fps_clip_exports_whole_source_in_frame() {
    let mut sources = BTreeMap::new();
    sources.insert(
        "clip25".to_string(),
        EdjSource {
            path: Some("/m/clip25.mp4".to_string()),
            fps: Some(25.0),
            dur: Some(150),
            w: Some(1080),
            h: Some(1920),
            ..EdjSource::default()
        },
    );
    let mut tracks = BTreeMap::new();
    tracks.insert(
        "V1".to_string(),
        EdjTrack {
            items: vec![EdjItem::new("clip25", 0, 161, 0.0)],
            ..EdjTrack::default()
        },
    );
    let edj = draft_to_edj(&DraftTimeline {
        name: "Mixed".to_string(),
        fps: 30.0,
        width: 1080,
        height: 1920,
        sources,
        tracks,
        markers: Vec::new(),
        processing: None,
        extra: BTreeMap::new(),
    });
    let (mut proj, seq_id) = edj_to_project_with_seq(&edj, &BTreeMap::new(), "Mixed").expect("convert");
    let second_id = filmcraft_project::ClipId(proj.alloc_id());
    let third_id = filmcraft_project::ClipId(proj.alloc_id());
    {
        let seq = proj.sequence_mut(seq_id).expect("seq");
        // 15.6 source frames at 25 fps with 161 timeline frames at 30 fps (134.167 source frames): fits 150, rounding up to 16 would exceed dur
        seq.video_tracks[0].items[0].source_in = fractional_frame_to_tick(15.6, 25.0);
        // Newly added clip with fractional source_in (1/30 s = 0.833 frames at 25 fps)
        let mut second = seq.video_tracks[0].items[0].clone();
        second.id = second_id;
        second.start = frame_to_tick(161, 30.0);
        second.duration = frame_to_tick(30, 30.0);
        second.source_in = frame_to_tick(1, 30.0);
        seq.video_tracks[0].items.push(second);
        // Repeating fraction 14/30 s = 11.6666... frames at 25 fps (round3 -> 11.667) with len 166: must floor to 11.0, not round up to 12.0
        let mut third = seq.video_tracks[0].items[0].clone();
        third.id = third_id;
        third.start = frame_to_tick(191, 30.0);
        third.duration = frame_to_tick(166, 30.0);
        third.source_in = frame_to_tick(14, 30.0);
        seq.video_tracks[0].items.push(third);
    }
    let exported = project_to_edj(&proj, seq_id, Some(&edj)).expect("export");
    let v1 = &exported.tracks["V1"].items;
    assert_eq!(v1[0].in_frame, 15.0);
    assert_eq!(v1[1].in_frame.fract(), 0.0);
    assert_eq!(v1[1].in_frame, 1.0);
    assert_eq!(v1[2].in_frame, 11.0);
}

#[test]
fn native_graphic_clip_layers_and_meta_roundtrip_losslessly() {
    let mut tl: EdjTimeline = serde_json::from_str(EDJ_FIXTURE).expect("parse fixture");
    let batch = vec![filmcraft_creator_toolset::NleRunCommand {
        id: "addGraphic".to_string(),
        params: serde_json::from_value(serde_json::json!({
            "at": 1.0,
            "len": 2.5,
            "name": "Hook Callout",
            "layers": [
                {
                    "kind": "shape",
                    "name": "PillBg",
                    "shape": "rectangle",
                    "size": [720, 140],
                    "cornerRadius": 36,
                    "fill": "#14161FE6",
                    "position": [540, 1180]
                },
                {
                    "kind": "text",
                    "name": "Headline",
                    "text": "EDIT EVERY LAYER",
                    "font": "Inter",
                    "size": 72,
                    "fill": "#FFFFFF",
                    "shadow": { "color": "#000000", "opacity": 65, "blur": 24 },
                    "position": [540, 1180],
                    "keyframes": {
                        "opacity": [
                            { "t": 0.0, "v": 0.0, "ease": "ease_out" },
                            { "t": 0.3, "v": 100.0 }
                        ]
                    }
                }
            ]
        }))
        .expect("params"),
        clip_ref: None,
    }];
    let out = filmcraft_creator_toolset::run_commands(&tl, 0, &[], &batch).expect("addGraphic ok");
    tl = out.edj;

    // Convert EDJ -> FilmCraft Project and verify ItemKind::Graphic + EffectInstance layers
    let (proj, seq_id) = edj_to_project_with_seq(&tl, &BTreeMap::new(), "GraphicRoundtrip").expect("to project");
    let seq = proj.sequence(seq_id).expect("seq");
    // V2 had an item at 40..90; our graphic is at 25..87 so auto_track placed it on V3 (index 2).
    let graphic_clip = seq
        .video_tracks
        .iter()
        .flat_map(|t| t.items.iter())
        .find(|c| c.effects.iter().any(filmcraft_project::graphic::is_layer))
        .expect("graphic clip in project");
    let proj_item = proj.item(graphic_clip.item).expect("graphic project item");
    assert!(matches!(proj_item.kind, filmcraft_project::ItemKind::Graphic { .. }), "expected ItemKind::Graphic");
    let layer_count = graphic_clip.effects.iter().filter(|e| filmcraft_project::graphic::is_layer(e)).count();
    assert_eq!(layer_count, 2);

    // Export Project -> EDJ and verify lossless round-trip of source kind, layers, and keyframes
    let exported = project_to_edj(&proj, seq_id, Some(&tl)).expect("to edj");
    let exp_clip = exported
        .tracks
        .values()
        .flat_map(|t| t.items.iter())
        .find(|i| !i.graphic_layers.is_empty())
        .expect("exported graphic clip");
    assert_eq!(exp_clip.graphic_layers.len(), 2);
    assert!(exported.sources.get(&exp_clip.src).is_some_and(filmcraft_creator_toolset::EdjSource::is_graphic));
    let headline = &exp_clip.graphic_layers[1];
    assert_eq!(headline.effect, filmcraft_project::graphic::TEXT_LAYER);
    assert_eq!(headline.params.get("opacity").map(|p| p.keyframes.len()), Some(2));
}

