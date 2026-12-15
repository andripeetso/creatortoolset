//! Slide-local motion. Persist only extensions to FigCraft's native tracks on the nodes
//! they belong to. Both menu actions and automation go through document commands.
use figcraft_doc::anim::motion::Ease;
use figcraft_doc::color::{PaintKind, Playhead};
use figcraft_doc::geom::{
    Affine, BezPath, Point, Rect,
    kurbo::{ParamCurve, ParamCurveArclen},
};
use figcraft_doc::{Document, Node, NodeId, NodeKind, VectorNetwork};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;

mod commands;
pub use commands::{cli, requests};
mod panel;
pub use panel::Panel;
mod link;
pub mod sequence;
pub mod sound;
#[cfg(test)]
mod tests;
mod tracking;

const KEY: &str = "ct.motion.v1";

#[derive(Serialize, Deserialize, Debug, Clone)]
struct Key {
    ms: f64,
    value: f64,
    #[serde(default)]
    ease: Ease,
}
type Curve = Vec<Key>;

fn sample(keys: &[Key], ms: f64, base: f64) -> f64 {
    let i = keys.partition_point(|k| k.ms <= ms);
    if i == 0 {
        return keys.first().map_or(base, |k| k.value);
    }
    let a = &keys[i - 1];
    let Some(b) = keys.get(i) else { return a.value };
    let t = a.ease.ease(((ms - a.ms) / (b.ms - a.ms)) as f32) as f64;
    a.value + (b.value - a.value) * t
}

#[derive(Default, Serialize, Deserialize, Debug, Clone)]
#[serde(default, rename_all = "camelCase")]
struct Motion {
    #[serde(skip_serializing_if = "Option::is_none")]
    duration: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    fps: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    poster: Option<u32>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    from: Curve,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    to: Curve,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    x: Curve,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    y: Curve,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    source: Curve,
    #[serde(skip_serializing_if = "Option::is_none")]
    anchor: Option<Anchor>,
    #[serde(skip_serializing_if = "Option::is_none")]
    link: Option<link::Link>,
    #[serde(flatten)]
    other: BTreeMap<String, Value>,
}
impl Motion {
    fn read(n: &Node) -> Option<Self> {
        serde_json::from_str(n.plugin_data.get(KEY)?).ok()
    }
    fn tracks(&self) -> [&Curve; 5] {
        [&self.from, &self.to, &self.x, &self.y, &self.source]
    }
    fn animated(&self) -> bool {
        self.link.is_some() || self.tracks().iter().any(|c| !c.is_empty())
    }
    fn validate(&self) -> Result<(), String> {
        if self.duration == Some(0) || self.fps == Some(0) {
            return Err("Duration and frame rate must be positive".into());
        }
        for c in self.tracks() {
            if c.iter().any(|k| k.ms < 0.) || c.windows(2).any(|w| w[0].ms >= w[1].ms) {
                return Err("Keys need increasing, nonnegative times in milliseconds".into());
            }
        }
        if self.source.iter().any(|k| k.value < 0.) {
            return Err("Source time must be nonnegative".into());
        }
        Ok(())
    }
    fn set(&self, id: NodeId) -> Value {
        let v = json!(self);
        json!({"command":"node.set","params":{"ids":[id],"props":{"pluginData":{(KEY):if v==json!({}){Value::Null}else{Value::String(v.to_string())}}}}})
    }
}

pub fn moving(n: &Node) -> bool {
    Motion::read(n).is_some_and(|m| m.animated())
}
pub fn timing(doc: &Document, id: NodeId, mut base: crate::video::Length) -> crate::video::Length {
    let mut last = base.ms;
    for layer in doc.subtree(id) {
        let Some(m) = doc.node(layer).and_then(Motion::read) else { continue };
        for c in m.tracks() {
            if let Some(k) = c.last() {
                last = last.max(k.ms.ceil() as u32)
            }
        }
        if let Some(link) = m.link
            && link.fps > 0
        {
            last = last.max((link.frames as f64 * 1000. / link.fps as f64).ceil() as u32)
        }
    }
    base.ms = last;
    if let Some(m) = doc.node(id).and_then(Motion::read) {
        base.ms = m.duration.filter(|v| *v > 0).unwrap_or(base.ms);
        base.fps = m.fps.filter(|v| *v > 0).unwrap_or(base.fps);
    }
    base
}
pub fn poster(doc: &Document, id: NodeId) -> Option<u32> {
    doc.node(id).and_then(Motion::read)?.poster
}

#[derive(Serialize, Deserialize, Debug, Clone)]
struct Quote {
    text: String,
    before: String,
    after: String,
    start: usize,
}
impl Quote {
    fn new(s: &str, a: usize, b: usize) -> Result<Self, String> {
        let chars: Vec<_> = s.chars().collect();
        if a >= b || b > chars.len() {
            return Err("Select part of the text".into());
        }
        Ok(Self { text: chars[a..b].iter().collect(), before: chars[..a].iter().collect(), after: chars[b..].iter().collect(), start: a })
    }
    fn locate(&self, s: &str) -> Option<(usize, usize)> {
        let len = self.text.chars().count();
        let mut best = None;
        let mut ambiguous = false;
        for (offset, _) in s.match_indices(&self.text) {
            let left = &s[..offset];
            let right = &s[offset + self.text.len()..];
            let score = left.chars().rev().zip(self.before.chars().rev()).take_while(|(a, b)| a == b).count()
                + right.chars().zip(self.after.chars()).take_while(|(a, b)| a == b).count();
            if best.is_none_or(|(n, _)| score > n) {
                best = Some((score, left.chars().count()));
                ambiguous = false
            } else if best.is_some_and(|(n, _)| n == score) {
                ambiguous = true
            }
        }
        let (_, a) = best?;
        (!ambiguous).then_some((a, a + len))
    }
}

#[derive(Serialize, Deserialize, Debug, Clone)]
struct Anchor {
    target: NodeId,
    frame: NodeId,
    name: String,
    quote: Option<Quote>,
    // Transform from the unit square around the original target into the slide.
    basis: [f64; 6],
    #[serde(default)]
    mark: String,
    #[serde(default)]
    lines: Vec<[f64; 4]>,
}
fn boxes(n: &Node, quote: Option<&Quote>) -> Option<Vec<Rect>> {
    if let Some(q) = quote {
        let NodeKind::Text(text) = &n.kind else { return None };
        let (a, b) = q.locate(&text.characters)?;
        let (layout, dy) = figcraft_text::layout_node(n)?;
        let rects: Vec<_> = layout.selection_rects(a, b).into_iter().map(|r| r + figcraft_doc::geom::Vec2::new(0., dy)).collect();
        return (!rects.is_empty()).then_some(rects);
    }
    Some(vec![n.local_rect()])
}
fn unit(r: Rect) -> Affine {
    Affine::translate((r.x0, r.y0)) * Affine::scale_non_uniform(r.width().max(0.001), r.height().max(0.001))
}
fn bounds(rs: &[Rect]) -> Rect {
    rs.iter().copied().reduce(|a, b| a.union(b)).unwrap_or_default()
}
fn relative(doc: &Document, frame: NodeId, id: NodeId) -> Affine {
    doc.world_transform(frame).inverse() * doc.world_transform(id)
}
impl Anchor {
    fn resolve(&self, doc: &Document, frame: NodeId) -> Option<(NodeId, Vec<Rect>)> {
        let id = if frame == self.frame {
            if crate::video::slide(doc, self.target) != Some(frame) {
                return None;
            }
            self.target
        } else {
            // IDs change on duplicate/paste. Follow only an unambiguous local match.
            let mut candidates = doc.subtree(frame).into_iter().filter(|id| doc.node(*id).is_some_and(|n| n.name == self.name));
            let id = candidates.next()?;
            if candidates.next().is_some() {
                return None;
            }
            id
        };
        Some((id, boxes(doc.node(id)?, self.quote.as_ref())?))
    }
}

/// Clip by distance along the actual cubic segments. Preserve pen lifts and control points.
fn trim(path: &BezPath, from: f64, to: f64) -> BezPath {
    let mut out = BezPath::new();
    let length = path.segments().map(|s| s.arclen(0.01)).sum::<f64>();
    let (lo, hi) = (from.clamp(0., 1.) * length, to.clamp(0., 1.) * length);
    let mut dist = 0.;
    let mut last = None;
    for seg in path.segments() {
        let n = seg.arclen(0.01);
        if n > 0. && dist < hi && dist + n > lo {
            let a = seg.inv_arclen((lo - dist).max(0.), 0.01);
            let b = seg.inv_arclen((hi - dist).min(n), 0.01);
            let part = seg.subsegment(a..b);
            if last != Some(part.start()) {
                out.move_to(part.start())
            }
            last = Some(part.end());
            out.push(part.as_path_el());
        }
        dist += n;
        if dist >= hi {
            break;
        }
    }
    out
}

fn lines(rs: &[Rect]) -> Vec<[f64; 4]> {
    rs.iter().map(|r| [r.x0, r.y0, r.x1, r.y1]).collect()
}

pub fn evaluate(doc: &mut Document, frame: NodeId, ms: f64) {
    let nodes: Vec<_> = doc.subtree(frame).into_iter().filter_map(|id| Some((id, Motion::read(doc.node(id)?)?))).collect();
    for (id, m) in &nodes {
        if !m.animated() {
            continue;
        }
        let Some(n) = doc.node_mut(*id) else { continue };
        n.transform = Affine::translate((sample(&m.x, ms, 0.), sample(&m.y, ms, 0.))) * n.transform;
        if let Some(link) = &m.link
            && link.frames > 1
        {
            let at = ((sample(&m.source, ms, ms).max(0.) * f64::from(link.fps) / 1000.) as usize).min(link.frames - 1);
            for (i, paint) in n.fills.iter_mut().take(link.frames).enumerate() {
                paint.visible = i == at;
            }
        }
        if !m.source.is_empty() {
            for p in n.fills.iter_mut().chain(&mut n.strokes) {
                if let PaintKind::Image(i) = &mut p.kind {
                    i.video.playhead = Some(Playhead { playing: false, offset: sample(&m.source, ms, ms).max(0.) / 1000. });
                }
            }
        }
    }
    for (id, m) in nodes {
        if let Some(a) = &m.anchor
            && let Some((target, rs)) = a.resolve(doc, frame)
        {
            let xf = relative(doc, frame, target);
            let basis = Affine::new(a.basis);
            let world = doc.world_transform(frame);
            let delta = xf * unit(bounds(&rs)) * basis.inverse();
            let old = doc.world_transform(id);
            if delta.as_coeffs().iter().all(|x| x.is_finite()) {
                let _ = doc.set_world_transform(id, world * delta * world.inverse() * old);
                // Split a newly wrapped word across its lines. Keep a hand-edited
                // original path for ordinary translations and resizes.
                if (rs.len() > 1 || a.lines.len() > 1) && lines(&rs) != a.lines && !a.mark.is_empty() {
                    let path = commands::shape(&a.mark, &rs);
                    let local = doc.world_transform(id).inverse() * world * xf;
                    if let Some(n) = doc.node_mut(id) {
                        n.kind = NodeKind::Vector { network: VectorNetwork::from_path(&(local * path)).into() };
                    }
                }
            }
        }
        if m.from.is_empty() && m.to.is_empty() {
            continue;
        }
        let Some(n) = doc.node_mut(id) else { continue };
        if let NodeKind::Vector { network } = &n.kind {
            let (a, b) = (sample(&m.from, ms, 0.), sample(&m.to, ms, 1.));
            if a >= b {
                n.opacity = 0.
            } else if a > 0. || b < 1. {
                let part = trim(&network.stroke_path(), a, b);
                n.kind = NodeKind::Vector { network: VectorNetwork::from_path(&part).into() };
            }
        }
    }
}
