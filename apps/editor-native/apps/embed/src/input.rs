//! The host view's events (include/filmcraft_embed.h) as egui's.

use egui::{Event, Key, Modifiers, MouseWheelUnit, PointerButton, pos2, vec2};
use serde::Deserialize;

/// One thing that happened in the host's view. Lengths are in the view's points.
#[derive(Debug, Deserialize)]
#[serde(tag = "t", rename_all = "lowercase")]
pub enum HostEvent {
    Resize {
        w: f32,
        h: f32,
        scale: f32,
    },
    Visible {
        on: bool,
    },
    Theme {
        dark: bool,
        #[serde(default)]
        system: bool,
        accent: Option<[u8; 3]>,
    },
    Focus {
        on: bool,
    },
    Move {
        x: f32,
        y: f32,
    },
    Button {
        x: f32,
        y: f32,
        b: u8,
        down: bool,
        #[serde(default)]
        mods: u8,
    },
    Leave,
    Scroll {
        dx: f32,
        dy: f32,
        #[serde(default)]
        precise: bool,
        #[serde(default)]
        mods: u8,
    },
    Zoom {
        f: f32,
    },
    Key {
        code: u16,
        #[serde(default)]
        chars: String,
        down: bool,
        #[serde(default)]
        repeat: bool,
        #[serde(default)]
        mods: u8,
    },
    Mods {
        mods: u8,
    },
    Text {
        s: String,
    },
    Preedit {
        s: String,
    },
    Files {
        phase: String,
        #[serde(default)]
        paths: Vec<String>,
        x: f32,
        y: f32,
    },
}

/// The host's `mods` sum: 1 Shift, 2 Control, 4 Option, 8 Command.
pub fn modifiers(mods: u8) -> Modifiers {
    let cmd = mods & 8 != 0;
    Modifiers { shift: mods & 1 != 0, ctrl: mods & 2 != 0, alt: mods & 4 != 0, mac_cmd: cmd, command: cmd }
}

/// The key of an NSEvent: the keys that type nothing by their `keyCode`, the others by the character they type
/// without modifiers, so a shortcut follows the keyboard layout.
pub fn key(code: u16, chars: &str) -> Option<Key> {
    let named = match code {
        36 | 76 => "Enter",
        48 => "Tab",
        49 => "Space",
        51 => "Backspace",
        53 => "Escape",
        117 => "Delete",
        115 => "Home",
        119 => "End",
        116 => "PageUp",
        121 => "PageDown",
        123 => "ArrowLeft",
        124 => "ArrowRight",
        125 => "ArrowDown",
        126 => "ArrowUp",
        122 => "F1",
        120 => "F2",
        99 => "F3",
        118 => "F4",
        96 => "F5",
        97 => "F6",
        98 => "F7",
        100 => "F8",
        101 => "F9",
        109 => "F10",
        103 => "F11",
        111 => "F12",
        _ => match chars {
            // AppKit's charactersIgnoringModifiers still applies Shift; egui::Key has no variants for these
            "<" => return Some(Key::Comma),
            ">" => return Some(Key::Period),
            "_" => return Some(Key::Minus),
            "~" => return Some(Key::Backtick),
            "\"" => return Some(Key::Quote),
            ")" => return Some(Key::Num0),
            "@" => return Some(Key::Num2),
            "#" => return Some(Key::Num3),
            "$" => return Some(Key::Num4),
            "%" => return Some(Key::Num5),
            "^" => return Some(Key::Num6),
            "&" => return Some(Key::Num7),
            "*" => return Some(Key::Num8),
            "(" => return Some(Key::Num9),
            _ => chars,
        },
    };
    Key::from_name(named)
}

/// What the pointer and keyboard did, for one frame. `zoom` is the interface's zoom factor: the host's points are
/// that many of egui's.
pub struct Translator {
    pub modifiers: Modifiers,
    /// Keys pressed with Command held: AppKit never sends their release, so they are let go with Command.
    held_with_command: Vec<Key>,
    composing: bool,
    /// The previous frame opened a synthetic `TouchPhase::Start` scroll that still needs an `End`.
    scroll_open: bool,
}

impl Default for Translator {
    fn default() -> Self {
        Self { modifiers: Modifiers::NONE, held_with_command: Vec::new(), composing: false, scroll_open: false }
    }
}

impl Translator {
    /// Whether a follow-up frame is needed to close the synthetic scroll phase so hover tooltips resume.
    pub fn scroll_open(&self) -> bool {
        self.scroll_open
    }

    /// Drains queued events for one frame, prepending `TouchPhase::End` when the previous frame left a
    /// synthetic scroll open.
    pub fn take_events(&mut self, queued: &mut Vec<Event>) -> Vec<Event> {
        let mut out = Vec::with_capacity(queued.len() + usize::from(self.scroll_open));
        if self.scroll_open {
            out.push(Event::MouseWheel {
                unit: MouseWheelUnit::Point,
                delta: egui::Vec2::ZERO,
                phase: egui::TouchPhase::End,
                source: egui::MouseWheelSource::Trackpad,
                modifiers: Modifiers::NONE,
            });
        }
        let has_scroll = queued.iter().any(|e| matches!(e, Event::MouseWheel { phase: egui::TouchPhase::Start, .. }));
        out.append(queued);
        self.scroll_open = has_scroll;
        out
    }

    /// The egui events of a pointer, wheel, key or text event; `None` for the others (size, focus, files).
    pub fn events(&mut self, event: &HostEvent, zoom: f32, paste: impl FnOnce() -> Option<String>) -> Option<Vec<Event>> {
        Some(match event {
            HostEvent::Move { x, y } => vec![Event::PointerMoved(pos2(x / zoom, y / zoom))],
            HostEvent::Button { x, y, b, down, mods } => {
                let button = match b {
                    1 => PointerButton::Secondary,
                    2 => PointerButton::Middle,
                    _ => PointerButton::Primary,
                };
                let pos = pos2(x / zoom, y / zoom);
                let mut out = self.set_modifiers(*mods);
                out.extend([Event::PointerMoved(pos), Event::PointerButton { pos, button, pressed: *down, modifiers: self.modifiers }]);
                out
            }
            HostEvent::Leave => vec![Event::PointerGone],
            HostEvent::Scroll { dx, dy, precise, mods } => {
                let mut out = self.set_modifiers(*mods);
                let unit = if *precise { MouseWheelUnit::Point } else { MouseWheelUnit::Line };
                let delta = if *precise { vec2(dx / zoom, dy / zoom) } else { vec2(*dx, *dy) };
                let source = if *precise { egui::MouseWheelSource::Trackpad } else { egui::MouseWheelSource::Wheel };
                // no scroll smoothing: a Start ahead of each step puts egui "in touch", where it applies the step at once
                // instead of spreading wheel notches and fast flicks over the next frames
                out.push(Event::MouseWheel { unit, delta: egui::Vec2::ZERO, phase: egui::TouchPhase::Start, source, modifiers: self.modifiers });
                out.push(Event::MouseWheel { unit, delta, phase: egui::TouchPhase::Move, source, modifiers: self.modifiers });
                out
            }
            HostEvent::Zoom { f } => vec![Event::Zoom(*f)],
            HostEvent::Mods { mods } => self.set_modifiers(*mods),
            HostEvent::Key { code, chars, down, repeat, mods } => {
                let mut out = self.set_modifiers(*mods);
                let Some(key) = key(*code, chars) else { return Some(out) };
                if *down && self.modifiers.command && !self.held_with_command.contains(&key) {
                    self.held_with_command.push(key);
                }
                // Copy, Cut and Paste are events of their own in place of the key press, as from egui's desktop
                // integration: the editor's shortcut table reads them (ui-egui app/keys.rs)
                let clipboard = match key {
                    _ if !*down || !self.modifiers.command_only() => None,
                    Key::C => Some(Event::Copy),
                    Key::X => Some(Event::Cut),
                    // with no text to paste the press goes through, and Paste takes files or an image
                    Key::V => paste().filter(|text| !text.is_empty()).map(Event::Paste),
                    _ => None,
                };
                out.push(clipboard.unwrap_or(Event::Key { key, physical_key: None, pressed: *down, repeat: *repeat, modifiers: self.modifiers }));
                out
            }
            HostEvent::Text { s } => {
                let ended = std::mem::take(&mut self.composing);
                let text: String = s.chars().filter(|c| !c.is_control()).collect();
                match (ended, text.is_empty()) {
                    (true, _) => vec![Event::Ime(egui::ImeEvent::Commit(text))],
                    (false, true) => Vec::new(),
                    (false, false) => vec![Event::Text(text)],
                }
            }
            HostEvent::Preedit { s } => {
                self.composing = !s.is_empty();
                vec![Event::Ime(egui::ImeEvent::Preedit { text: s.clone(), active_range_chars: None })]
            }
            HostEvent::Resize { .. } | HostEvent::Visible { .. } | HostEvent::Theme { .. } | HostEvent::Focus { .. } | HostEvent::Files { .. } => return None,
        })
    }

    /// The modifiers as the host has them now, and the releases AppKit left out.
    fn set_modifiers(&mut self, mods: u8) -> Vec<Event> {
        let next = modifiers(mods);
        if next == self.modifiers {
            return Vec::new();
        }
        let mut out = vec![Event::ModifiersChanged(next)];
        if !next.command {
            out.extend(self.held_with_command.drain(..).map(|key| Event::Key { key, physical_key: None, pressed: false, repeat: false, modifiers: next }));
        }
        self.modifiers = next;
        out
    }
}
