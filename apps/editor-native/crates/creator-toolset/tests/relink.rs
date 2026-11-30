use std::collections::BTreeMap;

use serde_json::json;

use filmcraft_creator_toolset::{
    EdjCaptions, EdjItem, EdjKey, EdjSource, EdjTimeline, EdjTimelineHeader, EdjTrack, KeyEase,
    KeyProp, LOCAL_PREFIX, is_local_key, local_sources_summary, referenced_sources,
    relink_timeline_source, remove_unused_sources, strip_extension,
};

fn sample_relink_timeline() -> EdjTimeline {
    let mut sources = BTreeMap::new();
    sources.insert(
        format!("{LOCAL_PREFIX}a_roll"),
        EdjSource {
            name: Some("A Roll.mov".to_string()),
            path: Some("local_a_roll.mov".to_string()),
            fps: Some(25.0),
            dur: Some(500),
            w: Some(1920),
            h: Some(1080),
            local: Some(true),
            local_path: Some("/Users/creator/Desktop/A Roll.mov".to_string()),
            local_size: Some(9_000_000),
            media_kind: Some("video".to_string()),
            ..EdjSource::default()
        },
    );
    sources.insert(
        format!("{LOCAL_PREFIX}unused"),
        EdjSource {
            name: Some("Unused.mp4".to_string()),
            path: Some("local_unused.mp4".to_string()),
            fps: Some(25.0),
            dur: Some(100),
            local: Some(true),
            ..EdjSource::default()
        },
    );
    sources.insert(
        "cloud_broll".to_string(),
        EdjSource {
            path: Some("/m/cloud_broll.mp4".to_string()),
            fps: Some(25.0),
            dur: Some(300),
            ..EdjSource::default()
        },
    );

    let mut keys = BTreeMap::new();
    keys.insert(
        KeyProp::Zoom,
        vec![
            EdjKey(100.0, 1.0, KeyEase::Linear),
            EdjKey(200.0, 1.4, KeyEase::Ease),
        ],
    );

    let mut v1_item = EdjItem::new(format!("{LOCAL_PREFIX}a_roll"), 0, 100, 100.0);
    v1_item.keys = Some(keys);
    v1_item.extra.insert("under".to_string(), json!({ "src": "local_a_roll", "in": 50 }));
    v1_item.extra.insert(
        "split".to_string(),
        json!([
            { "src": "local_a_roll", "in": 80 },
            { "src": "cloud_broll", "in": 10 }
        ]),
    );

    let mut tracks = BTreeMap::new();
    tracks.insert(
        "V1".to_string(),
        EdjTrack {
            name: Some("TALENT".to_string()),
            items: vec![v1_item],
            ..EdjTrack::default()
        },
    );
    tracks.insert(
        "A1".to_string(),
        EdjTrack {
            name: Some("VO".to_string()),
            items: vec![EdjItem::new(format!("{LOCAL_PREFIX}a_roll"), 0, 100, 100.0)],
            ..EdjTrack::default()
        },
    );

    EdjTimeline {
        edj_version: Some(2),
        timeline: EdjTimelineHeader {
            name: Some("Relink Test".to_string()),
            fps: 25.0,
            width: Some(1080),
            height: Some(1920),
            duration: Some(100),
            processing: None,
            extra: BTreeMap::new(),
        },
        sources,
        tracks,
        markers: Vec::new(),
        captions: Some(EdjCaptions {
            project: "cp_1".to_string(),
            clip: "clip_1".to_string(),
            burn: true,
            from: vec![(0, 100, format!("{LOCAL_PREFIX}a_roll"), 100.0)],
            extra: BTreeMap::new(),
        }),
        extra: BTreeMap::new(),
    }
}

#[test]
fn local_source_detection_and_unused_removal() {
    let tl = sample_relink_timeline();

    assert!(is_local_key("local_a_roll", tl.sources.get("local_a_roll")));
    assert!(!is_local_key("cloud_broll", tl.sources.get("cloud_broll")));
    assert_eq!(strip_extension("A Roll.mov"), "A Roll");
    assert_eq!(strip_extension("noext"), "noext");

    let refs = referenced_sources(&tl);
    // V1 item + V1.under + V1.split[0] + A1 item = 4 references
    assert_eq!(refs["local_a_roll"].uses, 4);
    assert!(refs["local_a_roll"].tracks.contains("V1"));
    assert!(refs["local_a_roll"].tracks.contains("A1"));
    assert!(!refs.contains_key("local_unused"));

    let summary = local_sources_summary(&tl);
    assert_eq!(summary.used.len(), 1);
    assert_eq!(summary.used[0].key, "local_a_roll");
    assert_eq!(summary.used[0].uses, 4);
    assert_eq!(summary.unused.len(), 1);
    assert_eq!(summary.unused[0].key, "local_unused");
    assert_eq!(summary.all.len(), 2);

    // remove_unused_sources drops unused keys and preserves referenced keys
    let cleaned = remove_unused_sources(
        &tl,
        &["local_unused".to_string(), "local_a_roll".to_string()],
    );
    assert!(!cleaned.sources.contains_key("local_unused"));
    assert!(cleaned.sources.contains_key("local_a_roll"));
}

#[test]
fn relink_timeline_source_rescales_fps_and_rewrites_all_refs() {
    let tl = sample_relink_timeline();

    // Relink local_a_roll (25fps, dur 500) -> lib_a_roll (50fps, dur 1000)
    let lib_src = EdjSource {
        path: Some("/library/lib_a_roll.mp4".to_string()),
        fps: Some(50.0),
        dur: Some(1000),
        w: Some(3840),
        h: Some(2160),
        ..EdjSource::default()
    };

    let relinked = relink_timeline_source(&tl, "local_a_roll", "lib_a_roll", &lib_src);

    // Old local key removed; new library key present with local flags stripped
    assert!(!relinked.sources.contains_key("local_a_roll"));
    let new_src = relinked.sources.get("lib_a_roll").expect("lib_a_roll added");
    assert_eq!(new_src.path.as_deref(), Some("/library/lib_a_roll.mp4"));
    assert_eq!(new_src.fps, Some(50.0));
    assert_eq!(new_src.local, None);
    assert_eq!(new_src.local_path, None);

    // V1[0] and A1[0]: src rewritten and `in` doubled (100 -> 200)
    let v1_0 = &relinked.tracks["V1"].items[0];
    assert_eq!(v1_0.src, "lib_a_roll");
    assert_eq!(v1_0.in_frame, 200.0);
    let a1_0 = &relinked.tracks["A1"].items[0];
    assert_eq!(a1_0.src, "lib_a_roll");
    assert_eq!(a1_0.in_frame, 200.0);

    // Keyframe source frames doubled (100 -> 200, 200 -> 400)
    let zoom_keys = v1_0
        .keys
        .as_ref()
        .and_then(|k| k.get(&KeyProp::Zoom))
        .expect("zoom keys");
    assert_eq!(zoom_keys[0].0, 200.0);
    assert_eq!(zoom_keys[1].0, 400.0);

    // `under` and `split` rewritten & rescaled (50 -> 100, 80 -> 160; cloud_broll untouched)
    assert_eq!(v1_0.extra.get("under"), Some(&json!({ "src": "lib_a_roll", "in": 100 })));
    assert_eq!(
        v1_0.extra.get("split"),
        Some(&json!([
            { "src": "lib_a_roll", "in": 160 },
            { "src": "cloud_broll", "in": 10 }
        ]))
    );

    // `captions.from` rewritten & rescaled (100 -> 200)
    let cap_from = &relinked.captions.as_ref().expect("captions").from;
    assert_eq!(cap_from[0], (0, 100, "lib_a_roll".to_string(), 200.0));
}
