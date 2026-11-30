//! The host's events as egui's (include/filmcraft_embed.h).

use egui::{Event, Key, pos2};
use filmcraft_embed::input::{HostEvent, Translator, key};

fn parse(json: &str) -> HostEvent {
    serde_json::from_str(json).expect("an event of the header")
}

#[test]
fn every_event_of_the_header_parses() {
    for json in [
        r#"{"t":"resize","w":1200,"h":700,"scale":2}"#,
        r#"{"t":"visible","on":true}"#,
        r#"{"t":"focus","on":true}"#,
        r#"{"t":"move","x":10,"y":20}"#,
        r#"{"t":"button","x":10,"y":20,"b":0,"down":true,"mods":0}"#,
        r#"{"t":"leave"}"#,
        r#"{"t":"scroll","dx":0,"dy":-12,"precise":true,"mods":0}"#,
        r#"{"t":"zoom","f":1.02}"#,
        r#"{"t":"key","code":0,"chars":"a","down":true,"repeat":false,"mods":8}"#,
        r#"{"t":"mods","mods":8}"#,
        r#"{"t":"text","s":"a"}"#,
        r#"{"t":"preedit","s":"´"}"#,
        r#"{"t":"files","phase":"hover","paths":["/a.mov"],"x":10,"y":20}"#,
    ] {
        parse(json);
    }
}

#[test]
fn a_key_is_named_by_its_code_or_by_what_it_types() {
    assert_eq!(key(123, "\u{f702}"), Some(Key::ArrowLeft));
    assert_eq!(key(1, "s"), Some(Key::S));
    assert_eq!(key(49, " "), Some(Key::Space));
    assert_eq!(key(200, ""), None);
}

/// AppKit sends no key-up for a Command chord: without the release egui keeps S down after Cmd+S.
#[test]
fn a_key_pressed_with_command_is_released_with_command() {
    let mut t = Translator::default();
    let down = t.events(&parse(r#"{"t":"key","code":1,"chars":"s","down":true,"mods":8}"#), 1.0, || None).expect("key events");
    assert!(down.iter().any(|e| matches!(e, Event::Key { key: Key::S, pressed: true, modifiers, .. } if modifiers.command)));
    let up = t.events(&parse(r#"{"t":"mods","mods":0}"#), 1.0, || None).expect("modifier events");
    assert!(up.iter().any(|e| matches!(e, Event::Key { key: Key::S, pressed: false, .. })));
}

#[test]
fn command_v_pastes_the_clipboard() {
    let mut t = Translator::default();
    let events = t.events(&parse(r#"{"t":"key","code":9,"chars":"v","down":true,"mods":8}"#), 1.0, || Some("clip".into())).expect("key events");
    assert!(events.iter().any(|e| matches!(e, Event::Paste(s) if s == "clip")));
    assert!(!events.iter().any(|e| matches!(e, Event::Key { key: Key::V, .. })), "the paste stands in for the press, or it runs twice");
    // nothing to paste as text: the press itself, so Paste can take files or an image
    let mut t = Translator::default();
    let events = t.events(&parse(r#"{"t":"key","code":9,"chars":"v","down":true,"mods":8}"#), 1.0, || None).expect("key events");
    assert!(events.iter().any(|e| matches!(e, Event::Key { key: Key::V, pressed: true, .. })));
}

/// The pointer is where the person sees it when the interface is zoomed.
#[test]
fn the_pointer_follows_the_interface_zoom() {
    let mut t = Translator::default();
    let events = t.events(&parse(r#"{"t":"move","x":100,"y":50}"#), 2.0, || None).expect("pointer events");
    assert!(matches!(events[0], Event::PointerMoved(p) if p == pos2(50.0, 25.0)));
}

#[test]
fn composed_text_is_committed_and_plain_text_is_typed() {
    let mut t = Translator::default();
    t.events(&parse(r#"{"t":"preedit","s":"´"}"#), 1.0, || None);
    let commit = t.events(&parse(r#"{"t":"text","s":"é"}"#), 1.0, || None).expect("text events");
    assert!(matches!(&commit[0], Event::Ime(egui::ImeEvent::Commit(s)) if s == "é"));
    let typed = t.events(&parse(r#"{"t":"text","s":"a"}"#), 1.0, || None).expect("text events");
    assert!(matches!(&typed[0], Event::Text(s) if s == "a"));
}
