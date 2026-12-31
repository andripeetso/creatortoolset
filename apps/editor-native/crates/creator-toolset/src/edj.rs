//! Lossless serde schema for Creator Toolset EDJ (v1/v2), Draft `Timeline`, Take Picker metadata,
//! and native-editor session/IPC payloads.
//!
//! Every extensible struct carries `#[serde(flatten)] pub extra: BTreeMap<String, Value>` so unknown
//! or AI-planned fields (`frame`, `under`, `split`, `focus`, `path`, `fx`, `look`, `ramp`, `enter`,
//! `zoom_to`, `pan_to`, `tilt_to`, `move`, `ease`, `fit_x`, `fit_y`, `processing`, etc.) survive
//! deserialization and serialization untouched.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fmt;

use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;

/// Highest EDJ schema version this crate reads and writes (`contracts/editor.ts` `EDJ_VERSION`).
pub const EDJ_VERSION: u32 = 2;

/// Tolerantly deserialize an integer frame count from JSON integer or whole/fractional float.
fn de_i64_tolerant<'de, D: Deserializer<'de>>(d: D) -> Result<i64, D::Error> {
    let v = Value::deserialize(d)?;
    if let Some(i) = v.as_i64() {
        return Ok(i);
    }
    if let Some(u) = v.as_u64() {
        return i64::try_from(u).map_err(|_| serde::de::Error::custom("frame count out of i64 range"));
    }
    if let Some(f) = v.as_f64() && f.is_finite() {
        return Ok(f.round() as i64);
    }
    Err(serde::de::Error::custom("expected integer or finite number"))
}

fn de_opt_i64_tolerant<'de, D: Deserializer<'de>>(d: D) -> Result<Option<i64>, D::Error> {
    let opt = Option::<Value>::deserialize(d)?;
    match opt {
        None | Some(Value::Null) => Ok(None),
        Some(v) => {
            if let Some(i) = v.as_i64() {
                Ok(Some(i))
            } else if let Some(u) = v.as_u64() {
                i64::try_from(u).map(Some).map_err(|_| serde::de::Error::custom("integer out of i64 range"))
            } else if let Some(f) = v.as_f64() && f.is_finite() {
                Ok(Some(f.round() as i64))
            } else {
                Err(serde::de::Error::custom("expected integer or finite number"))
            }
        }
    }
}

/// Top-level Creator Toolset EDJ document (`contracts/editor.ts` `Edj` / `src/lib/nle/model.ts` `NleTimeline`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct EdjTimeline {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub edj_version: Option<u32>,
    pub timeline: EdjTimelineHeader,
    #[serde(default)]
    pub sources: BTreeMap<String, EdjSource>,
    #[serde(default)]
    pub tracks: BTreeMap<String, EdjTrack>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub markers: Vec<EdjMarker>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub captions: Option<EdjCaptions>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

/// Alias matching the prompt's `Timeline` / `EdjTimeline` terminology.
pub type Timeline = EdjTimeline;

/// Header object (`edj.timeline`) carrying frame rate, dimensions, name, and timeline-level processing.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct EdjTimelineHeader {
    pub fps: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "de_opt_i64_tolerant")]
    pub duration: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub processing: Option<BTreeMap<String, Value>>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

impl Default for EdjTimelineHeader {
    fn default() -> Self {
        Self {
            fps: 30.0,
            width: Some(1920),
            height: Some(1080),
            duration: None,
            name: None,
            processing: None,
            extra: BTreeMap::new(),
        }
    }
}

/// Camera log-to-Rec.709 conversion or 3D LUT applied per source before grading (`EdjCamera`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct EdjCamera {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub curve: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lut: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
    pub on: bool,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

/// One source entry in `edj.sources` (covers media files, local pre-ingest clips, and `"design"` frames).
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct EdjSource {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", rename = "versionId")]
    pub version_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fps: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "de_opt_i64_tolerant")]
    pub tc: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub drop: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "de_opt_i64_tolerant")]
    pub dur: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub w: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub h: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub design: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub frame: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub camera: Option<EdjCamera>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", rename = "localPath")]
    pub local_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", rename = "localSize")]
    pub local_size: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none", rename = "mediaKind")]
    pub media_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alpha: Option<bool>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

impl EdjSource {
    /// True when this source is a still image with unbounded duration (`mediaKind == "image"`, or untyped `dur == 0`).
    pub fn is_still(&self) -> bool {
        self.media_kind.as_deref() == Some("image") || (self.media_kind.is_none() && self.dur == Some(0))
    }

    /// True when this source is a rendered Design frame (`kind == "design"`).
    pub fn is_design(&self) -> bool {
        self.kind.as_deref() == Some("design")
    }

    /// True when this source is a native FilmCraft multi-layer Graphic clip (`kind == "graphic"`).
    pub fn is_graphic(&self) -> bool {
        self.kind.as_deref() == Some("graphic")
    }

    /// True when this source carries an alpha channel (`alpha: true`, Design frame, or native Graphic).
    pub fn has_alpha(&self) -> bool {
        self.alpha.unwrap_or(false)
            || self.is_design()
            || self.is_graphic()
            || self.extra.get("alpha").and_then(Value::as_bool).unwrap_or(false)
    }

    /// Finite bounded duration in source frames, or `None` for stills and unknown-duration sources.
    pub fn bounded_dur(&self) -> Option<i64> {
        if self.is_still() {
            return None;
        }
        self.dur.filter(|&d| d > 0)
    }

    /// Remove transient host-injected disk path keys so exported EDJ never leaks Mac cache/proxy paths,
    /// while preserving `local: true` + `localPath` on un-ingested local-disk clips needed for relinking.
    pub fn strip_local_disk_paths(&mut self) {
        if self.local != Some(true) {
            self.local_path = None;
        }
        for key in [
            "file_path",
            "filePath",
            "proxy_path",
            "proxyPath",
            "thumb_path",
            "thumbPath",
            "localPath",
            "localProxyPath",
            "local_path",
            "local_proxy_path",
        ] {
            self.extra.remove(key);
        }
    }
}

/// One track in `edj.tracks` (`V1`, `V2`, `A1`, `A2`, `A3`, `A4`, …).
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct EdjTrack {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default)]
    pub items: Vec<EdjItem>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mute: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hidden: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub locked: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

impl EdjTrack {
    /// Whether this track contributes to playback and timeline length.
    pub fn is_live(&self) -> bool {
        self.enabled != Some(false) && !self.hidden.unwrap_or(false) && !self.mute.unwrap_or(false)
    }

    pub fn is_locked(&self) -> bool {
        self.locked.unwrap_or(false)
    }
}

/// Link identifier shared by linked clips (e.g., speaker video on V1 and voice on A1).
/// Preserves both string and integer forms across JSON round-trips.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(untagged)]
pub enum EdjLink {
    Str(String),
    Num(i64),
}

impl EdjLink {
    pub fn as_canonical_string(&self) -> String {
        match self {
            EdjLink::Str(s) => s.clone(),
            EdjLink::Num(n) => n.to_string(),
        }
    }
}

impl fmt::Display for EdjLink {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            EdjLink::Str(s) => f.write_str(s),
            EdjLink::Num(n) => write!(f, "{n}"),
        }
    }
}

/// Crop representation: either NLE `[left, top, right, bottom]` fractions or a Review `WindowCrop` object.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum EdjCrop {
    Rect([f64; 4]),
    Window(Value),
}

/// Keyframeable clip property (`contracts/editor.ts` `KEY_PROPS`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum KeyProp {
    Zoom,
    Pan,
    Tilt,
    Rot,
    Opacity,
    GainDb,
}

impl KeyProp {
    pub const ALL: [KeyProp; 6] = [
        KeyProp::Zoom,
        KeyProp::Pan,
        KeyProp::Tilt,
        KeyProp::Rot,
        KeyProp::Opacity,
        KeyProp::GainDb,
    ];

    pub fn static_default(self) -> f64 {
        match self {
            KeyProp::Zoom | KeyProp::Opacity => 1.0,
            KeyProp::Pan | KeyProp::Tilt | KeyProp::Rot | KeyProp::GainDb => 0.0,
        }
    }

    pub fn from_name(name: &str) -> Option<Self> {
        match name {
            "zoom" => Some(Self::Zoom),
            "pan" => Some(Self::Pan),
            "tilt" => Some(Self::Tilt),
            "rot" => Some(Self::Rot),
            "opacity" => Some(Self::Opacity),
            "gain_db" | "volume" => Some(Self::GainDb),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Zoom => "zoom",
            Self::Pan => "pan",
            Self::Tilt => "tilt",
            Self::Rot => "rot",
            Self::Opacity => "opacity",
            Self::GainDb => "gain_db",
        }
    }
}

/// Keyframe segment interpolation (`contracts/editor.ts` `KEY_EASES`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum KeyEase {
    Ease,
    #[default]
    Linear,
    Hold,
}

impl KeyEase {
    pub fn from_name(name: &str) -> Option<Self> {
        match name {
            "ease" => Some(Self::Ease),
            "linear" => Some(Self::Linear),
            "hold" => Some(Self::Hold),
            _ => None,
        }
    }
}

/// One keyframe `[source_frame, value, ease]` (`contracts/editor.ts` `Key`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct EdjKey(pub f64, pub f64, pub KeyEase);

/// Transition kind (`contracts/editor.ts` `TRANS_TYPES`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TransType {
    Dissolve,
    DipBlack,
    DipWhite,
    Crossfade,
}

impl TransType {
    pub fn from_name(name: &str) -> Option<Self> {
        match name {
            "dissolve" => Some(Self::Dissolve),
            "dip_black" => Some(Self::DipBlack),
            "dip_white" => Some(Self::DipWhite),
            "crossfade" => Some(Self::Crossfade),
            _ => None,
        }
    }
}

/// Transition alignment relative to the cut (`EdjTrans.at`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TransAlign {
    #[default]
    Center,
    Start,
    End,
}

impl TransAlign {
    pub fn from_name(name: &str) -> Option<Self> {
        match name {
            "center" => Some(Self::Center),
            "start" => Some(Self::Start),
            "end" => Some(Self::End),
            _ => None,
        }
    }
}

/// A transition attached to the later clip of an abutting cut (`EdjTrans`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct EdjTransition {
    #[serde(rename = "type")]
    pub kind: TransType,
    #[serde(deserialize_with = "de_i64_tolerant")]
    pub len: i64,
    pub at: TransAlign,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

/// ASC CDL-equivalent primaries grade (`contracts/grade.ts` `Grade`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct EdjGrade {
    pub lift: [f64; 3],
    pub gamma: [f64; 3],
    pub gain: [f64; 3],
    pub offset: [f64; 3],
    pub contrast: f64,
    pub pivot: f64,
    pub sat: f64,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

impl Default for EdjGrade {
    fn default() -> Self {
        Self {
            lift: [0.0, 0.0, 0.0],
            gamma: [0.0, 0.0, 0.0],
            gain: [1.0, 1.0, 1.0],
            offset: [0.0, 0.0, 0.0],
            contrast: 1.0,
            pivot: 0.435,
            sat: 1.0,
            extra: BTreeMap::new(),
        }
    }
}

/// One clip item on an EDJ track (`contracts/editor.ts` `EdjItem` / `model.ts` `NleItem`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct EdjItem {
    pub src: String,
    #[serde(deserialize_with = "de_i64_tolerant")]
    pub rec: i64,
    #[serde(deserialize_with = "de_i64_tolerant")]
    pub len: i64,
    #[serde(rename = "in")]
    pub in_frame: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub link: Option<EdjLink>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub zoom: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pan: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tilt: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rot: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub flip: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub crop: Option<EdjCrop>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub opacity: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blend_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub speed: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rev: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gain_db: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub norm_db: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub freeze: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "de_opt_i64_tolerant")]
    pub fade_in: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "de_opt_i64_tolerant")]
    pub fade_out: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub keys: Option<BTreeMap<KeyProp, Vec<EdjKey>>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trans: Option<EdjTransition>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub grade: Option<EdjGrade>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub processing: Option<BTreeMap<String, Value>>,
    /// Native FilmCraft graphic layers (`graphic_text` / `graphic_shape` effect instances), stored losslessly.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub graphic_layers: Vec<filmcraft_project::EffectInstance>,
    /// Native FilmCraft graphic-clip metadata (roll, responsive intro/outro, template link).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub graphic_meta: Option<filmcraft_project::graphic_design::GraphicMeta>,
    /// Transient editor clip handle (`_k`, stripped on save).
    #[serde(default, skip_serializing_if = "Option::is_none", rename = "_k")]
    pub handle: Option<String>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

impl EdjItem {
    /// Minimal item constructor with all optional fields cleared.
    pub fn new(src: impl Into<String>, rec: i64, len: i64, in_frame: f64) -> Self {
        Self {
            src: src.into(),
            rec,
            len,
            in_frame,
            link: None,
            zoom: None,
            pan: None,
            tilt: None,
            rot: None,
            flip: None,
            crop: None,
            opacity: None,
            blend_mode: None,
            speed: None,
            rev: None,
            gain_db: None,
            norm_db: None,
            enabled: None,
            color: None,
            freeze: None,
            fade_in: None,
            fade_out: None,
            keys: None,
            trans: None,
            grade: None,
            processing: None,
            graphic_layers: Vec::new(),
            graphic_meta: None,
            handle: None,
            extra: BTreeMap::new(),
        }
    }

    pub fn end(&self) -> i64 {
        self.rec + self.len
    }

    pub fn is_enabled(&self) -> bool {
        self.enabled != Some(false)
    }

    pub fn prop_value(&self, prop: KeyProp) -> Option<f64> {
        match prop {
            KeyProp::Zoom => self.zoom,
            KeyProp::Pan => self.pan,
            KeyProp::Tilt => self.tilt,
            KeyProp::Rot => self.rot,
            KeyProp::Opacity => self.opacity,
            KeyProp::GainDb => self.gain_db,
        }
    }

    pub fn set_prop_value(&mut self, prop: KeyProp, value: Option<f64>) {
        match prop {
            KeyProp::Zoom => self.zoom = value,
            KeyProp::Pan => self.pan = value,
            KeyProp::Tilt => self.tilt = value,
            KeyProp::Rot => self.rot = value,
            KeyProp::Opacity => self.opacity = value,
            KeyProp::GainDb => self.gain_db = value,
        }
    }
}

/// Timeline marker (`contracts/editor.ts` `EdjMarker`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct EdjMarker {
    #[serde(deserialize_with = "de_i64_tolerant")]
    pub frame: i64,
    pub name: String,
    pub color: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "de_opt_i64_tolerant")]
    pub dur: Option<i64>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

/// Caption Studio link on an EDJ timeline (`contracts/editor.ts` `EdjCaptions`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct EdjCaptions {
    pub project: String,
    pub clip: String,
    pub burn: bool,
    pub from: Vec<(i64, i64, String, f64)>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

/// One reading of a script line (`contracts/editor.ts` `Take`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Take {
    pub first: i64,
    pub last: i64,
    pub score: f64,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

/// A take ready to be laid on a timeline (`contracts/editor.ts` `TakeCut`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct TakeCut {
    pub first: i64,
    pub last: i64,
    pub score: f64,
    pub src: String,
    pub s: f64,
    pub e: f64,
    pub cut: Vec<[f64; 2]>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

/// `GET /api/editor/:id/takes/:line` payload (`contracts/editor.ts` `LineTakes`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct LineTakes {
    pub line: String,
    pub text: String,
    pub takes: Vec<TakeCut>,
    #[serde(default)]
    pub sources: BTreeMap<String, EdjSource>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

/// One script line and its ranked takes (`contracts/editor.ts` `Line`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct TakeLineMeta {
    pub id: String,
    pub text: String,
    #[serde(default)]
    pub takes: Vec<Take>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

/// One line choice inside a [`VersionPlan`].
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct VersionPlanLine {
    pub line: String,
    pub take: Take,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

/// One version's script plan (`contracts/editor.ts` `VersionPlan`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct VersionPlan {
    pub name: String,
    pub title: String,
    #[serde(default)]
    pub lines: Vec<VersionPlanLine>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

/// What the server renderer draws of a timeline (`contracts/editor.ts` `Renders`).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Renders {
    pub edj_version: u32,
    #[serde(default)]
    pub tracks: BTreeMap<String, Vec<String>>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

/// Metadata for a draft version shown in the native editor version switcher.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct VersionInfo {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", rename = "trashedAt")]
    pub trashed_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active: Option<bool>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

/// Media Library clip metadata surfaced to the native editor's Media Pool & drop handler.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct LibraryClipMeta {
    #[serde(rename = "versionId")]
    pub version_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none", rename = "assetId")]
    pub asset_id: Option<String>,
    #[serde(default, alias = "title")]
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none", rename = "filePath")]
    pub file_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", rename = "proxyPath")]
    pub proxy_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fps: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "de_opt_i64_tolerant")]
    pub dur: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none", alias = "width")]
    pub w: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none", alias = "height")]
    pub h: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none", rename = "hasAudio")]
    pub has_audio: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", rename = "mediaKind", alias = "kind")]
    pub media_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", rename = "localPath")]
    pub local_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", rename = "localSize")]
    pub local_size: Option<u64>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

/// Session descriptor passed when opening a Creator Toolset edit in the native editor.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct CreatorSessionMeta {
    #[serde(rename = "editId")]
    pub edit_id: String,
    #[serde(rename = "draftName")]
    pub draft_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none", rename = "editName")]
    pub edit_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", rename = "projectId")]
    pub project_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", rename = "workspaceId")]
    pub workspace_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", rename = "serverUrl")]
    pub server_url: Option<String>,
    #[serde(default)]
    pub versions: Vec<VersionInfo>,
    #[serde(default)]
    pub lines: Vec<TakeLineMeta>,
    #[serde(default)]
    pub plans: Vec<VersionPlan>,
    #[serde(default, rename = "libraryClips")]
    pub library_clips: Vec<LibraryClipMeta>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub renders: Option<Renders>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

// -------------------------------------------------------------------------------------------------
// Helpers on EdjTimeline (shared by convert, takes, nle_bridge, relink)
// -------------------------------------------------------------------------------------------------

/// True if track id is a video track (`V1`, `V2`, …).
pub fn is_video_track(track_id: &str) -> bool {
    track_id.starts_with('V')
}

/// Numeric index of a track id (`"V2"` -> `2`, `"A1"` -> `1`).
pub fn track_number(track_id: &str) -> i32 {
    track_id.get(1..).and_then(|s| s.parse::<i32>().ok()).unwrap_or(0)
}

/// Tracks whose picture scales to cover the frame (`picture.ts` `covers`).
pub fn track_covers_frame(track_id: &str) -> bool {
    matches!(track_id, "V0" | "V1" | "V2" | "V5")
}

/// Known Resolve/EDJ marker color names -> OTIO uppercase color names (`contracts/editor.ts` `MARKER_COLORS`).
pub const MARKER_COLORS: [(&str, &str); 8] = [
    ("Red", "RED"),
    ("Yellow", "YELLOW"),
    ("Green", "GREEN"),
    ("Cyan", "CYAN"),
    ("Blue", "BLUE"),
    ("Purple", "PURPLE"),
    ("Pink", "PINK"),
    ("Lavender", "MAGENTA"),
];

/// Convert a Resolve/EDJ marker color name to OTIO uppercase (`markerToPublic`).
pub fn marker_color_to_otio(color: &str) -> String {
    MARKER_COLORS
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(color))
        .map(|(_, v)| (*v).to_string())
        .unwrap_or_else(|| color.to_ascii_uppercase())
}

/// Convert an OTIO/public marker color name back to Resolve/EDJ color name (`markerToEdj`).
pub fn marker_color_from_otio(color: &str) -> String {
    if let Some((k, _)) = MARKER_COLORS.iter().find(|(_, v)| v.eq_ignore_ascii_case(color)) {
        return (*k).to_string();
    }
    let mut chars = color.chars();
    match chars.next() {
        Some(first) => format!("{}{}", first.to_ascii_uppercase(), chars.as_str().to_ascii_lowercase()),
        None => "Blue".to_string(),
    }
}

/// Round a float to 3 decimal places (`model.ts` `r3`).
pub fn round3(v: f64) -> f64 {
    (v * 1000.0).round() / 1000.0
}

/// Round a float to 6 decimal places (`draft.ts` `r6`).
pub fn round6(v: f64) -> f64 {
    (v * 1_000_000.0).round() / 1_000_000.0
}

impl EdjTimeline {
    /// Timeline frame rate (falls back to 30.0 if non-positive or non-finite).
    pub fn fps(&self) -> f64 {
        if self.timeline.fps.is_finite() && self.timeline.fps > 0.0 {
            self.timeline.fps
        } else {
            30.0
        }
    }

    /// Timeline width in pixels (checks `timeline.width`, then `timeline.extra["w"]`, default 1920).
    pub fn width(&self) -> u32 {
        self.timeline
            .width
            .or_else(|| self.timeline.extra.get("w").and_then(Value::as_u64).and_then(|v| u32::try_from(v).ok()))
            .filter(|&w| w > 0)
            .unwrap_or(1920)
    }

    /// Timeline height in pixels (checks `timeline.height`, then `timeline.extra["h"]`, default 1080).
    pub fn height(&self) -> u32 {
        self.timeline
            .height
            .or_else(|| self.timeline.extra.get("h").and_then(Value::as_u64).and_then(|v| u32::try_from(v).ok()))
            .filter(|&h| h > 0)
            .unwrap_or(1080)
    }

    /// Minimum `edj_version` needed to represent this timeline (`contracts/editor.ts` `edjVersion`).
    pub fn edj_version_needed(&self) -> u32 {
        if self.captions.is_some() {
            return 2;
        }
        if self.sources.values().any(|s| s.camera.is_some() || s.is_design()) {
            return 2;
        }
        let has_v2_item = self.tracks.values().any(|t| {
            t.items
                .iter()
                .any(|it| it.keys.is_some() || it.trans.is_some() || it.norm_db.is_some() || it.grade.is_some())
        });
        if has_v2_item { 2 } else { 1 }
    }

    /// Timeline duration in frames (`model.ts` `lengthOf`): max end of enabled items on live tracks.
    pub fn length_frames(&self) -> i64 {
        self.tracks
            .values()
            .filter(|t| t.is_live())
            .flat_map(|t| t.items.iter().filter(|i| i.is_enabled()).map(EdjItem::end))
            .max()
            .unwrap_or(0)
            .max(0)
    }

    /// Source frames consumed per timeline frame for `item` (`model.ts` `rateOf`).
    pub fn rate_of(&self, item: &EdjItem) -> f64 {
        let fps = self.fps();
        let sfps = self
            .sources
            .get(&item.src)
            .and_then(|s| s.fps)
            .filter(|f| f.is_finite() && *f > 0.0)
            .unwrap_or(fps);
        let speed = item.speed.filter(|s| s.is_finite() && *s > 0.0).unwrap_or(1.0);
        (sfps / fps) * speed
    }

    /// Timeline frames `item` can still be extended before its head / after its tail (`model.ts` `roomOf`).
    /// `after == None` means unbounded (still image, freeze frame, or unknown source duration).
    pub fn room_of(&self, item: &EdjItem) -> (i64, Option<i64>) {
        let rate = self.rate_of(item);
        let before = ((item.in_frame / rate) + 1e-6).floor().max(0.0) as i64;
        let dur = self.sources.get(&item.src).and_then(EdjSource::bounded_dur);
        let after = if item.freeze == Some(true) {
            None
        } else {
            dur.map(|d| (((d as f64 - item.in_frame) / rate + 1e-6).floor() as i64 - item.len).max(0))
        };
        (before, after)
    }

    /// Assign deterministic transient `_k` handles to every clip that does not yet have one (`model.ts` `withKeys`).
    pub fn ensure_keys(&mut self) {
        let mut next: u64 = 1;
        for tr in self.tracks.values() {
            for it in &tr.items {
                if let Some(k) = &it.handle
                    && let Some(n) = k.strip_prefix('c').and_then(|s| s.parse::<u64>().ok())
                {
                    next = next.max(n.saturating_add(1));
                }
            }
        }
        for tr in self.tracks.values_mut() {
            for it in &mut tr.items {
                if it.handle.is_none() {
                    it.handle = Some(format!("c{next}"));
                    next = next.saturating_add(1);
                }
            }
        }
    }

    /// Allocate one fresh handle unique within this timeline.
    pub fn next_handle(&self) -> String {
        let mut next: u64 = 1;
        for tr in self.tracks.values() {
            for it in &tr.items {
                if let Some(k) = &it.handle
                    && let Some(n) = k.strip_prefix('c').and_then(|s| s.parse::<u64>().ok())
                {
                    next = next.max(n.saturating_add(1));
                }
            }
        }
        format!("c{next}")
    }

    /// Strip transient `_k` handles and local disk paths, clamp fades to clip length, sort tracks by `rec`, and update `timeline.duration` (`model.ts` `toSaved`).
    pub fn to_saved(&self) -> Self {
        let mut out = self.clone();
        for src in out.sources.values_mut() {
            src.strip_local_disk_paths();
        }
        for tr in out.tracks.values_mut() {
            for it in &mut tr.items {
                it.handle = None;
                if let Some(fi) = it.fade_in {
                    let clamped = fi.min(it.len).max(0);
                    it.fade_in = if clamped > 0 { Some(clamped) } else { None };
                }
                if let Some(fo) = it.fade_out {
                    let avail = (it.len - it.fade_in.unwrap_or(0)).max(0);
                    let clamped = fo.min(avail).max(0);
                    it.fade_out = if clamped > 0 { Some(clamped) } else { None };
                }
            }
            tr.items.sort_by_key(|i| i.rec);
        }
        out.timeline.duration = Some(out.length_frames());
        out
    }

    /// Validate and clamp all transitions against their abutting neighbours' handles (`model.ts` `fixTrans`).
    pub fn fix_trans(&mut self) {
        let track_ids: Vec<String> = self.tracks.keys().cloned().collect();
        for tid in track_ids {
            let items = match self.tracks.get(&tid) {
                Some(t) => t.items.clone(),
                None => continue,
            };
            let updates: Vec<Option<EdjTransition>> = items
                .iter()
                .enumerate()
                .map(|(idx, it)| {
                    let trans = it.trans.as_ref()?;
                    let (pre, post) = room_at_in_slice(self, &items, idx)?;
                    let max_len = trans_max_len(pre, post, trans.at);
                    let len = trans.len.min(max_len);
                    if len < 1 {
                        None
                    } else {
                        let mut fixed = trans.clone();
                        fixed.len = len;
                        Some(fixed)
                    }
                })
                .collect();
            if let Some(tr) = self.tracks.get_mut(&tid) {
                for (it, new_trans) in tr.items.iter_mut().zip(updates) {
                    it.trans = new_trans;
                }
            }
        }
    }

    /// Find a clip by its transient `_k` handle.
    pub fn find_by_key(&self, key: &str) -> Option<(&str, &EdjItem)> {
        for (tid, tr) in &self.tracks {
            if let Some(it) = tr.items.iter().find(|i| i.handle.as_deref() == Some(key)) {
                return Some((tid.as_str(), it));
            }
        }
        None
    }

    /// Return `keys` expanded with every clip sharing a `link` with any of them (`model.ts` `withLinked`).
    pub fn with_linked(&self, keys: &[String]) -> Vec<String> {
        // Direct lookups avoid scanning and hashing the entire timeline for a few unlinked clips.
        const DIRECT_LIMIT: usize = 8;
        let mut selected = HashMap::new();
        if keys.len() > DIRECT_LIMIT {
            selected.extend(keys.iter().map(|key| (key, None)));
            for item in self.tracks.values().flat_map(|track| &track.items) {
                if let Some(handle) = &item.handle
                    && let Some(slot) = selected.get_mut(handle)
                {
                    // Match find_by_key even when a draft contains duplicate handles.
                    slot.get_or_insert(item);
                }
            }
        }

        let mut out = Vec::new();
        let mut links = Vec::new();
        for key in keys {
            let item = if keys.len() <= DIRECT_LIMIT {
                if out.contains(key) {
                    continue;
                }
                self.find_by_key(key).map(|(_, item)| item)
            } else {
                selected.remove(key).flatten()
            };
            if let Some(item) = item {
                out.push(key.clone());
                if let Some(link) = &item.link {
                    links.push(link);
                }
            }
        }
        if links.is_empty() {
            return out;
        }

        // Small groups can compare like types directly, without formatting every numeric link.
        let indexed = (links.len() > DIRECT_LIMIT).then(|| links.iter().map(|link| link.as_canonical_string()).collect::<HashSet<_>>());
        let matches = |link: &EdjLink| {
            if let Some(ids) = &indexed {
                return ids.contains(&link.as_canonical_string());
            }
            links.iter().any(|&other| match (link, other) {
                (EdjLink::Num(n), EdjLink::Str(s)) | (EdjLink::Str(s), EdjLink::Num(n)) => &n.to_string() == s,
                _ => link == other,
            })
        };
        let mut seen: HashSet<_> = keys.iter().collect();
        for item in self.tracks.values().flat_map(|track| &track.items) {
            if let (Some(link), Some(handle)) = (&item.link, &item.handle)
                && matches(link)
                && seen.insert(handle)
            {
                out.push(handle.clone());
            }
        }
        out
    }

    /// Track IDs ordered editor-style: `V3, V2, V1, A1, A2, A3`.
    pub fn track_order(&self) -> Vec<String> {
        let mut ids: Vec<String> = self.tracks.keys().cloned().collect();
        ids.sort_by(|a, b| match (is_video_track(a), is_video_track(b)) {
            (true, true) => track_number(b).cmp(&track_number(a)),
            (false, false) => track_number(a).cmp(&track_number(b)),
            (true, false) => std::cmp::Ordering::Less,
            (false, true) => std::cmp::Ordering::Greater,
        });
        ids
    }
}

/// Transition handle room at the cut before `items[idx]` (`model.ts` `roomAt`).
pub(crate) fn room_at_in_slice(tl: &EdjTimeline, items: &[EdjItem], idx: usize) -> Option<(i64, i64)> {
    let it = items.get(idx)?;
    let prev = items
        .iter()
        .enumerate()
        .find(|&(j, x)| j != idx && x.is_enabled() && x.end() == it.rec)
        .map(|(_, x)| x)?;
    let (it_before, _) = tl.room_of(it);
    let (_, prev_after) = tl.room_of(prev);
    let pre = it_before.min(prev.len);
    let post = match prev_after {
        Some(a) => a.min(it.len),
        None => it.len,
    };
    Some((pre, post))
}

/// Longest allowed transition duration for handle room `(pre, post)` and alignment `at` (`model.ts` `maxLen`).
pub fn trans_max_len(pre: i64, post: i64, at: TransAlign) -> i64 {
    match at {
        TransAlign::Start => post,
        TransAlign::End => pre,
        TransAlign::Center => (2 * pre + 1).min(2 * post),
    }
}

/// Frames of transition before and after the cut (`trans.ts` `transSpan`).
pub fn trans_span(len: i64, at: TransAlign) -> (i64, i64) {
    let pre = match at {
        TransAlign::Start => 0,
        TransAlign::End => len,
        TransAlign::Center => len / 2,
    };
    (pre, len - pre)
}

// -------------------------------------------------------------------------------------------------
// Draft Timeline (`contracts/editor.ts` `Timeline`) <-> `EdjTimeline` (`src/lib/nle/draft.ts`)
// -------------------------------------------------------------------------------------------------

/// Public Draft timeline (`contracts/editor.ts` `Timeline`), convertible to/from [`EdjTimeline`].
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct DraftTimeline {
    pub name: String,
    pub fps: f64,
    pub width: u32,
    pub height: u32,
    #[serde(default)]
    pub sources: BTreeMap<String, EdjSource>,
    #[serde(default)]
    pub tracks: BTreeMap<String, EdjTrack>,
    #[serde(default)]
    pub markers: Vec<DraftMarker>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub processing: Option<BTreeMap<String, Value>>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

/// Public Draft marker (`Timeline.markers[number]`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct DraftMarker {
    #[serde(deserialize_with = "de_i64_tolerant")]
    pub rec: i64,
    pub name: String,
    pub color: String,
    #[serde(default)]
    pub note: String,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "de_opt_i64_tolerant")]
    pub dur: Option<i64>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

/// Zoom needed to cover the frame, relative to the whole source fitted inside it.
pub(crate) fn cover_zoom(src: Option<&EdjSource>, w_tl: u32, h_tl: u32) -> f64 {
    let Some(s) = src else { return 1.0 };
    let (sw, sh) = (s.w.unwrap_or(0) as f64, s.h.unwrap_or(0) as f64);
    if !(sw > 0.0 && sh > 0.0 && w_tl > 0 && h_tl > 0) {
        return 1.0;
    }
    let rw = f64::from(w_tl) / sw;
    let rh = f64::from(h_tl) / sh;
    rw.max(rh) / rw.min(rh)
}

/// Convert a Creator Toolset server Draft `Timeline` into an editable [`EdjTimeline`] (`draft.ts` `toNle`).
pub fn draft_to_edj(draft: &DraftTimeline) -> EdjTimeline {
    let mut tracks = BTreeMap::new();
    for (tid, tr) in &draft.tracks {
        let mut out_tr = tr.clone();
        for it in &mut out_tr.items {
            if let Some(gdb) = it.extra.remove("gainDb").and_then(|v| v.as_f64()) {
                it.gain_db = Some(gdb);
            }
            let base = if track_covers_frame(tid) { cover_zoom(draft.sources.get(&it.src), draft.width, draft.height) } else { 1.0 };
            let zoom = it.zoom.unwrap_or(1.0) / base;
            it.zoom = if (zoom - 1.0).abs() < 1e-9 { None } else { Some(zoom) };
        }
        tracks.insert(tid.clone(), out_tr);
    }
    let markers = draft
        .markers
        .iter()
        .map(|m| EdjMarker {
            frame: m.rec,
            name: m.name.clone(),
            color: marker_color_from_otio(&m.color),
            note: if m.note.is_empty() { None } else { Some(m.note.clone()) },
            dur: m.dur.filter(|&d| d > 1),
            extra: m.extra.clone(),
        })
        .collect();
    EdjTimeline {
        edj_version: None,
        timeline: EdjTimelineHeader {
            fps: draft.fps,
            width: Some(draft.width),
            height: Some(draft.height),
            duration: None,
            name: Some(draft.name.clone()),
            processing: draft.processing.clone(),
            extra: BTreeMap::new(),
        },
        sources: draft.sources.clone(),
        tracks,
        markers,
        captions: None,
        extra: draft.extra.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn with_linked_keeps_first_match_and_appends_in_track_order() {
        let mut tl: EdjTimeline = serde_json::from_value(json!({"timeline": {"fps": 30}})).unwrap();
        let clip = |handle: Option<&str>, link| {
            let mut item = EdjItem::new("cam", 0, 30, 0.0);
            item.handle = handle.map(str::to_owned);
            item.link = link;
            item
        };
        tl.tracks.entry("A1".into()).or_default().items = vec![
            clip(Some("dup"), Some(EdjLink::Num(7))),
            clip(Some("audio"), Some(EdjLink::Num(2))),
            clip(None, Some(EdjLink::Num(7))),
            clip(Some("other"), Some(EdjLink::Str("07".into()))),
        ];
        tl.tracks.entry("V1".into()).or_default().items = vec![
            clip(Some("video"), Some(EdjLink::Str("2".into()))),
            clip(Some("dup"), Some(EdjLink::Str("07".into()))),
            clip(Some("mate"), Some(EdjLink::Str("7".into()))),
            clip(Some("mate"), Some(EdjLink::Num(2))),
            clip(Some("solo"), None),
        ];
        let mut keys = ["video", "missing", "solo", "dup", "video"].map(str::to_owned).to_vec();
        let expected = ["video", "solo", "dup", "audio", "mate"];
        assert_eq!(tl.with_linked(&keys), expected);
        keys.extend_from_within(..);
        assert_eq!(tl.with_linked(&keys), expected);
        assert_eq!(tl.with_linked(&["solo".into()]), ["solo"]);
        assert!(tl.with_linked(&[]).is_empty());
    }

    #[test]
    fn with_linked_expands_bulk_selection_in_timeline_order() {
        let mut tl: EdjTimeline = serde_json::from_value(json!({"timeline": {"fps": 30}})).unwrap();
        for i in 0..32 {
            let mut audio = EdjItem::new("cam", i, 1, 0.0);
            audio.handle = Some(format!("a{i}"));
            audio.link = Some(EdjLink::Str(i.to_string()));
            tl.tracks.entry("A1".into()).or_default().items.push(audio);
            let mut video = EdjItem::new("cam", i, 1, 0.0);
            video.handle = Some(format!("v{i}"));
            video.link = Some(EdjLink::Num(i));
            tl.tracks.entry("V1".into()).or_default().items.push(video);
        }
        let keys: Vec<_> = (16..32).rev().map(|i| format!("v{i}")).collect();
        let mut expected = keys.clone();
        expected.extend((16..32).map(|i| format!("a{i}")));
        assert_eq!(tl.with_linked(&keys), expected);
    }

    #[test]
    fn source_alpha_and_item_blend_mode_serde_backwards_compatible() {
        let legacy_src: EdjSource = serde_json::from_value(json!({ "path": "cam.mp4", "w": 1920, "h": 1080 })).unwrap();
        assert_eq!(legacy_src.alpha, None);
        assert!(!legacy_src.has_alpha());

        let alpha_src: EdjSource = serde_json::from_value(json!({ "file": "cards/v1/c1.webm", "w": 1080, "h": 1920, "alpha": true })).unwrap();
        assert_eq!(alpha_src.alpha, Some(true));
        assert!(alpha_src.has_alpha());
        let val = serde_json::to_value(&alpha_src).unwrap();
        assert_eq!(val.get("alpha"), Some(&json!(true)));

        let legacy_item: EdjItem = serde_json::from_value(json!({ "src": "cam", "rec": 0, "len": 30, "in": 0 })).unwrap();
        assert_eq!(legacy_item.blend_mode, None);

        let blended: EdjItem = serde_json::from_value(json!({ "src": "viz", "rec": 0, "len": 60, "in": 0, "blend_mode": "screen" })).unwrap();
        assert_eq!(blended.blend_mode.as_deref(), Some("screen"));
        let item_val = serde_json::to_value(&blended).unwrap();
        assert_eq!(item_val.get("blend_mode"), Some(&json!("screen")));
    }
}


