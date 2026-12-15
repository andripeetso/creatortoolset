//! Match a small patch between successive slide samples. Return editable offset keys.
use super::*;
use crate::video;
fn match_patch(a: &[u8], b: &[u8], size: (i32, i32), at: (i32, i32), search: i32) -> (i32, i32, f64) {
    let (w, h) = size;
    let (x, y) = at;
    let mut best = (x, y, f64::INFINITY);
    for dy in -search..=search {
        for dx in -search..=search {
            if x + dx < 4 || y + dy < 4 || x + dx >= w - 4 || y + dy >= h - 4 {
                continue;
            }
            let mut score = 0.;
            for j in -4..=4 {
                for i in -4..=4 {
                    let k = (((y + j) * w + x + i) * 4) as usize;
                    let l = (((y + j + dy) * w + x + i + dx) * 4) as usize;
                    for c in 0..3 {
                        score += f64::from(a[k + c].abs_diff(b[l + c]))
                    }
                }
            }
            score += f64::from(dx * dx + dy * dy) * 0.01;
            if score < best.2 {
                best = (x + dx, y + dy, score)
            }
        }
    }
    best
}
pub(super) fn track(doc: &Document, frame: NodeId, p: &Value) -> Result<(Curve, Curve), String> {
    let n = doc.get(frame).map_err(|e| e.to_string())?;
    let scale = (480. / n.width.max(n.height)).min(1.);
    let mut x = (p["point"][0].as_f64().ok_or("Select a tracking point")? * scale) as i32;
    let mut y = (p["point"][1].as_f64().ok_or("Select a tracking point")? * scale) as i32;
    let origin = (x, y);
    let mut prev = None::<Vec<u8>>;
    let mut keys = (vec![], vec![]);
    let start = p["start"].as_u64().unwrap_or(0);
    let end = start.saturating_add(p["duration"].as_u64().unwrap_or(1000));
    let step = p["step"].as_u64().unwrap_or(100).max(1);
    let mut time = start;
    let mut source = doc.clone();
    if let Some(id) = p["node"].as_u64().map(NodeId).filter(|id| *id != frame)
        && let Some(mark) = source.node_mut(id)
    {
        mark.visible = false
    }
    loop {
        let pic = video::preview(&source, frame, true, time as f64 / 1000., scale)?;
        let size = (pic.width() as i32, pic.height() as i32);
        if x < 4 || y < 4 || x >= size.0 - 4 || y >= size.1 - 4 {
            return Err("Choose a point inside the picture".into());
        }
        let pixels = figcraft_render::to_rgba8(&pic);
        if let Some(last) = prev {
            let (nx, ny, error) = match_patch(&last, &pixels, size, (x, y), 16);
            if error > 243. * p["error"].as_f64().unwrap_or(48.) {
                return Err(format!("Lost the tracking point at {time} ms"));
            }
            x = nx;
            y = ny;
        }
        let key = |v: i32| Key { ms: time as f64, value: f64::from(v) / scale, ease: Ease::Linear };
        keys.0.push(key(x - origin.0));
        keys.1.push(key(y - origin.1));
        prev = Some(pixels);
        if time == end {
            break;
        }
        time = time.saturating_add(step).min(end);
    }
    Ok(keys)
}
#[test]
fn track_moves_with_the_feature() {
    let mut a = vec![0; 40 * 40 * 4];
    let mut b = a.clone();
    for j in 14..21 {
        for i in 13..20 {
            a[(j * 40 + i) * 4] = 241;
            b[((j + 3) * 40 + i + 7) * 4] = 241
        }
    }
    assert_eq!(match_patch(&a, &b, (40, 40), (16, 17), 12).0, 23)
}
