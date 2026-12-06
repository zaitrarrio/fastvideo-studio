//! Picture-continuous segments for the H3 clip models, built on the Studio's own h3 engine.
//!
//! fv-serve's H3 segment build does not reproduce its anchor frame (the first frame differs from the
//! anchor by 40 – 76 of 255, `docs/runs/2026-12-05-runpod-6000s-every-model`), so a chain of its H3
//! segments is a chain of related clips. The h3 engine does honour a first frame (4.2 of 255): segment
//! `i + 1` is an `fl2v` job whose first image is the last frame of segment `i`.
//!
//! This module holds the pure parts (the canvas and frame count of a segment, the job input, the
//! segment object a job becomes, the last-frame extraction); `serve.rs` keeps the routes and the
//! bookkeeping.

use crate::catalog::{FrameGrid, Model};
use serde_json::{json, Map, Value};
use std::path::Path;
use std::process::Command;

/// Does this catalog model chain segments on a last frame: an h3-engine model that does text to
/// video and first-frame to video.
pub fn chains(model: &Model) -> bool {
    model.engine == "h3"
        && !model.hidden
        && !model.cli_only
        && model.tasks.iter().any(|t| t == "t2v")
        && model.tasks.iter().any(|t| t == "fl2v")
}

/// The canvas of a segment: the request's `resolution` (`480p`, `768p`, …: the short edge) and
/// `aspect_ratio` (`16:9`), snapped down to the 32-pixel grid; the model's default size when neither
/// is given.
pub fn canvas(model: &Model, resolution: Option<&str>, aspect: Option<&str>) -> (i64, i64) {
    let short = resolution
        .map(|r| r.trim().trim_end_matches(['p', 'P']))
        .and_then(|r| r.parse::<i64>().ok())
        .filter(|s| (64..=4320).contains(s));
    let ratio = aspect.and_then(|a| {
        let (w, h) = a.split_once(':')?;
        let (w, h) = (w.trim().parse::<f64>().ok()?, h.trim().parse::<f64>().ok()?);
        (w > 0.0 && h > 0.0).then_some((w, h))
    });
    if short.is_none() && ratio.is_none() {
        return model.default_size;
    }
    let short = short.unwrap_or_else(|| model.default_size.0.min(model.default_size.1));
    let (rw, rh) = ratio.unwrap_or((model.default_size.0 as f64, model.default_size.1 as f64));
    let snap = |v: f64| (((v / 32.0).floor() as i64).max(1)) * 32;
    if rw >= rh {
        (snap(short as f64 * rw / rh), snap(short as f64))
    } else {
        (snap(short as f64), snap(short as f64 * rh / rw))
    }
}

/// The frame count nearest `want` among the model's choices, else on its grid (`step·n + offset`)
/// inside its limits.
pub fn frames_for(grid: &FrameGrid, want: i64) -> i64 {
    if let Some(c) = grid.choices.iter().min_by_key(|c| (**c - want).abs()) {
        return *c;
    }
    let step = grid.step.max(1);
    let n = ((want - grid.offset) as f64 / step as f64).round() as i64;
    (n * step + grid.offset).clamp(grid.min, grid.max)
}

/// The `generate` job of segment `index`: text to video for the first (or after a `reset`),
/// first-frame to video on `anchor_png` for the others.
#[allow(clippy::too_many_arguments)]
pub fn job_input(
    model: &Model,
    prompt: &str,
    size: (i64, i64),
    frames: i64,
    seed: u64,
    anchor_png: Option<&[u8]>,
    client: Option<&Value>,
) -> Value {
    let mut o = Map::new();
    o.insert("op".into(), json!("generate"));
    o.insert("engine".into(), json!("h3"));
    o.insert("model".into(), json!(model.id));
    o.insert("prompt".into(), json!(prompt));
    o.insert("width".into(), json!(size.0));
    o.insert("height".into(), json!(size.1));
    o.insert("frames".into(), json!(frames));
    o.insert("seed".into(), json!(seed));
    match anchor_png {
        Some(png) => {
            o.insert("task".into(), json!("fl2v"));
            o.insert(
                "inputs".into(),
                json!({"first_image": {
                    "b64": crate::catalog::b64_encode(png),
                    "mime": "image/png",
                }}),
            );
        }
        None => {
            o.insert("task".into(), json!("t2v"));
        }
    }
    if let Some(c) = client {
        o.insert("client".into(), c.clone());
    }
    Value::Object(o)
}

/// The segment object (fv-serve's shape, which the page reads) of a job's RunPod-style status.
#[allow(clippy::too_many_arguments)]
pub fn segment_json(
    id: &str,
    stream_id: &str,
    index: u64,
    model: &str,
    planned_s: f64,
    chained: bool,
    job: &Value,
) -> Value {
    let status = match job["status"].as_str().unwrap_or("") {
        "COMPLETED" => "succeeded",
        "FAILED" => "failed",
        "CANCELLED" => "canceled",
        "IN_PROGRESS" => "running",
        _ => "queued",
    };
    let mut o = Map::new();
    o.insert("id".into(), json!(id));
    o.insert("object".into(), json!("segment"));
    o.insert("status".into(), json!(status));
    o.insert("stream_id".into(), json!(stream_id));
    o.insert("segment_index".into(), json!(index));
    o.insert("studio_model".into(), json!(model));
    o.insert("engine".into(), json!("h3"));
    o.insert("planned_duration_sec".into(), json!(planned_s));
    o.insert(
        "continuity".into(),
        json!(if chained { "last-frame" } else { "none" }),
    );
    let out = &job["output"];
    if status == "succeeded" {
        for k in ["video_url", "fps", "frames", "width", "height", "seed"] {
            if let Some(v) = out.get(k) {
                o.insert(k.into(), v.clone());
            }
        }
        if let (Some(f), Some(fps)) = (out["frames"].as_f64(), out["fps"].as_f64()) {
            if fps > 0.0 {
                o.insert("duration_sec".into(), json!(f / fps));
            }
        }
    } else if status == "running" {
        if let Some(p) = out.as_object().filter(|p| !p.is_empty()) {
            o.insert("progress".into(), Value::Object(p.clone()));
        }
    }
    if status == "failed" || status == "canceled" {
        let e = job
            .get("error")
            .or_else(|| out.get("error"))
            .cloned()
            .unwrap_or(json!("the job failed"));
        o.insert("error".into(), e);
    }
    Value::Object(o)
}

/// The last decodable frame of a clip, as PNG bytes (`ffmpeg -sseof`, the last of the frames in the
/// final 0.25 s).
pub fn last_frame_png(mp4: &Path, ffmpeg: Option<&str>) -> Result<Vec<u8>, String> {
    let bin = crate::mux::ffmpeg_path()
        .map(|p| p.to_string_lossy().into_owned())
        .or_else(|| ffmpeg.map(str::to_string))
        .ok_or("no ffmpeg on this pod")?;
    let out = mp4.with_extension("last.png");
    let r = Command::new(bin)
        .args(["-y", "-v", "error", "-sseof", "-0.25", "-i"])
        .arg(mp4)
        .args(["-an", "-update", "1", "-frames:v", "1"])
        .arg(&out)
        .output()
        .map_err(|e| format!("ffmpeg: {e}"))?;
    if !r.status.success() {
        return Err(format!(
            "ffmpeg last frame failed: {}",
            String::from_utf8_lossy(&r.stderr)
                .chars()
                .take(300)
                .collect::<String>()
        ));
    }
    let bytes = std::fs::read(&out).map_err(|e| format!("last frame: {e}"))?;
    let _ = std::fs::remove_file(&out);
    if bytes.is_empty() {
        return Err("ffmpeg wrote an empty last frame".into());
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn grid() -> FrameGrid {
        FrameGrid {
            step: 17,
            offset: 5,
            min: 124,
            max: 362,
            default: 124,
            choices: vec![],
        }
    }

    #[test]
    fn frames_prefer_the_models_choices() {
        let mut g = grid();
        g.choices = vec![124, 158, 192];
        assert_eq!(frames_for(&g, 24), 124);
        assert_eq!(frames_for(&g, 24 * 7), 158, "7 s = 168 frames");
        assert_eq!(frames_for(&g, 1000), 192);
    }

    #[test]
    fn frames_snap_to_the_grid_inside_the_limits() {
        assert_eq!(frames_for(&grid(), 24), 124, "the floor");
        assert_eq!(frames_for(&grid(), 24 * 6), 141, "6 s = 144 frames");
        assert_eq!(frames_for(&grid(), 100_000), 362, "the ceiling");
        assert_eq!((frames_for(&grid(), 200) - 5) % 17, 0);
    }
}
