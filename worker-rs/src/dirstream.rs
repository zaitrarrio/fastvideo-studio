//! The pod's live streams as fv-serve director sessions without a WebRTC peer
//! (fastvideo-rs `docs/serve/director-sessions.md`, ADR-0026; docs/pod-mode.md "Live is a
//! director session"): the request, the messages, and the session in the shape of a stream, which
//! the page reads.

use serde_json::{json, Map, Value};

type Call<'a> = &'a dyn Fn(&str, &str) -> (u16, Value);

/// The director's canvas tiers by their short side.
const TIERS: [(u64, &str); 4] = [(480, "480p"), (720, "720p"), (768, "768p"), (1080, "1080p")];

pub fn root(base: &str) -> String {
    format!("{base}/fv/v1/director/sessions")
}

/// Whether a live id is a director session's.
pub fn is(id: &str) -> bool {
    id.starts_with("fvdirector_")
}

/// Where fv-serve answers for a live id, of either kind.
pub fn url(base: &str, id: &str) -> String {
    if is(id) {
        format!("{}/{id}", root(base))
    } else {
        format!("{base}/fv/v1/streams/{id}")
    }
}

/// Whether this fv-serve has director sessions (images before 2026-12-31 do not).
pub fn served(base: &str, call: impl Fn(&str, &str) -> (u16, Value)) -> bool {
    // Only "no such route" is a no: another failure is the open's to report.
    !matches!(call("GET", &root(base)).0, 404 | 405)
}

fn sessions(base: &str, call: Call) -> Option<Vec<Value>> {
    let (code, v) = call("GET", &root(base));
    (code == 200).then(|| v["data"].as_array().cloned().unwrap_or_default())
}

/// The director sessions of an fv-serve, as streams.
pub fn list(base: &str, call: impl Fn(&str, &str) -> (u16, Value)) -> Vec<Value> {
    sessions(base, &call)
        .unwrap_or_default()
        .iter()
        .map(view)
        .collect()
}

/// Whether fv-serve is done with a live id. A director session is looked up in the list: asking
/// for the session itself counts as somebody watching and would keep it alive.
pub fn gone(base: &str, id: &str, call: impl Fn(&str, &str) -> (u16, Value)) -> bool {
    if !is(id) {
        return call("GET", &url(base, id)).0 == 404;
    }
    sessions(base, &call).is_some_and(|all| {
        !all.iter()
            .any(|s| s["id"] == id && s["status"]["state"] != "closed")
    })
}

/// The tier and shape for a canvas; a note when the canvas is not one of the director's.
fn canvas(w: u64, h: u64) -> (&'static str, &'static str, Option<String>) {
    let short = w.min(h);
    // Within a side multiple: 704 is 720p, 1088 is 1080p.
    let exact = TIERS.iter().find(|(s, _)| *s == short).or_else(|| {
        TIERS
            .iter()
            .filter(|(s, _)| s.abs_diff(short) <= 32)
            .min_by_key(|(s, _)| s.abs_diff(short))
    });
    let tier = exact
        .or_else(|| TIERS.iter().rev().find(|(s, _)| *s < short))
        .unwrap_or(&TIERS[0])
        .1;
    let r = w as f64 / h.max(1) as f64;
    let aspect = if r > 1.2 {
        "16:9"
    } else if r < 1.0 / 1.2 {
        "9:16"
    } else {
        "1:1"
    };
    let note = exact
        .is_none()
        .then(|| format!("{w}x{h} is not a live size: streaming {tier} {aspect}"));
    (tier, aspect, note)
}

/// The session request for the pod's `POST /streams` body, and a note for the page.
pub fn open_body(variant: &str, body: &Value, upsample: bool) -> (Value, Option<String>) {
    let mut c = Map::new();
    c.insert("prompt".into(), body["prompt"].clone());
    c.insert("upsample".into(), json!(upsample));
    let mut note = None;
    if let (Some(w), Some(h)) = (body["width"].as_u64(), body["height"].as_u64()) {
        let (tier, aspect, n) = canvas(w, h);
        c.insert("resolution".into(), json!(tier));
        c.insert("aspect_ratio".into(), json!(aspect));
        note = n;
    }
    for k in ["seed", "chunk_duration"] {
        if let Some(v) = body.get(k).filter(|v| !v.is_null()) {
            c.insert(k.into(), v.clone());
        }
    }
    // The writer's world: nothing reads it without the writer.
    if upsample {
        if let Some(s) = body["style"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            c.insert("style".into(), json!(s));
        }
        // fv-serve denies unknown fields: the page's cards carry notes.
        let cast: Vec<Value> = body["entities"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|e| json!({"id": e["id"], "kind": e["kind"], "name": e["name"], "descriptor": e["descriptor"]}))
            .collect();
        if !cast.is_empty() {
            c.insert("entities".into(), json!(cast));
        }
    }
    let mut out = json!({
        "model": variant,
        "output": body.get("output").filter(|o| !o.is_null()).cloned().unwrap_or_else(|| json!({"kind": "cloudflare"})),
        "configure": c,
    });
    if let Some(s) = body.get("max_seconds").filter(|s| !s.is_null()) {
        out["max_seconds"] = s.clone();
    }
    (out, note)
}

/// The director message for a stream command: `set_prompt` takes the film there with the next
/// chunk (what is planned is thrown away), `append` once the planned segments have played.
pub fn message(cmd: &Value) -> Result<Value, String> {
    let ty = cmd["type"].as_str().unwrap_or_default();
    let replan = match ty {
        "set_prompt" => true,
        "append" | "enqueue" => false,
        _ => {
            return Err(format!(
                "a live stream takes set_prompt and append, not `{ty}`"
            ))
        }
    };
    let prompt = cmd["data"]["prompt"].as_str().unwrap_or_default().trim();
    if prompt.is_empty() {
        return Err("data.prompt is required".into());
    }
    Ok(json!({"type": "prompt", "prompt": prompt, "replan": replan}))
}

/// A director session as a stream object: `status.output_state` beside what it says itself.
pub fn view(s: &Value) -> Value {
    let mut v = s.clone();
    let st = &s["status"];
    let error = [&st["error"], &st["output_error"]]
        .into_iter()
        .find(|e| !e.is_null())
        .cloned()
        .unwrap_or(Value::Null);
    let failed = st["end_reason"] == "error";
    v["status"]["output_state"] = json!(match st["state"].as_str().unwrap_or_default() {
        "streaming" => "publishing",
        "closed" if failed => "failed",
        "closed" => "ended",
        _ => "idle",
    });
    v["status"]["output_error"] = error;
    v["mode"] = json!("director");
    v
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_canvas_is_the_nearest_tier_and_says_so_when_it_is_another() {
        for (w, h, tier, aspect, noted) in [
            (832, 480, "480p", "16:9", false),
            (480, 832, "480p", "9:16", false),
            (1344, 768, "768p", "16:9", false),
            (768, 768, "768p", "1:1", false),
            (1280, 704, "720p", "16:9", false),
            (1280, 720, "720p", "16:9", false),
            (1920, 1088, "1080p", "16:9", false),
            (480, 288, "480p", "16:9", true),
            (1024, 576, "480p", "16:9", true),
            (1600, 896, "768p", "16:9", true),
        ] {
            let (t, a, n) = canvas(w, h);
            assert_eq!((t, a, n.is_some()), (tier, aspect, noted), "{w}x{h}: {n:?}");
        }
    }

    #[test]
    fn the_request_carries_the_world_only_for_the_writer() {
        let body = json!({"model": "studio-id", "prompt": "a harbour", "width": 832, "height": 480, "seed": 7,
            "max_seconds": 60, "style": " 35mm ", "audio": true, "autoplay": true,
            "entities": [{"id": "mara", "kind": "character", "name": "Mara", "descriptor": "a wiry woman", "notes": "mine"}]});
        let (o, note) = open_body("variant", &body, true);
        assert_eq!(
            o,
            json!({"model": "variant", "max_seconds": 60, "output": {"kind": "cloudflare"}, "configure": {
                "prompt": "a harbour", "upsample": true, "resolution": "480p", "aspect_ratio": "16:9", "seed": 7, "style": "35mm",
                "entities": [{"id": "mara", "kind": "character", "name": "Mara", "descriptor": "a wiry woman"}]}})
        );
        assert_eq!(note, None);
        let (o, _) = open_body("variant", &body, false);
        assert_eq!(o["configure"]["upsample"], false);
        assert!(o["configure"].get("style").is_none() && o["configure"].get("entities").is_none());
    }

    #[test]
    fn commands_become_directions() {
        let m = |t: &str, p: &str| message(&json!({"type": t, "data": {"prompt": p}}));
        assert_eq!(
            m("set_prompt", " a storm ").unwrap(),
            json!({"type": "prompt", "prompt": "a storm", "replan": true})
        );
        assert_eq!(m("append", "dawn").unwrap()["replan"], false);
        assert!(m("set_prompt", " ").is_err());
        assert!(message(&json!({"type": "set_paused"}))
            .unwrap_err()
            .contains("set_paused"));
    }

    #[test]
    fn a_session_reads_as_a_stream() {
        let s = |state: &str, end: Value, err: Value| {
            view(
                &json!({"id": "fvdirector_1", "status": {"state": state, "end_reason": end, "error": err, "output_error": null}}),
            )
        };
        let v = s("streaming", Value::Null, Value::Null);
        assert_eq!(
            (&v["mode"], &v["status"]["output_state"]),
            (&json!("director"), &json!("publishing"))
        );
        assert_eq!(
            s("starting", Value::Null, Value::Null)["status"]["output_state"],
            "idle"
        );
        assert_eq!(
            s("closed", json!("stopped"), Value::Null)["status"]["output_state"],
            "ended"
        );
        let v = s("closed", json!("error"), json!("the ingest refused us"));
        assert_eq!(
            (&v["status"]["output_state"], &v["status"]["output_error"]),
            (&json!("failed"), &json!("the ingest refused us"))
        );
    }

    #[test]
    fn a_session_is_gone_once_closed_and_is_never_kept_alive_by_asking() {
        let data = json!({"data": [{"id": "fvdirector_1", "status": {"state": "streaming"}}, {"id": "fvdirector_2", "status": {"state": "closed"}}]});
        let call = |_: &str, u: &str| {
            assert_eq!(u, "b/fv/v1/director/sessions", "the list only");
            (200, data.clone())
        };
        assert!(!gone("b", "fvdirector_1", call));
        assert!(gone("b", "fvdirector_2", call) && gone("b", "fvdirector_3", call));
        assert!(
            !gone("b", "fvdirector_1", |_, _| (502, json!({}))),
            "an fv-serve that does not answer says nothing"
        );
        assert!(gone("b", "fvstream_1", |_, u| (
            if u == "b/fv/v1/streams/fvstream_1" {
                404
            } else {
                200
            },
            json!({})
        )));
    }
}
