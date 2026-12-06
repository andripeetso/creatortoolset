//! Creator Toolset integration crate for FilmCraft (`editor-native`).
//!
//! Provides:
//! - [`edj`]: Lossless EDJ v1/v2 data model, session metadata, and `DraftTimeline` interop.
//! - [`convert`]: Lossless bidirectional `EdjTimeline` <-> `filmcraft_project::Project` converter.
//! - [`takes`]: Take Picker logic, ripple-safe swap, J/L cut guards, and Try/Keep/Drop state.
//! - [`nle_bridge`]: AI NLE chat `state_view` and atomic batch command runner.
//! - [`relink`]: Local-media usage detection, fps-aware relinking, and unused-source cleanup.

#![cfg_attr(not(test), deny(clippy::unwrap_used, clippy::expect_used, clippy::panic, clippy::unimplemented, clippy::todo, clippy::unreachable,))]

pub mod convert;
pub mod edj;
mod graphic_cmd;
pub mod nle_bridge;
pub mod relink;
pub mod takes;

pub use convert::{
    ConvertError, META_EDJ_SIDECAR, META_SOURCE_JSON, META_SRC_KEY, MediaBinding, edj_color_to_label, edj_to_project_with_seq, fps_to_frame_rate,
    fractional_frame_to_tick, frame_to_tick, label_to_edj_color, project_to_edj, sequence_id, sidecar_track_ids, tick_to_fractional_frame, tick_to_frame,
};
pub use edj::{
    CreatorSessionMeta, DraftMarker, DraftTimeline, EDJ_VERSION, EdjCamera, EdjCaptions, EdjCrop, EdjGrade, EdjItem, EdjKey, EdjLink, EdjMarker, EdjSource,
    EdjTimeline, EdjTimelineHeader, EdjTrack, EdjTransition, KeyEase, KeyProp, LibraryClipMeta, LineTakes, MARKER_COLORS, Renders, Take, TakeCut, TakeLineMeta,
    Timeline, TransAlign, TransType, VersionInfo, VersionPlan, VersionPlanLine, draft_to_edj, is_video_track, marker_color_from_otio, marker_color_to_otio,
    round3, round6, track_covers_frame, track_number, trans_max_len, trans_span,
};
pub use nle_bridge::{
    NleAudioContext, NleRunCommand, NleRunOutcome, PlaceClipSpec, PlaceMode, RefSpec, StateViewOptions, active_video_clip_refs_at, clip_of_ref,
    gated_lufs, place_clip_on_timeline, run_commands, run_commands_with_context, source_kind_label, state_view, state_view_with_options,
    validate_track_id,
};
pub use relink::{
    LOCAL_PREFIX, LocalSourcesSummary, LocalUsage, SourceRefStats, is_local_key, local_sources_summary, referenced_sources, relink_timeline_source,
    remove_unused_sources, strip_extension,
};
pub use takes::{ClipHit, TakeError, TakeRow, TakeTryState, clip_for, letter_of, line_of, line_span, next_line_clip, ripple_tail_trim, swap_take, take_rows};
