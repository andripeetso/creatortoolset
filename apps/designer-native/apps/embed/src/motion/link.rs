//! Link an Animator source. Transparent frames use the normal image store and
//! survive a save, a server handoff and a disconnected source computer.
use super::*;
use std::path::Path;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(super) struct Link {
    pub id: String,
    pub revision: u64,
    pub fps: u32,
    pub frames: usize,
}

pub(super) fn attach(doc: &Document, node: NodeId, p: &Value, commands: &mut Vec<Value>) -> Result<(), String> {
    let n = doc.node(node).ok_or("Missing layer")?;
    let paths = p["pictures"].as_array().filter(|v| !v.is_empty()).ok_or("Missing animation pictures")?;
    let fps = p["fps"].as_u64().filter(|&v| v > 0).ok_or("Missing frame rate")?;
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
    m.link = Some(Link { id, revision, fps: fps as u32, frames: paths.len() });
    let target = if updating {
        // Keep the user's layer ID, keys, crop, transforms and position in the stack.
        commands.push(json!({"command":"node.set","params":{"ids":[node],"props":{"fills":[],"pluginData":{(KEY):json!(m).to_string()}}}}));
        json!(node)
    } else {
        let target = json!({"$step":commands.len()});
        commands.push(json!({"command":"node.create","params":{"type":"rectangle","parent":node,"x":0,"y":0,
            "name":p["name"].as_str().unwrap_or("Animation"),"width":n.width,"height":n.height,
            "props":{"fills":[],"pluginData":{(KEY):json!(m).to_string()}}}}));
        target
    };
    for (i, path) in paths.iter().enumerate() {
        let path = Path::new(path.as_str().ok_or("Missing animation file")?);
        commands.push(json!({"command":"image.place","params":{"path":path,"target":target,"mode":"fit"}}));
        if i != 0 {
            commands.push(json!({"command":"fill.set","params":{"ids":[target],"index":i,"visible":false}}))
        }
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
    op["node"] = json!(layer);
    op["revision"] = json!(4);
    commands::apply(&mut s, &[op], "Refresh").unwrap();
    let n = s.doc().unwrap().get(layer).unwrap();
    assert_eq!(n.fills.len(), 2);
    assert_eq!(Motion::read(n).unwrap().link.unwrap().revision, 4);
}
