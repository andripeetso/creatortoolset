//! Link an Animator source. Transparent frames use the normal image store and
//! survive a save, a server handoff and a disconnected source computer.
use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use std::path::Path;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(super) struct Link {
    pub id: String,
    pub revision: u64,
    pub fps: f64,
    pub frames: usize,
    #[serde(default)]
    assets: Vec<String>,
    #[serde(default)]
    overlay: bool,
}

impl Link {
    fn slots(&self, n: &Node) -> Vec<Option<usize>> {
        let mut images = n
            .fills
            .iter()
            .enumerate()
            .filter_map(|(i, p)| match &p.kind {
                PaintKind::Image(p) => Some((i, p.image.as_str())),
                _ => None,
            })
            .collect::<Vec<_>>();
        if self.assets.is_empty() {
            // Older files held a sequence of image paints in order.
            return images.into_iter().take(self.frames).map(|(i, _)| Some(i)).collect();
        }
        self.assets
            .iter()
            .map(|hash| {
                let at = images.iter().position(|(_, key)| key == hash)?;
                Some(images.remove(at).0)
            })
            .collect()
    }
    pub fn sample(&self, doc: &mut Document, id: NodeId, ms: f64) -> Result<(), String> {
        if self.frames <= 1 && !self.overlay {
            return Ok(());
        }
        let at = ((ms * self.fps / 1000.).floor() as usize).min(self.frames.saturating_sub(1));
        let slots = self.slots(doc.node(id).ok_or("Missing animation layer")?);
        if self.overlay {
            let source = self.assets.get(1).ok_or("Missing animation asset")?;
            let hash = overlay::picture(doc, source, at)?;
            let slot = slots.first().copied().flatten().ok_or("Missing animation poster")?;
            if let PaintKind::Image(i) = &mut doc.node_mut(id).unwrap().fills[slot].kind {
                i.image = hash;
                i.rendition = None;
            }
        } else {
            let n = doc.node_mut(id).unwrap();
            for (i, slot) in slots.into_iter().enumerate() {
                if let Some(index) = slot {
                    n.fills[index].visible = i == at;
                }
            }
        }
        Ok(())
    }
}

pub(super) fn attach(doc: &Document, node: NodeId, p: &Value, commands: &mut Vec<Value>) -> Result<(), String> {
    let n = doc.node(node).ok_or("Missing layer")?;
    let paths = p["pictures"].as_array().filter(|v| !v.is_empty()).ok_or("Missing animation pictures")?;
    let fps = p["fps"].as_f64().filter(|&v| v > 0.).ok_or("Missing frame rate")?;
    let id = p["animation"].as_str().ok_or("Missing animation ID")?.to_owned();
    let revision = p["revision"].as_u64().ok_or("Missing animation version")?;
    let mut m = Motion::read(n).unwrap_or_default();
    let updating = m.link.is_some();
    if !updating {
        if !matches!(n.kind, NodeKind::Frame) {
            return Err("Select a slide or a linked animation".into());
        }
        m = Motion::default();
    }
    let overlay = p["overlay"].as_bool() == Some(true);
    let old = m.link.as_ref().map(|link| link.slots(n)).unwrap_or_default();
    let mut assets = vec![];
    let mut inputs = vec![];
    let mut frames = paths.len();
    for path in paths {
        let path = Path::new(path.as_str().ok_or("Missing animation file")?);
        let bytes = std::fs::read(path).map_err(|e| e.to_string())?;
        let hash = figcraft_format::image_hash(&bytes);
        if overlay {
            if paths.len() != 1 {
                return Err("Expected one overlay movie".into());
            }
            let mut player = overlay::Overlay::open(bytes.into())?;
            frames = player.len();
            let poster = player.picture(0)?;
            assets.push(figcraft_format::image_hash(&poster));
            inputs.push(json!({"data":STANDARD.encode(poster)}));
        }
        assets.push(hash);
        inputs.push(json!({"path":path}));
    }
    m.link = Some(Link { id, revision, fps, frames, assets, overlay });
    let target = if updating {
        // Keep the user's layer ID, keys, crop, transforms and position in the stack.
        commands.push(json!({"command":"node.set","params":{"ids":[node],"props":{"pluginData":{(KEY):json!(m).to_string()}}}}));
        json!(node)
    } else {
        let target = json!({"$step":commands.len()});
        commands.push(json!({"command":"node.create","params":{"type":"rectangle","parent":node,"x":0,"y":0,
            "name":p["name"].as_str().unwrap_or("Animation"),"width":n.width,"height":n.height,
            "props":{"fills":[],"pluginData":{(KEY):json!(m).to_string()}}}}));
        target
    };
    let mut end = if updating { n.fills.len() } else { 0 };
    for (i, mut input) in inputs.into_iter().enumerate() {
        if let Some(index) = old.get(i).copied().flatten() {
            input["ids"] = json!([target]);
            input["index"] = json!(index);
            commands.push(json!({"command":"image.replace","params":input}));
        } else {
            input["target"] = target.clone();
            input["mode"] = json!("fit");
            commands.push(json!({"command":"image.place","params":input}));
            if i != 0 {
                commands.push(json!({"command":"fill.set","params":{"ids":[target],"index":end,"visible":false}}));
            }
            end += 1;
        }
    }
    let mut obsolete = old.into_iter().skip(m.link.as_ref().unwrap().assets.len()).flatten().collect::<Vec<_>>();
    obsolete.sort_unstable();
    for index in obsolete.into_iter().rev() {
        commands.push(json!({"command":"fill.remove","params":{"ids":[target],"index":index}}));
    }
    commands.push(json!({"command":"select.set","params":{"ids":[target]}}));
    Ok(())
}

#[test]
fn transparent_sequence_round_trips_and_updates_in_place() {
    use figcraft_engine::Session;
    let mut s = Session::new();
    let frame = NodeId(s.execute("node.create", &json!({"type":"frame","width":80,"height":80})).unwrap()["id"].as_u64().unwrap());
    let folder = tempfile::tempdir().unwrap();
    let mut paths = vec![];
    for color in ["#e82010", "#10e020"] {
        let mut picture = Session::new();
        let id = NodeId(
            picture.execute("node.create", &json!({"type":"ellipse","x":0,"y":0,"width":80,"height":80,"props":{"fill":color}})).unwrap()["id"]
                .as_u64()
                .unwrap(),
        );
        let path = folder.path().join(format!("{}.png", paths.len()));
        std::fs::write(&path, crate::video::still(picture.doc().unwrap(), id, 0.).unwrap()).unwrap();
        paths.push(path);
    }
    let mut op = json!({"op":"link","node":frame,"pictures":paths,"animation":"drawing","fps":2,"revision":3});
    commands::apply(&mut s, &[op.clone()], "Insert").unwrap();
    let layer = s.ds().unwrap().selection[0];
    assert_ne!(layer, frame);
    let doc = s.doc().unwrap();
    assert_eq!(doc.get(layer).unwrap().fills.len(), 2);
    let path = folder.path().join("linked.figcraft");
    figcraft_format::save_file(doc, &path, None).unwrap();
    let reopened = figcraft_engine::cmd::file::load(path.to_str().unwrap()).unwrap().0;
    let first = crate::video::still(&reopened, frame, 0.).unwrap();
    let next = crate::video::still(&reopened, frame, 0.6).unwrap();
    assert_ne!(first, next);
    let crop = [0.5, 0., 0., 0.5, 0.2, 0.3];
    let n = s.doc_mut().unwrap().get_mut(layer).unwrap();
    let PaintKind::Image(image) = &mut n.fills[0].kind else { panic!() };
    image.crop = Some(crop);
    image.scale_mode = figcraft_doc::color::ImageScaleMode::Crop;
    image.filters.contrast = 0.35;
    let old = image.image.clone();
    n.fills[0].opacity = 0.7;
    let extra = figcraft_doc::color::Paint::solid(figcraft_doc::color::Color::BLACK);
    n.fills.insert(0, extra.clone());
    op["pictures"] = json!([paths[1]]);
    op["node"] = json!(layer);
    op["revision"] = json!(4);
    commands::apply(&mut s, &[op], "Refresh").unwrap();
    let n = s.doc().unwrap().get(layer).unwrap();
    assert_eq!(n.fills.len(), 2);
    assert_eq!(n.fills[0], extra);
    assert_eq!(n.fills[1].opacity, 0.7);
    let PaintKind::Image(image) = &n.fills[1].kind else { panic!() };
    assert_ne!(image.image, old);
    assert_eq!(image.filters.contrast, 0.35);
    assert_eq!(image.crop, Some(crop));
    assert_eq!(Motion::read(n).unwrap().link.unwrap().revision, 4);
}
