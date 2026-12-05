use std::collections::BTreeMap;

use filmcraft_creator_toolset::{
    EdjItem, EdjKey, EdjLink, EdjMarker, EdjSource, EdjTimeline, EdjTimelineHeader, EdjTrack,
    EdjTransition, KeyEase, KeyProp, LineTakes, Take, TakeCut, TakeTryState, TransAlign,
    TransType, VersionPlan, VersionPlanLine, clip_for, letter_of, line_of, line_span,
    next_line_clip, ripple_tail_trim, swap_take, take_rows,
};

fn sample_takes_timeline() -> EdjTimeline {
    let mut sources = BTreeMap::new();
    sources.insert(
        "cam_a".to_string(),
        EdjSource {
            path: Some("/m/cam_a.mp4".to_string()),
            fps: Some(25.0),
            dur: Some(1000),
            w: Some(1920),
            h: Some(1080),
            ..EdjSource::default()
        },
    );
    sources.insert(
        "cam_b".to_string(),
        EdjSource {
            path: Some("/m/cam_b.mp4".to_string()),
            fps: Some(25.0),
            dur: Some(1000),
            w: Some(1920),
            h: Some(1080),
            ..EdjSource::default()
        },
    );
    sources.insert(
        "broll".to_string(),
        EdjSource {
            path: Some("/m/broll.mp4".to_string()),
            fps: Some(25.0),
            dur: Some(400),
            w: Some(1920),
            h: Some(1080),
            ..EdjSource::default()
        },
    );
    sources.insert(
        "music".to_string(),
        EdjSource {
            path: Some("/m/music.m4a".to_string()),
            fps: Some(25.0),
            dur: Some(600),
            media_kind: Some("audio".to_string()),
            ..EdjSource::default()
        },
    );

    let mut v1_keys = BTreeMap::new();
    v1_keys.insert(KeyProp::Zoom, vec![EdjKey(100.0, 1.0, KeyEase::Linear)]);

    let mut v1_0 = EdjItem::new("cam_a", 0, 100, 100.0); // 4.0s .. 8.0s
    v1_0.link = Some(EdjLink::Num(1));
    v1_0.zoom = Some(1.2);
    v1_0.pan = Some(30.0);
    v1_0.keys = Some(v1_keys);
    v1_0.fade_in = Some(4);
    v1_0.fade_out = Some(6);

    let mut v1_1 = EdjItem::new("cam_a", 100, 80, 300.0); // 12.0s .. 15.2s
    v1_1.link = Some(EdjLink::Num(2));
    v1_1.trans = Some(EdjTransition {
        kind: TransType::Dissolve,
        len: 8,
        at: TransAlign::Center,
        extra: BTreeMap::new(),
    });

    let mut a1_0 = EdjItem::new("cam_a", 0, 100, 100.0);
    a1_0.link = Some(EdjLink::Num(1));
    a1_0.fade_in = Some(3);
    a1_0.fade_out = Some(5);

    let mut a1_1 = EdjItem::new("cam_a", 100, 80, 300.0);
    a1_1.link = Some(EdjLink::Num(2));

    let mut a4_0 = EdjItem::new("music", 0, 180, 0.0);
    a4_0.gain_db = Some(-18.0);

    let mut tracks = BTreeMap::new();
    tracks.insert(
        "V1".to_string(),
        EdjTrack {
            name: Some("TALENT".to_string()),
            items: vec![v1_0, v1_1],
            ..EdjTrack::default()
        },
    );
    tracks.insert(
        "V2".to_string(),
        EdjTrack {
            name: Some("B-ROLL".to_string()),
            items: vec![EdjItem::new("broll", 120, 40, 0.0)],
            ..EdjTrack::default()
        },
    );
    tracks.insert(
        "A1".to_string(),
        EdjTrack {
            name: Some("VO".to_string()),
            items: vec![a1_0, a1_1],
            ..EdjTrack::default()
        },
    );
    tracks.insert(
        "A4".to_string(),
        EdjTrack {
            name: Some("MUSIC".to_string()),
            items: vec![a4_0],
            ..EdjTrack::default()
        },
    );

    let mut tl = EdjTimeline {
        edj_version: Some(2),
        timeline: EdjTimelineHeader {
            name: Some("Takes Test".to_string()),
            fps: 25.0,
            width: Some(1080),
            height: Some(1920),
            duration: Some(180),
            processing: None,
            extra: BTreeMap::new(),
        },
        sources,
        tracks,
        markers: vec![
            EdjMarker {
                frame: 0,
                name: "L01".to_string(),
                color: "Blue".to_string(),
                note: None,
                dur: None,
                extra: BTreeMap::new(),
            },
            EdjMarker {
                frame: 100,
                name: "L02".to_string(),
                color: "Blue".to_string(),
                note: None,
                dur: None,
                extra: BTreeMap::new(),
            },
            EdjMarker {
                frame: 140,
                name: "Beat".to_string(),
                color: "Yellow".to_string(),
                note: None,
                dur: None,
                extra: BTreeMap::new(),
            },
        ],
        captions: None,
        extra: BTreeMap::new(),
    };
    tl.ensure_keys();
    tl
}

fn make_cut(first: i64, last: i64, score: f64, src: &str, s: f64, e: f64) -> TakeCut {
    TakeCut {
        first,
        last,
        score,
        src: src.to_string(),
        s,
        e,
        cut: vec![[(s * 25.0).round(), (e * 25.0).round()]],
        extra: BTreeMap::new(),
    }
}

#[test]
fn line_discovery_clip_for_and_take_rows() {
    let tl = sample_takes_timeline();
    let lines = vec!["L01".to_string(), "L02".to_string()];

    // Picking A1[0] resolves to linked V1[0]
    let a1_key = tl.tracks["A1"].items[0].handle.clone().expect("A1 key");
    let v1_key = tl.tracks["V1"].items[0].handle.clone().expect("V1 key");
    let hit = clip_for(&tl, &[a1_key]).expect("clip_for audio");
    assert_eq!(hit.track, "V1");
    assert_eq!(hit.key, v1_key);

    assert_eq!(line_of(&tl, &hit.item, &lines).as_deref(), Some("L01"));
    assert_eq!(line_span(&tl, "L01", &lines), Some((0, 100)));
    assert_eq!(line_span(&tl, "L02", &lines), Some((100, 180)));

    let plans = vec![
        VersionPlan {
            name: "v1".to_string(),
            title: "Main".to_string(),
            lines: vec![VersionPlanLine {
                line: "L01".to_string(),
                take: Take { first: 1, last: 10, score: 0.95, extra: BTreeMap::new() },
                extra: BTreeMap::new(),
            }],
            extra: BTreeMap::new(),
        },
        VersionPlan {
            name: "v2".to_string(),
            title: "Alt".to_string(),
            lines: vec![VersionPlanLine {
                line: "L01".to_string(),
                take: Take { first: 20, last: 30, score: 0.88, extra: BTreeMap::new() },
                extra: BTreeMap::new(),
            }],
            extra: BTreeMap::new(),
        },
    ];
    assert_eq!(letter_of(&plans, "v1"), "A");
    assert_eq!(letter_of(&plans, "v2"), "B");

    let line_takes = LineTakes {
        line: "L01".to_string(),
        text: "Hook line".to_string(),
        takes: vec![
            make_cut(1, 10, 0.95, "cam_a", 4.0, 8.0),  // currently on timeline (100..200 @ 25fps)
            make_cut(20, 30, 0.88, "cam_b", 2.0, 7.0), // 5s = 125 frames, used in v2 ("B")
        ],
        sources: BTreeMap::new(),
        extra: BTreeMap::new(),
    };

    let rows = take_rows(&plans, "v1", &tl, &hit.item, &line_takes);
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0].n, 1);
    assert!(rows[0].here);
    assert!(rows[0].used.is_empty());
    assert_eq!(rows[1].n, 2);
    assert!(!rows[1].here);
    assert_eq!(rows[1].used, vec!["B".to_string()]);

    let (next_line, next_hit) = next_line_clip(&tl, "L01", &lines).expect("next line");
    assert_eq!(next_line, "L02");
    assert_eq!(next_hit.item.rec, 100);
    assert!(next_line_clip(&tl, "L02", &lines).is_none());
}

#[test]
fn swap_take_ripples_downstream_and_handles_framing_and_guards() {
    let tl = sample_takes_timeline();
    let lines = vec!["L01".to_string(), "L02".to_string()];

    // 1. Swap L01 from cam_a (100 frames) to cam_b (125 frames, +25 delta)
    let to_other_src = make_cut(20, 30, 0.88, "cam_b", 2.0, 7.0);
    let swapped = swap_take(&tl, "L01", &lines, &to_other_src, None).expect("swap grow");

    // V1[0] replaced with cam_b, 125f; framing stripped because src changed, trans/fades preserved
    let v1 = &swapped.tracks["V1"].items;
    assert_eq!(v1[0].src, "cam_b");
    assert_eq!(v1[0].rec, 0);
    assert_eq!(v1[0].len, 125);
    assert_eq!(v1[0].in_frame, 50.0);
    assert!(v1[0].zoom.is_none());
    assert!(v1[0].pan.is_none());
    assert!(v1[0].keys.is_none());
    assert_eq!(v1[0].fade_in, Some(4));
    assert_eq!(v1[0].fade_out, Some(6));

    // V1[1] keeps its dissolve at the abutting cut and shifts right by +25
    assert!(v1[1].trans.is_some());
    assert_eq!(v1[1].rec, 125);
    let swapped_l02 = swap_take(&swapped, "L02", &lines, &make_cut(50, 60, 0.9, "cam_b", 10.0, 14.0), None)
        .expect("swap L02");
    assert!(swapped_l02.tracks["V1"].items[1].trans.is_some());
    assert_eq!(swapped.tracks["A1"].items[1].rec, 125);
    assert_eq!(swapped.tracks["V2"].items[0].rec, 145);

    // Music bed spanning the cut grew by +25 (180 -> 205)
    assert_eq!(swapped.tracks["A4"].items[0].len, 205);

    // Downstream markers shifted by +25 (L01 stays at 0, L02 -> 125, Beat -> 165)
    assert_eq!(swapped.markers[0].frame, 0);
    assert_eq!(swapped.markers[1].frame, 125);
    assert_eq!(swapped.markers[2].frame, 165);

    // 2. Swap L01 within SAME source (cam_a, shorter: 3s = 75 frames, -25 delta) -> preserves framing!
    let to_same_src = make_cut(31, 40, 0.91, "cam_a", 10.0, 13.0);
    let shrunk = swap_take(&tl, "L01", &lines, &to_same_src, None).expect("swap shrink same src");
    assert_eq!(shrunk.tracks["V1"].items[0].len, 75);
    assert_eq!(shrunk.tracks["V1"].items[0].zoom, Some(1.2));
    assert_eq!(shrunk.tracks["V1"].items[0].pan, Some(30.0));
    assert_eq!(shrunk.tracks["V1"].items[1].rec, 75);
    assert_eq!(shrunk.tracks["A4"].items[0].len, 155);

    // 3. Guard: locked V1 refuses swap
    let mut locked = tl.clone();
    locked.tracks.get_mut("V1").expect("V1").locked = Some(true);
    let err = swap_take(&locked, "L01", &lines, &to_other_src, None).expect_err("locked guard");
    assert!(err.to_string().to_lowercase().contains("lock"), "got: {err}");

    // 4. Guard: J/L cut (A1 starts earlier/later or has different len than V1) refuses swap
    let mut jl = tl.clone();
    jl.tracks.get_mut("A1").expect("A1").items[0].len = 110;
    let err = swap_take(&jl, "L01", &lines, &to_other_src, None).expect_err("J/L cut guard");
    assert!(err.to_string().contains("trim them flush"), "got: {err}");

    // 5. Guard: unlinked voice refuses swap
    let mut unlinked = tl.clone();
    unlinked.tracks.get_mut("V1").expect("V1").items[0].link = None;
    let err = swap_take(&unlinked, "L01", &lines, &to_other_src, None).expect_err("unlinked guard");
    assert!(err.to_string().to_lowercase().contains("link"), "got: {err}");
}

#[test]
fn try_keep_drop_state_and_ripple_tail_trim() {
    let tl = sample_takes_timeline();
    let lines = vec!["L01".to_string(), "L02".to_string()];

    let take2 = make_cut(20, 30, 0.88, "cam_b", 2.0, 7.0); // 125f
    let take3 = make_cut(40, 50, 0.82, "cam_a", 6.0, 9.0); // 75f

    let state = TakeTryState::try_take(&tl, "L01", &lines, 2, &take2, None).expect("try take 2");
    assert_eq!(state.preview_edj.tracks["V1"].items[0].len, 125);
    assert_eq!(state.label, "Try L01 · Take 2");

    // Switching to take 3 swaps against original base_edj (so cam_a framing from base is preserved!)
    let state2 = state.try_another(&lines, 3, &take3, None).expect("try another take 3");
    assert_eq!(state2.preview_edj.tracks["V1"].items[0].len, 75);
    assert_eq!(state2.preview_edj.tracks["V1"].items[0].zoom, Some(1.2));

    // Drop restores exact base timeline
    let restored = state2.clone().drop();
    assert_eq!(restored, tl);

    // Keep commits preview with history label
    let (committed, label) = state2.keep();
    assert_eq!(label, "Keep L01 · Take 3");
    assert_eq!(committed.tracks["V1"].items[0].len, 75);

    // ±1 frame ripple tail trim on V1[0]
    let v1_key = tl.tracks["V1"].items[0].handle.clone().expect("v1 key");
    let trimmed_plus = ripple_tail_trim(&tl, &v1_key, 1).expect("+1f trim");
    assert_eq!(trimmed_plus.tracks["V1"].items[0].len, 101);
    assert_eq!(trimmed_plus.tracks["A1"].items[0].len, 101);
    assert_eq!(trimmed_plus.tracks["V1"].items[1].rec, 101);
    assert_eq!(trimmed_plus.markers[1].frame, 101);

    let trimmed_minus = ripple_tail_trim(&tl, &v1_key, -1).expect("-1f trim");
    assert_eq!(trimmed_minus.tracks["V1"].items[0].len, 99);
    assert_eq!(trimmed_minus.tracks["A1"].items[0].len, 99);
    assert_eq!(trimmed_minus.tracks["V1"].items[1].rec, 99);
    assert_eq!(trimmed_minus.markers[1].frame, 99);
}

#[test]
fn negative_ripple_never_flips_positive_and_swap_shrink_never_overlaps_overlays() {
    // 1. Negative ripple with a spanning clip on V2 (before_max > at) and a later clip on V2
    //    must clamp to 0 (never flip positive or extend past source duration).
    let mut tl = sample_takes_timeline();
    tl.sources.get_mut("cam_a").unwrap().dur = Some(200); // V1[0] is at in=100, len=100 -> 0 tail room
    tl.tracks.get_mut("V2").unwrap().items = vec![
        EdjItem::new("broll", 0, 120, 0.0),   // spans at=100 -> before_max=120
        EdjItem::new("broll", 150, 30, 0.0),  // later_min=150
    ];
    tl.ensure_keys();
    let v1_key = tl.tracks["V1"].items[0].handle.clone().unwrap();
    let after = ripple_tail_trim(&tl, &v1_key, -10).expect("ripple trim");
    assert!(after.tracks["V1"].items[0].len <= 100, "negative trim must never grow clip");
    assert!(after.tracks["V2"].items[1].rec <= 150, "negative ripple must never push later clips right");

    // 2. Shrinking swap_take must not cause two adjacent V2 overlay clips to overlap.
    let mut tl2 = sample_takes_timeline();
    tl2.tracks.get_mut("V2").unwrap().items = vec![
        EdjItem::new("broll", 0, 50, 0.0),
        EdjItem::new("broll", 50, 50, 50.0),
        EdjItem::new("broll", 100, 40, 100.0),
    ];
    tl2.ensure_keys();
    let lines = vec!["L01".to_string(), "L02".to_string()];
    let shorter = make_cut(30, 40, 0.9, "cam_a", 4.0, 6.0); // 50f (d = -50, c = 50)
    let swapped = swap_take(&tl2, "L01", &lines, &shorter, None).expect("swap shrink");
    let v2 = &swapped.tracks["V2"].items;
    for w in v2.windows(2) {
        assert!(w[0].end() <= w[1].rec, "overlay clips overlapped: {:?} and {:?}", w[0], w[1]);
    }

    // 3. Shrinking swap_take must also trim clips starting at or spanning b when an earlier
    //    overlay extends up to c = a + new_len.
    let mut tl3 = sample_takes_timeline();
    tl3.tracks.get_mut("V2").unwrap().items = vec![
        EdjItem::new("broll", 0, 70, 0.0),    // starts < c (50), ends < b (100) -> tail-trimmed to [0, 50)
        EdjItem::new("broll", 75, 55, 75.0),  // spans b=100 -> shifted [25, 80) -> must head-trim to [50, 80)
        EdjItem::new("broll", 130, 30, 130.0), // >= b=100 -> shifted [80, 110)
    ];
    tl3.ensure_keys();
    let swapped3 = swap_take(&tl3, "L01", &lines, &shorter, None).expect("swap shrink trailing");
    let v2_3 = &swapped3.tracks["V2"].items;
    assert_eq!(v2_3.len(), 3);
    assert_eq!((v2_3[0].rec, v2_3[0].len), (0, 50));
    assert_eq!((v2_3[1].rec, v2_3[1].len), (50, 30));
    assert!((v2_3[1].in_frame - 100.0).abs() < 1e-6);
    assert_eq!((v2_3[2].rec, v2_3[2].len), (80, 30));
    for w in v2_3.windows(2) {
        assert!(w[0].end() <= w[1].rec, "trailing overlay clips overlapped: {:?} and {:?}", w[0], w[1]);
    }
}

