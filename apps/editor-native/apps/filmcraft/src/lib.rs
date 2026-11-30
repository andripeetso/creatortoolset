//! What the editor gets from the computer it runs on, whoever shows its window: the desktop app (`main.rs`) and the
//! library that draws in another app's window (apps/embed) both start it with these.
#![cfg_attr(not(test), deny(clippy::unwrap_used, clippy::expect_used, clippy::panic, clippy::unimplemented, clippy::todo, clippy::unreachable))]

pub mod audio;
pub mod audio_in;
pub mod control_server;
pub mod file_filters;
pub mod host;
