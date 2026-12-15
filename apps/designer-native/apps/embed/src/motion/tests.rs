use super::*;
use crate::video;
use figcraft_engine::Session;

fn layer(s: &mut Session, p: Value) -> NodeId {
    NodeId(s.execute("node.create", &p).unwrap()["id"].as_u64().unwrap())
}
fn scene() -> (Session, NodeId, NodeId) {
    let mut s = Session::new();
    let f = layer(&mut s, json!({"type":"frame","width":240,"height":180,"x":0,"y":0}));
    let id = layer(&mut s, json!({"type":"rectangle","width":40,"height":50,"x":70,"y":45,"parent":f,"props":{"fill":"#162544"}}));
    (s, f, id)
}
fn ops(s: &mut Session, v: Value) {
    commands::apply(s, v.as_array().unwrap(), "Test").unwrap();
}
fn mark(s: &Session, f: NodeId) -> NodeId {
    *s.doc().unwrap().get(f).unwrap().children.last().unwrap()
}
#[test]
fn slide_local_time_native_clips_and_ink_survive_save_and_undo() {
    let (mut s, f, id) = scene();
    let g = layer(&mut s, json!({"type":"frame","width":240,"height":180,"x":300,"y":0}));
    let h = layer(&mut s, json!({"type":"frame","width":240,"height":180,"x":600,"y":0}));
    let before = s.doc().unwrap().clone();
    ops(
        &mut s,
        json!([
            {"op":"move","kind":"Slide","node":id},
            {"op":"set","node":f,"values":{"duration":2400,"poster":1500}},
            {"op":"mark","node":g,"kind":"Circle"},
            {"op":"set","node":g,"values":{"duration":4800}}
        ]),
    );
    let doc = s.doc().unwrap();
    assert_eq!(video::length(doc, f).unwrap().ms, 2400);
    assert_eq!(video::length(doc, g).unwrap().ms, 4800);
    assert_eq!(video::length(doc, h), None);
    assert_eq!(poster(doc, f), Some(1500));
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().join("save.figcraft");
    figcraft_format::save_file(doc, &path, None).unwrap();
    let doc2 = figcraft_engine::cmd::file::load(path.to_str().unwrap()).unwrap().0;
    assert_eq!(video::length(&doc2, g).unwrap().ms, 4800);
    s.undo().unwrap();
    assert_eq!(*s.doc().unwrap(), before);
    s.redo().unwrap();
    assert_eq!(video::length(s.doc().unwrap(), g).unwrap().ms, 4800);
}
#[test]
fn ink_draws_across_the_actual_curve_and_tracks_target() {
    let (mut s, f, id) = scene();
    ops(&mut s, json!([{"op":"mark","node":id,"kind":"Circle","start":100,"duration":400}]));
    let m = mark(&s, f);
    let doc = s.doc().unwrap().clone();
    assert_ne!(m, id);
    let a = video::still(&doc, f, 0.).unwrap();
    let b = video::still(&doc, f, 0.3).unwrap();
    let c = video::still(&doc, f, 0.7).unwrap();
    assert!(a != b && b != c);
    ops(&mut s, json!([{"command":"node.set","params":{"ids":[id],"props":{"x":95}}},{"op":"retime","node":m,"shift":300}]));
    let mut now = s.doc().unwrap().clone();
    evaluate(&mut now, f, 800.).unwrap();
    assert!((now.world_transform(m).translation().x - doc.world_transform(m).translation().x - 25.).abs() < 0.01);
    assert_eq!(Motion::read(now.node(m).unwrap()).unwrap().to[0].ms, 400.);
}
#[test]
fn freeform_curve_without_presets_and_failure_rolls_back() {
    let (mut s, f, id) = scene();
    ops(
        &mut s,
        json!([{"op":"draw","node":f,"path":"M15 105 C 48 36 100 40 188 127",
      "keys":[{"ms":0,"value":1},{"ms":500,"value":0.6,"ease":"Hold"},{"ms":1200,"value":0.6},{"ms":1900,"value":0}]}]),
    );
    let m = mark(&s, f);
    let before = s.doc().unwrap().clone();
    let curve = Motion::read(before.node(m).unwrap()).unwrap();
    assert_eq!(sample(&curve.to, 850., 0.), 0.6);
    assert!(commands::apply(&mut s, &[json!({"op":"move","node":id}), json!({"command":"not.a.command","params":{}})], "Broken").is_err());
    assert_eq!(s.doc().unwrap(), &before);
    ops(&mut s, json!([{"op":"clear","node":m}]));
    assert_eq!(video::length(s.doc().unwrap(), f), None);
}
#[test]
fn ranges_follow_repeated_words_and_do_not_jump_on_ambiguous_edits() {
    let word = Quote::new("one here two here", 13, 17).unwrap();
    assert_eq!(word.locate("🖐 one here two here"), Some((15, 19)));
    assert_eq!(word.locate("gone"), None);
    assert_eq!(word.locate("one here two"), None);
    assert_eq!(Quote::new("one here two here", 4, 8).unwrap().locate("one here two"), Some((4, 8)));
    assert_eq!(Quote::new("here", 0, 4).unwrap().locate("here here"), None);
}
#[test]
fn geometry_preserves_pen_lifts_and_splits_curves() {
    let p = BezPath::from_svg("M0 0 L100 0 M0 30 C30 30 60 30 100 30").unwrap();
    let q = trim(&p, 0.25, 0.75);
    assert_eq!(q.segments().count(), 2);
    assert!((q.segments().map(|s| s.arclen(0.001)).sum::<f64>() - 100.).abs() < 0.1);
}

#[test]
#[ignore = "requires ffmpeg"]
fn continuous_movie_uses_each_slides_clock() {
    let (mut s, f, id) = scene();
    let skip = layer(&mut s, json!({"type":"frame","width":240,"height":180,"x":300,"y":0}));
    let chosen = layer(&mut s, json!({"type":"frame","width":240,"height":180,"x":600,"y":0}));
    ops(
        &mut s,
        json!([
            {"op":"move","node":id,"kind":"Fade","duration":400},
            {"op":"mark","node":id,"kind":"Circle","duration":250},
            {"op":"set","node":f,"values":{"duration":500,"poster":400}},
            {"op":"set","node":skip,"values":{"duration":1000}},
            {"op":"set","node":chosen,"values":{"duration":300}}
        ]),
    );
    let folder = tempfile::tempdir().unwrap();
    let file = folder.path().join("sequence.figcraft");
    figcraft_format::save_file(s.doc().unwrap(), &file, None).unwrap();
    let out = folder.path().join("sequence.mp4");
    let args = [
        file.into_os_string(),
        "--out".into(),
        out.as_os_str().to_owned(),
        "--page".into(),
        s.ds().unwrap().page.0.to_string().into(),
        "--frame".into(),
        chosen.0.to_string().into(),
        "--frame".into(),
        f.0.to_string().into(),
    ];
    super::sequence::cli(&args).unwrap();
    let bytes = std::fs::read(out).unwrap();
    let (duration, _) = figcraft_format::video::Clip::open(std::sync::Arc::new(bytes)).unwrap().timing();
    assert!((duration - 0.8).abs() < 0.05, "duration {duration}");
}

#[test]
fn slide_video_follows_the_source_time_map() {
    use figcraft_doc::color::{ImageScaleMode, Paint};
    let (mut s, f, id) = scene();
    let video = figcraft_format::video::test_clip(&[15, 230, 110]).unwrap();
    let doc = s.doc_mut().unwrap();
    let (hash, ..) = figcraft_format::add_image(doc, video).unwrap();
    doc.get_mut(id).unwrap().fills = vec![Paint::image(hash, ImageScaleMode::Fill)];
    let first = video::still(s.doc().unwrap(), f, 0.).unwrap();
    let second = video::still(s.doc().unwrap(), f, 0.12).unwrap();
    assert!(first != second);
    ops(&mut s, json!([{"op":"set","node":id,"values":{"source":[{"ms":0,"value":120}]}}]));
    let frozen = video::still(s.doc().unwrap(), f, 0.).unwrap();
    assert!(frozen == second);
    assert!(video::still(s.doc().unwrap(), f, 0.25).unwrap() == second);
}

#[test]
fn multiple_movements_on_one_layer_share_an_undo_step() {
    let (mut s, _, id) = scene();
    ops(
        &mut s,
        json!([
            {"op":"move","node":id,"kind":"Fade","start":80},
            {"op":"move","node":id,"kind":"Slide","start":120},
            {"op":"sync","node":id,"ms":300,"label":"start"}
        ]),
    );
    let n = s.doc().unwrap().node(id).unwrap();
    assert_eq!(n.motion.clips.iter().map(|c| c.delay_ms).collect::<Vec<_>>(), [300, 340]);
    assert_eq!(Motion::read(n).unwrap().other["cue"]["label"], "start");
    s.undo().unwrap();
    assert!(s.doc().unwrap().node(id).unwrap().motion.clips.is_empty());
}
#[test]
fn mixed_engine_and_helper_edits_observe_each_other_and_undo_once() {
    let (mut s, f, id) = scene();
    let sibling = layer(&mut s, json!({"type":"ellipse","parent":f}));
    let before = s.doc().unwrap().clone();
    ops(
        &mut s,
        json!([
            {"command":"motion.keyframe","params":{"ids":[id],"property":"Opacity","time":250}},
            {"op":"move","node":id,"kind":"Slide","start":2200,"duration":500},
            {"op":"copy","node":sibling,"source":id},
            {"op":"mark","node":id,"kind":"Circle","duration":300,"as":"ink"},
        {"command":"node.set","params":{"ids":[{"$ref":"ink"}],"props":{"name":"Focus"}}},
            {"op":"set","node":f,"values":{"poster":200}}
        ]),
    );
    let doc = s.doc().unwrap();
    let n = doc.node(sibling).unwrap();
    assert_eq!(n.motion, doc.node(id).unwrap().motion);
    assert_eq!(span(n), Some((250., 2700.)));
    assert_eq!(doc.node(mark(&s, f)).unwrap().name, "Focus");
    assert_eq!(poster(doc, f), Some(200));
    assert!(video::length(doc, f).unwrap().ms >= 2700);
    assert_ne!(video::still(doc, f, 0.).unwrap(), video::still(doc, f, 0.3).unwrap());
    s.undo().unwrap();
    assert_eq!(s.doc().unwrap(), &before);
}
#[test]
fn slide_extends_for_late_keys_unless_its_duration_was_chosen() {
    let (mut s, f, id) = scene();
    ops(&mut s, json!([{"op":"set","node":id,"values":{"x":[{"ms":8600,"value":10}]}}]));
    assert_eq!(video::length(s.doc().unwrap(), f).unwrap().ms, 8600);
    ops(&mut s, json!([{"op":"set","node":f,"values":{"duration":1800}}]));
    assert_eq!(video::length(s.doc().unwrap(), f).unwrap().ms, 1800);
}

#[test]
fn selected_slides_follow_section_rows_even_when_their_x_positions_overlap() {
    let mut s = Session::new();
    let page = s.ds().unwrap().page;
    let bottom = layer(&mut s, json!({"type":"section","x":0,"y":600}));
    let top = layer(&mut s, json!({"type":"section","x":100,"y":100}));
    let mut make = |parent, x| layer(&mut s, json!({"type":"frame","parent":parent,"x":x,"y":10,"width":50,"height":50}));
    let c = make(bottom, 0);
    let b = make(top, 200);
    let a = make(top, 0);
    let doc = s.doc().unwrap();
    assert_eq!(sequence::ordered(doc, page, None).unwrap(), [a, b, c]);
    assert_eq!(sequence::ordered(doc, page, Some(&[c, b])).unwrap(), [b, c]);
    assert!(sequence::ordered(doc, page, Some(&[a, NodeId(888888)])).is_err());
}

#[test]
#[ignore = "requires ffmpeg with libvpx-vp9"]
fn overlay_has_bounded_paints_and_seeks_with_alpha_after_reopening() {
    let (mut s, f, id) = scene();
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().join("overlay.webm");
    let made = crate::video_audio::ffmpeg()
        .args([
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=red@0.25:s=32x24:r=4:d=0.5,format=yuva420p[a];color=blue@0.75:s=32x24:r=4:d=0.5,format=yuva420p[b];[a][b]concat=n=2:v=1:a=0",
            "-c:v",
            "libvpx-vp9",
            "-auto-alt-ref",
            "0",
            "-pix_fmt",
            "yuva420p",
        ])
        .arg(&path)
        .output()
        .unwrap();
    assert!(made.status.success(), "{}", String::from_utf8_lossy(&made.stderr));
    s.doc_mut().unwrap().node_mut(f).unwrap().fills.clear();
    ops(&mut s, json!([{"op":"link","node":f,"pictures":[path],"animation":"drawing","overlay":true,"fps":4.0,"revision":3}]));
    let layer = mark(&s, f);
    let doc = s.doc().unwrap();
    let n = doc.node(layer).unwrap();
    assert_eq!(n.fills.len(), 2);
    assert_eq!(Motion::read(n).unwrap().link.unwrap().frames, 4);
    let saved = folder.path().join("animation.figcraft");
    figcraft_format::save_file(doc, &saved, None).unwrap();
    std::fs::remove_file(path).unwrap();
    let doc = figcraft_engine::cmd::file::load(saved.to_str().unwrap()).unwrap().0;
    let color = |time| {
        let pix = video::preview(&doc, f, true, time, 1.).unwrap();
        let rgba = figcraft_render::to_rgba8(&pix);
        <[u8; 4]>::try_from(&rgba[4 * 2420..4 * 2421]).unwrap()
    };
    let first = color(0.);
    let last = color(0.8);
    assert!(first[0] > first[2] && first[3].abs_diff(64) < 5, "{first:?}");
    assert!(last[2] > last[0] && last[3].abs_diff(191) < 5, "{last:?}");
    assert_eq!(first, color(0.));
    assert!(doc.node(id).is_some());
}
