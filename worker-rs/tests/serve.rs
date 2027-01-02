//! `studio-worker serve` (docs/pod-mode.md §2): the job pipeline over HTTP
//! on a port, driven with ureq. No engines: `op: info` / `op: r2` jobs and a
//! job that fails validation exercise the queue, the status shapes, auth
//! and cancel.

mod common;

use common::FakeFvServe;
use fvstudio::serve::{serve, ServeConfig};
use fvstudio::worker::Worker;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

fn env_map(dir: &std::path::Path) -> HashMap<String, String> {
    let mut e = HashMap::new();
    e.insert(
        "STUDIO_CATALOG".into(),
        std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../catalog/catalog.json")
            .to_string_lossy()
            .into_owned(),
    );
    // A warm-up's throwaway clip has its own test; the stand-in engines of the others make none.
    e.insert("STUDIO_WARM_CLIP".into(), "0".into());
    e.insert(
        "STUDIO_R2_LOCAL_DIR".into(),
        dir.join("r2").to_string_lossy().into_owned(),
    );
    e.insert("STUDIO_R2_BUCKET".into(), "studio-test".into());
    e.insert(
        "STUDIO_VOLUME".into(),
        dir.join("vol").to_string_lossy().into_owned(),
    );
    e.insert(
        "STUDIO_JOBS_DIR".into(),
        dir.join("jobs").to_string_lossy().into_owned(),
    );
    e.insert("STUDIO_SERVE_BIND".into(), "127.0.0.1:0".into());
    e.insert("STUDIO_SERVE_TOKEN".into(), "pod-token".into());
    e.insert("STUDIO_POD_HOURS".into(), "1".into());
    e
}

struct Pod {
    base: String,
    stop: Arc<AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl Pod {
    fn start(env: HashMap<String, String>) -> Pod {
        let worker = Arc::new(Worker::from_env_map(&env, fvstudio::stderr_log()).unwrap());
        let cfg = ServeConfig::from_env(&env).unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let addr: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
        let (a, s) = (addr.clone(), stop.clone());
        let thread = std::thread::spawn(move || {
            let ready = |bound: String| *a.lock().unwrap() = Some(bound);
            serve(worker, cfg, fvstudio::stderr_log(), s, Some(&ready)).unwrap();
        });
        let t0 = Instant::now();
        let base = loop {
            if let Some(b) = addr.lock().unwrap().clone() {
                break format!("http://{b}");
            }
            assert!(t0.elapsed() < Duration::from_secs(10), "serve did not bind");
            std::thread::sleep(Duration::from_millis(20));
        };
        Pod {
            base,
            stop,
            thread: Some(thread),
        }
    }

    fn call(&self, method: &str, path: &str, body: Option<Value>, auth: bool) -> (u16, Value) {
        let url = format!("{}{}", self.base, path);
        let mut r = ureq::request(method, &url).timeout(Duration::from_secs(30));
        if auth {
            r = r.set("Authorization", "Bearer pod-token");
        }
        let resp = match body {
            Some(b) => r
                .set("Content-Type", "application/json")
                .send_string(&b.to_string()),
            None => r.call(),
        };
        let parse = |resp: ureq::Response| -> (u16, Value) {
            let code = resp.status();
            let text = resp.into_string().unwrap_or_default();
            (code, serde_json::from_str(&text).unwrap_or(Value::Null))
        };
        match resp {
            Ok(ok) => parse(ok),
            Err(ureq::Error::Status(_, resp)) => parse(resp),
            Err(e) => panic!("{method} {path}: {e}"),
        }
    }

    fn wait(&self, id: &str) -> Value {
        let t0 = Instant::now();
        loop {
            let (code, s) = self.call("GET", &format!("/jobs/{id}"), None, true);
            assert_eq!(code, 200, "{s}");
            if matches!(
                s["status"].as_str(),
                Some("COMPLETED" | "FAILED" | "CANCELLED")
            ) {
                return s;
            }
            assert!(
                t0.elapsed() < Duration::from_secs(120),
                "job {id} did not finish: {s}"
            );
            std::thread::sleep(Duration::from_millis(50));
        }
    }
}

impl Drop for Pod {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

#[test]
fn serve_runs_jobs_over_http_with_runpod_status_shapes() {
    let dir = fvstudio::tempdir("serve");
    let pod = Pod::start(env_map(&dir));

    // Auth on every route; health and info without a job.
    assert_eq!(pod.call("GET", "/health", None, false).0, 401);
    let (code, h) = pod.call("GET", "/health", None, true);
    assert_eq!(code, 200);
    assert_eq!(h["ok"], true);
    assert_eq!(h["mode"], "pod");
    assert_eq!(h["busy"], false);
    assert_eq!(h["pod_hours"], 1.0);
    let (code, info) = pod.call("GET", "/info", None, true);
    assert_eq!(code, 200, "{info}");
    assert_eq!(info["op"], "info");
    assert_eq!(info["serve"]["mode"], "pod");

    // A job through the queue: RunPod's envelope or the bare input.
    let (code, sub) = pod.call(
        "POST",
        "/jobs",
        Some(json!({"input": {"op": "info"}})),
        true,
    );
    assert_eq!(code, 202, "{sub}");
    assert_eq!(sub["status"], "IN_QUEUE");
    let id = sub["id"].as_str().unwrap().to_string();
    let done = pod.wait(&id);
    assert_eq!(done["status"], "COMPLETED", "{done}");
    assert_eq!(done["output"]["op"], "info");
    assert!(
        done["delayTime"].is_i64() && done["executionTime"].is_i64(),
        "{done}"
    );

    let (code, sub) = pod.call("POST", "/jobs", Some(json!({"op": "r2"})), true);
    assert_eq!(code, 202);
    let done = pod.wait(sub["id"].as_str().unwrap());
    assert_eq!(done["status"], "COMPLETED", "{done}");
    assert_eq!(done["output"]["op"], "r2");

    // A refused job is COMPLETED with an error output on RunPod; here it is FAILED with the error.
    let (code, sub) = pod.call(
        "POST",
        "/jobs",
        Some(json!({"input": {"op": "nope"}})),
        true,
    );
    assert_eq!(code, 202);
    let done = pod.wait(sub["id"].as_str().unwrap());
    assert_eq!(done["status"], "FAILED", "{done}");
    assert!(done["error"].as_str().unwrap().contains("nope"), "{done}");
    assert_eq!(done["output"]["where"], "validate");

    // Bad bodies, unknown jobs, the serve / worker ops.
    assert_eq!(pod.call("POST", "/jobs", Some(json!([1, 2])), true).0, 400);
    assert_eq!(
        pod.call("POST", "/jobs", Some(json!({"op": "serve"})), true)
            .0,
        400
    );
    assert_eq!(pod.call("GET", "/jobs/nope", None, true).0, 404);
    assert_eq!(pod.call("POST", "/jobs/nope/cancel", None, true).0, 404);
    assert_eq!(pod.call("GET", "/nothing", None, true).0, 404);
    assert_eq!(pod.call("GET", "/jobs/../x", None, true).0, 404);

    // The recent list holds every job, newest first; jobs_done counts them.
    let (code, list) = pod.call("GET", "/jobs", None, true);
    assert_eq!(code, 200);
    let jobs = list["jobs"].as_array().unwrap();
    assert_eq!(jobs.len(), 3);
    assert_eq!(jobs[2]["id"], id);
    let (_, h) = pod.call("GET", "/health", None, true);
    assert_eq!(h["jobs_done"], 3);

    // Cancel of a finished job answers its status; of a queued one, CANCELLED.
    let (code, c) = pod.call("POST", &format!("/jobs/{id}/cancel"), None, true);
    assert_eq!(code, 200);
    assert_eq!(c["status"], "COMPLETED");
    let mut queued = Vec::new();
    for _ in 0..6 {
        let (_, s) = pod.call("POST", "/jobs", Some(json!({"op": "r2"})), true);
        queued.push(s["id"].as_str().unwrap().to_string());
    }
    let last = queued.last().unwrap().clone();
    let (code, c) = pod.call("POST", &format!("/jobs/{last}/cancel"), None, true);
    assert_eq!(code, 200);
    let final_ = pod.wait(&last);
    assert!(
        matches!(final_["status"].as_str(), Some("CANCELLED" | "COMPLETED")),
        "{final_} after {c}"
    );
    for q in &queued[..queued.len() - 1] {
        assert_eq!(pod.wait(q)["status"], "COMPLETED");
    }
}

#[test]
fn serve_config_needs_a_token_unless_told_not_to() {
    let mut e = HashMap::new();
    assert!(ServeConfig::from_env(&e)
        .unwrap_err()
        .contains("STUDIO_SERVE_TOKEN"));
    e.insert("STUDIO_SERVE_NO_AUTH".into(), "1".into());
    let c = ServeConfig::from_env(&e).unwrap();
    assert!(c.token.is_none());
    assert_eq!(c.bind, fvstudio::serve::DEFAULT_BIND);
    // The serve must never take fv-serve's port (the sidecar would die at
    // start with "Address already in use", as it did on the first pod).
    assert_ne!(
        fvstudio::worker::Config::from_env(&HashMap::new()).ports["fastvideo"],
        c.bind.rsplit(':').next().unwrap().parse::<u16>().unwrap()
    );
    assert_eq!(c.pod_hours, 4.0);
    e.insert("STUDIO_POD_HOURS".into(), "x".into());
    assert!(ServeConfig::from_env(&e)
        .unwrap_err()
        .contains("STUDIO_POD_HOURS"));
}

#[test]
fn serve_config_names_the_provider_and_the_tunnel() {
    use fvstudio::serve::Provider;
    let mut e: HashMap<String, String> = HashMap::new();
    e.insert("STUDIO_SERVE_TOKEN".into(), "t".into());
    // No provider variables: nothing to terminate, no tunnel.
    let c = ServeConfig::from_env(&e).unwrap();
    assert_eq!(c.provider, Provider::None);
    assert!(!c.tunnel && c.api.is_none() && c.box_id().is_none());
    // RunPod's injected variables pick RunPod.
    e.insert("RUNPOD_POD_ID".into(), "p1".into());
    e.insert("RUNPOD_API_KEY".into(), "k".into());
    let c = ServeConfig::from_env(&e).unwrap();
    assert_eq!(c.provider, Provider::Runpod);
    assert_eq!(c.box_id(), Some("p1"));
    // Vast's instance variables pick Vast; STUDIO_PROVIDER decides when both are there.
    e.remove("RUNPOD_POD_ID");
    e.insert("CONTAINER_ID".into(), "9001".into());
    e.insert("CONTAINER_API_KEY".into(), "ck".into());
    let c = ServeConfig::from_env(&e).unwrap();
    assert_eq!(c.provider, Provider::Vast);
    assert_eq!(c.box_id(), Some("9001"));
    e.insert("STUDIO_PROVIDER".into(), "runpod".into());
    assert_eq!(ServeConfig::from_env(&e).unwrap().provider, Provider::Runpod);
    e.insert("STUDIO_PROVIDER".into(), "aws".into());
    assert!(ServeConfig::from_env(&e).unwrap_err().contains("STUDIO_PROVIDER"));
    e.insert("STUDIO_PROVIDER".into(), "vast".into());
    // The tunnel needs the Worker's origin to announce to; a trailing slash is dropped.
    e.insert("STUDIO_TUNNEL".into(), "cloudflared".into());
    assert!(ServeConfig::from_env(&e).unwrap_err().contains("STUDIO_API"));
    e.insert("STUDIO_API".into(), "https://studio.example.test/".into());
    let c = ServeConfig::from_env(&e).unwrap();
    assert!(c.tunnel);
    assert_eq!(c.api.as_deref(), Some("https://studio.example.test"));
    e.insert("STUDIO_TUNNEL".into(), "ngrok".into());
    assert!(ServeConfig::from_env(&e).unwrap_err().contains("STUDIO_TUNNEL"));
    e.insert("STUDIO_TUNNEL".into(), "none".into());
    assert!(!ServeConfig::from_env(&e).unwrap().tunnel);
}

#[test]
fn a_live_stream_is_a_director_session_where_fv_serve_has_them() {
    let dir = fvstudio::tempdir("serve-director");
    let fake = FakeFvServe::start(dir.join("fvfiles"), 2, 0.1, None);
    fake.state.lock().unwrap().director = true;
    let mut env = env_map(&dir);
    env.insert("STUDIO_FV_FAKE".into(), "1".into());
    env.insert("STUDIO_FV_PORT".into(), fake.fake.port.to_string());
    let pod = Pod::start(env);
    let open = json!({"model": "fasth3-4step-vsa-480p-taeh3", "prompt": "a harbour at night", "max_seconds": 60,
        "width": 832, "height": 480, "seed": 3, "style": "35mm"});
    let (code, s) = pod.call("POST", "/streams", Some(open.clone()), true);
    assert_eq!(code, 201, "{s}");
    let id = s["id"].as_str().unwrap().to_string();
    assert_eq!((s["mode"].as_str(), s["status"]["output_state"].as_str()), (Some("director"), Some("publishing")));
    assert_eq!(s["studio_model"], "fasth3-4step-vsa-480p-taeh3");
    // No llama-server here: the stream runs on the prompts as written and says why.
    assert!(s["writer_error"].is_string(), "{s}");
    let sent = fake.state.lock().unwrap().requests.last().cloned().unwrap();
    assert_eq!(
        sent,
        json!({"model": "fasth3-4step-vsa-480p-taeh3", "max_seconds": 60, "output": {"kind": "cloudflare"},
            "configure": {"prompt": "a harbour at night", "upsample": false, "resolution": "480p", "aspect_ratio": "16:9", "seed": 3}})
    );
    let (_, l) = pod.call("GET", "/streams", None, true);
    assert_eq!(l["data"][0]["mode"], "director", "{l}");

    // A direction, a later beat, and what a director session does not have.
    let cmd = |t: &str, d: serde_json::Value| pod.call("POST", &format!("/streams/{id}/commands"), Some(json!({"type": t, "data": d})), true);
    let (code, r) = cmd("set_prompt", json!({"prompt": "a storm"}));
    assert_eq!((code, r["reply"]["prompt_version"].as_u64()), (200, Some(2)), "{r}");
    assert_eq!(cmd("append", json!({"prompt": "dawn"})).0, 200);
    assert_eq!(cmd("set_paused", json!({"paused": true})).0, 400);
    let c: Vec<_> = fake.state.lock().unwrap().commands.iter().map(|(_, b)| b["replan"].clone()).collect();
    assert_eq!(c, [json!(true), json!(false)]);

    assert_eq!(pod.call("GET", &format!("/streams/{id}"), None, true).1["status"]["output_state"], "publishing");
    assert_eq!(pod.call("DELETE", &format!("/streams/{id}"), None, true).0, 200);
    assert_eq!(pod.call("GET", "/health", None, true).1["streams"], json!([]));

    // A writer that takes longer than a request may: `loading`, nothing opened, ask again.
    let mut env = env_map(&dir.join("slow"));
    env.insert("STUDIO_FV_FAKE".into(), "1".into());
    env.insert("STUDIO_FV_PORT".into(), fake.fake.port.to_string());
    env.insert("STUDIO_WRITER_WAIT_MS".into(), "0".into());
    let slow = Pod::start(env);
    let before = fake.state.lock().unwrap().sessions.len();
    let (code, s) = slow.call("POST", "/streams", Some(open.clone()), true);
    assert_eq!((code, s["state"].as_str(), s["phase"].as_str()), (202, Some("loading"), Some("writer")), "{s}");
    assert_eq!(fake.state.lock().unwrap().sessions.len(), before);
    let opened = (0..100).find_map(|_| {
        std::thread::sleep(Duration::from_millis(50));
        let (code, s) = slow.call("POST", "/streams", Some(open.clone()), true);
        (code == 201).then_some(s)
    });
    assert_eq!(opened.expect("opens once the writer is settled")["mode"], "director");

    // One that ended by itself does not keep the next model out.
    let (_, s) = pod.call("POST", "/streams", Some(open), true);
    let id = s["id"].as_str().unwrap().to_string();
    fake.state.lock().unwrap().sessions[&id]["status"]["state"] = json!("closed");
    let (code, s) = pod.call("POST", "/streams", Some(json!({"model": "sol-h3", "prompt": "x"})), true);
    assert_eq!(code, 201, "{s}");
}

/// One session at a time, listed with what a page needs to pick it up again, and stopped by its id
/// whichever kind it is.
#[test]
fn a_pod_lists_its_session_refuses_a_second_and_stops_it() {
    let dir = fvstudio::tempdir("serve-sessions");
    let fake = FakeFvServe::start(dir.join("fvfiles"), 2, 0.1, None);
    fake.state.lock().unwrap().director = true;
    let mut env = env_map(&dir);
    env.insert("STUDIO_FV_FAKE".into(), "1".into());
    env.insert("STUDIO_FV_PORT".into(), fake.fake.port.to_string());
    let pod = Pod::start(env);
    let list = || pod.call("GET", "/sessions", None, true).1["sessions"].as_array().unwrap().clone();
    assert_eq!(list(), Vec::<Value>::new());
    assert_eq!(pod.call("GET", "/sessions", None, false).0, 401);

    let live = json!({"model": "sol-h3", "prompt": "a harbour at night"});
    let segment = |stream: &str, index: u64| json!({"stream_id": stream, "segment_index": index, "model": "sfwan21-1.3b", "prompt": format!("beat {index}"), "duration_sec": 6});
    let h3 = json!({"stream_id": "h1", "segment_index": 0, "model": "h3-plug4", "prompt": "a fox"});
    let story = json!({"world": {"premise": "a lighthouse keeper", "style": "", "entities": []}, "generation": {"model": "h3-plug4", "upsample": false}});
    let kinds = [("/streams", live, "live"), ("/segments", segment("s1", 0), "segments"), ("/segments", h3, "segments"), ("/story", story, "story")];
    for (path, body, kind) in &kinds {
        let (code, v) = pod.call("POST", path, Some(body.clone()), true);
        assert!((200..300).contains(&code), "{kind}: {code} {v}");
        let open = list();
        assert_eq!(open.len(), 1, "{open:?}");
        let s = &open[0];
        let id = s["id"].as_str().unwrap().to_string();
        assert_eq!(s["kind"], *kind, "{s}");
        assert!(s["started_at"].as_f64().unwrap() > 0.0 && !s["prompt"].as_str().unwrap().is_empty(), "{s}");
        // No other session, of any kind or model, while it is open.
        for (p2, b2, _) in &kinds {
            let mut b2 = b2.clone();
            if *p2 == "/segments" {
                b2["stream_id"] = json!("another");
            }
            let (code, v) = pod.call("POST", p2, Some(b2), true);
            assert_eq!(code, 409, "{kind} then {p2}: {v}");
            assert_eq!((v["where"].as_str(), v["sessions"][0]["id"].as_str()), (Some("session"), Some(id.as_str())), "{v}");
        }
        assert_eq!(pod.call("DELETE", "/sessions/nope", None, true).0, 404);
        let (code, v) = pod.call("DELETE", &format!("/sessions/{id}"), None, true);
        assert!((200..300).contains(&code), "{kind}: {code} {v}");
        assert_eq!(list(), Vec::<Value>::new(), "{kind}");
    }

    // A segment stream goes on with its own segments, and lists them.
    for i in 0..2 {
        assert_eq!(pod.call("POST", "/segments", Some(segment("s2", i)), true).0, 202);
    }
    let s = list().remove(0);
    let segs: Vec<_> = s["segments"].as_array().unwrap().iter().map(|x| (x["index"].as_u64(), x["prompt"].as_str(), x["id"].is_string())).collect();
    assert_eq!(segs, [(Some(0), Some("beat 0"), true), (Some(1), Some("beat 1"), true)]);
    // Its engine died: stopping it still frees the pod.
    drop(fake);
    assert!((200..300).contains(&pod.call("DELETE", "/sessions/s2", None, true).0));
    assert_eq!(list(), Vec::<Value>::new());
}

/// The Studio writes for a model the catalog marks; here with no llama-server to stand in for it.
#[test]
fn a_model_with_a_hosted_writer_is_written_through_the_relay() {
    let dir = fvstudio::tempdir("serve-hosted-writer");
    let fake = FakeFvServe::start(dir.join("fvfiles"), 2, 0.1, None);
    fake.state.lock().unwrap().director = true;
    let studio = common::Fake::start(|req| {
        let ok = req.url() == "/api/live/writer"
            && common::headers_of(&req).get("authorization").map(String::as_str) == Some("Bearer pod-token");
        let body = json!({"choices": [{"message": {"content": "the next beat"}}]}).to_string();
        let _ = req.respond(tiny_http::Response::from_string(body).with_status_code(if ok { 200 } else { 401 }));
    });
    let free = || std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    let relay = free();
    let mut env = env_map(&dir);
    env.insert("STUDIO_FV_FAKE".into(), "1".into());
    env.insert("STUDIO_FV_PORT".into(), fake.fake.port.to_string());
    env.insert("STUDIO_LIVE_WRITER_URL".into(), format!("{}/api/live/writer", studio.base()));
    env.insert("STUDIO_LIVE_WRITER_PORT".into(), relay.to_string());
    let base = format!("http://127.0.0.1:{relay}/v1");
    let w = Worker::from_env_map(&env, fvstudio::stderr_log()).unwrap();
    assert_eq!(w.env_for("fastvideo")["FV_UPSAMPLER_BASE_URL"], base);
    let pod = Pod::start(env);

    let (code, s) = pod.call("POST", "/streams", Some(json!({"model": "ltx25-distill-graph-nvfp4", "prompt": "a harbour", "width": 832, "height": 480})), true);
    assert_eq!(code, 201, "{s}");
    assert!(s["writer_error"].is_null(), "{s}");
    let sent = fake.state.lock().unwrap().requests.last().cloned().unwrap();
    assert_eq!(sent["configure"]["upsample"], true, "{sent}");
    let id = s["id"].as_str().unwrap().to_string();
    let get = || pod.call("GET", &format!("/streams/{id}"), None, true).1["writer"].clone();
    assert!(get().is_null());
    let r = ureq::post(&format!("{base}/chat/completions")).send_string("{}").unwrap();
    assert!(r.into_string().unwrap().contains("the next beat"));
    assert_eq!(get(), "hosted");
}

#[test]
fn serve_opens_and_drives_live_streams_on_the_models_fv_serve() {
    let dir = fvstudio::tempdir("serve-streams");
    let fake = FakeFvServe::start(dir.join("fvfiles"), 2, 0.1, None);
    let mut env = env_map(&dir);
    env.insert("STUDIO_FV_FAKE".into(), "1".into());
    env.insert("STUDIO_FV_PORT".into(), fake.fake.port.to_string());
    let pod = Pod::start(env);

    // Validation before fv-serve is asked.
    assert_eq!(
        pod.call(
            "POST",
            "/streams",
            Some(json!({"model": "nope", "prompt": "a fox"})),
            true
        )
        .0,
        400
    );
    assert_eq!(
        pod.call(
            "POST",
            "/streams",
            Some(json!({"model": "fasth3-4step-vsa-480p-taeh3"})),
            true
        )
        .0,
        400
    );
    assert_eq!(pod.call("GET", "/streams/none", None, true).0, 404);

    // Open: the catalog model's variant, Cloudflare by default, the WHEP URL back.
    // The page's canvas plus a field only a segment takes: the pod forwards
    // what the stream API accepts and drops the rest (fv-serve denies
    // unknown fields, so forwarding `aspect_ratio` here was a 400).
    let (code, s) = pod.call(
        "POST",
        "/streams",
        Some(
            json!({"model": "fasth3-4step-vsa-480p-taeh3", "prompt": "a fox in the snow",
                    "max_seconds": 60, "width": 832, "height": 480, "fps": 24,
                    "audio": true, "autoplay": true,
                    "aspect_ratio": "16:9", "resolution": "480p"}),
        ),
        true,
    );
    assert_eq!(code, 201, "{s}");
    let id = s["id"].as_str().unwrap().to_string();
    assert_eq!(s["mode"], "clip");
    assert_eq!(s["studio_model"], "fasth3-4step-vsa-480p-taeh3");
    assert!(
        s["playback"]["whep_url"]
            .as_str()
            .unwrap()
            .contains("/webRTC/play"),
        "{s}"
    );
    let sent = fake.state.lock().unwrap().requests.last().cloned().unwrap();
    assert_eq!(sent["model"], "fasth3-4step-vsa-480p-taeh3");
    assert_eq!(sent["output"], json!({"kind": "cloudflare"}));
    assert_eq!(sent["max_seconds"], 60);
    assert_eq!(
        (
            sent["width"].as_u64(),
            sent["height"].as_u64(),
            sent["fps"].as_u64()
        ),
        (Some(832), Some(480), Some(24))
    );
    assert_eq!(sent["audio"], true);
    assert_eq!(sent["autoplay"], true);
    for k in ["aspect_ratio", "resolution", "studio_model"] {
        assert!(sent.get(k).is_none(), "{k} must not reach the stream API");
    }

    // Health and the list show it; a second stream is fv-serve's 429.
    let (_, h) = pod.call("GET", "/health", None, true);
    assert_eq!(h["streams"], json!([id]));
    let (code, l) = pod.call("GET", "/streams", None, true);
    assert_eq!(code, 200);
    assert_eq!(l["data"].as_array().unwrap().len(), 1);
    // Another model's session would restart fv-serve under this stream (one
    // model is resident at a time), so the pod refuses it before fv-serve.
    let (code, conflict) = pod.call(
        "POST",
        "/streams",
        Some(json!({"model": "sol-h3", "prompt": "x"})),
        true,
    );
    assert_eq!(code, 409, "{conflict}");
    let msg = conflict["error"].as_str().unwrap();
    assert!(
        msg.contains("a live stream is open on this pod") && msg.contains(id.as_str()),
        "{msg}"
    );
    // The same model is refused too: one session at a time, whatever it runs.
    assert_eq!(
        pod.call(
            "POST",
            "/streams",
            Some(json!({"model": "fasth3-4step-vsa-480p-taeh3", "prompt": "x"})),
            true
        )
        .0,
        409
    );

    // A job submitted now waits for the stream.
    let (_, sub) = pod.call("POST", "/jobs", Some(json!({"op": "info"})), true);
    let jid = sub["id"].as_str().unwrap().to_string();
    std::thread::sleep(Duration::from_millis(900));
    let (_, js) = pod.call("GET", &format!("/jobs/{jid}"), None, true);
    assert_eq!(js["status"], "IN_QUEUE", "{js}");
    assert_eq!(
        js["output"]["detail"], "waiting for the live stream",
        "{js}"
    );

    // The queue behind it: listed in order with their places, then cleared with DELETE /jobs
    // (the held job too, which the thread has taken but not started); `jid` is resubmitted.
    let mut behind = Vec::new();
    for p in ["a heron", "a crane"] {
        let (_, s) = pod.call("POST", "/jobs", Some(json!({"op": "info", "prompt": p})), true);
        behind.push(s["id"].as_str().unwrap().to_string());
    }
    let (_, list) = pod.call("GET", "/jobs", None, true);
    let listed = list["jobs"].as_array().unwrap();
    assert_eq!(listed[0]["id"], behind[1].as_str(), "{list}");
    assert_eq!(listed[0]["prompt"], "a crane");
    assert_eq!(listed[0]["position"], 2, "{list}");
    assert_eq!(listed[1]["position"], 1, "{list}");
    assert_eq!(listed[0]["status"], "IN_QUEUE");
    let (code, cleared) = pod.call("DELETE", "/jobs", None, true);
    assert_eq!(code, 200, "{cleared}");
    let ids: Vec<&str> = cleared["cancelled"].as_array().unwrap().iter().map(|v| v.as_str().unwrap()).collect();
    assert_eq!(ids, vec![jid.as_str(), behind[0].as_str(), behind[1].as_str()], "{cleared}");
    assert_eq!(cleared["stopped"], json!([]));
    for j in ids {
        let (_, s) = pod.call("GET", &format!("/jobs/{j}"), None, true);
        assert_eq!(s["status"], "CANCELLED", "{s}");
    }
    let (_, h) = pod.call("GET", "/health", None, true);
    assert_eq!(h["queued"], 0, "{h}");
    let (_, sub) = pod.call("POST", "/jobs", Some(json!({"op": "info"})), true);
    let jid = sub["id"].as_str().unwrap().to_string();

    // Steer, read, stop.
    let (code, c) = pod.call(
        "POST",
        &format!("/streams/{id}/commands"),
        Some(json!({"type": "set_prompt", "data": {"prompt": "the fox at dusk"}})),
        true,
    );
    assert_eq!(code, 200, "{c}");
    assert_eq!(c["reply"]["ok"], true);
    let (code, g) = pod.call("GET", &format!("/streams/{id}"), None, true);
    assert_eq!(code, 200);
    assert_eq!(g["session"]["prompt"], "the fox at dusk");
    let (code, _) = pod.call("DELETE", &format!("/streams/{id}"), None, true);
    assert_eq!(code, 204);
    // A two-stage LTX stream goes out on the model's multiple of 64: fv-serve pads and crops jobs
    // and segments, never a stream, and refused every clip of an 832x480 one (2026-12-30).
    let (code, l) = pod.call(
        "POST",
        "/streams",
        Some(json!({"model": "ltx25-distill-sol", "prompt": "a fox", "width": 832, "height": 480})),
        true,
    );
    assert_eq!(code, 201, "{l}");
    let sent = fake.state.lock().unwrap().requests.last().cloned().unwrap();
    assert_eq!((&sent["width"], &sent["height"]), (&json!(832), &json!(512)));
    let lid = l["id"].as_str().unwrap();
    assert_eq!(pod.call("DELETE", &format!("/streams/{lid}"), None, true).0, 204);
    let (_, h) = pod.call("GET", "/health", None, true);
    assert_eq!(h["streams"], json!([]));
    assert_eq!(
        pod.call("GET", &format!("/streams/{id}"), None, true).0,
        404
    );
    // The waiting job runs once the stream is gone.
    let done = pod.wait(&jid);
    assert_eq!(done["status"], "COMPLETED", "{done}");
}

#[test]
fn serve_warms_a_model_in_the_background_so_no_request_outlives_the_proxy() {
    // RunPod's proxy cuts a request at 120 s; staging and loading a model takes minutes. The
    // Worker POSTs /warm, which answers at once, and polls GET /warm/<model>.
    let dir = fvstudio::tempdir("serve-warm");
    let mut env = env_map(&dir);
    env.insert("STUDIO_FV_FAKE".into(), "1".into());
    let pod = Pod::start(env);
    assert_eq!(pod.call("POST", "/warm", Some(json!({"model": "nope"})), true).0, 400);
    assert_eq!(pod.call("GET", "/warm/ltx25-distill-sol", None, true).0, 404);
    assert_eq!(pod.call("GET", "/logs/fastvideo", None, true).0, 404, "no sidecar, no log");
    let (code, w) = pod.call("POST", "/warm", Some(json!({"model": "ltx25-distill-sol"})), true);
    assert!(code == 202 || code == 200, "{code} {w}");
    assert!(w["state"] == "loading" || w["state"] == "ready", "{w}");
    let mut last = json!(null);
    for _ in 0..100 {
        let (code, g) = pod.call("GET", "/warm/ltx25-distill-sol", None, true);
        assert_eq!(code, 200);
        last = g;
        if last["state"] != "loading" {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    assert_eq!(last["state"], "ready", "{last}");
    // A repeat answers the finished warm-up (200 ready), never a new one: the Worker and the
    // page ask before every story / stream / segment, and a restart here made every story
    // start a 503 "not ready yet: loading the model" (2026-12-09).
    let (code, w) = pod.call("POST", "/warm", Some(json!({"model": "ltx25-distill-sol"})), true);
    assert_eq!((code, w["state"].as_str()), (200, Some("ready")), "{w}");
    // A sibling of the same process swaps in: the first model is no longer resident, so its
    // next warm-up runs again (and ends ready, with the sibling swapped back out).
    let (code, w) = pod.call("POST", "/warm", Some(json!({"model": "ltx25-distill-dense"})), true);
    assert!(code == 202 || code == 200, "{code} {w}");
    let wait_ready = |model: &str| {
        for _ in 0..100 {
            let (code, g) = pod.call("GET", &format!("/warm/{model}"), None, true);
            assert_eq!(code, 200);
            if g["state"] != "loading" {
                return g;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        panic!("{model} still loading");
    };
    assert_eq!(wait_ready("ltx25-distill-dense")["state"], "ready");
    let (code, w) = pod.call("POST", "/warm", Some(json!({"model": "ltx25-distill-sol"})), true);
    assert_eq!((code, w["state"].as_str()), (202, Some("loading")), "{w}");
    assert_eq!(wait_ready("ltx25-distill-sol")["state"], "ready");
    let (code, w) = pod.call("POST", "/warm", Some(json!({"model": "ltx25-distill-sol"})), true);
    assert_eq!((code, w["state"].as_str()), (200, Some("ready")), "{w}");
}

/// A stand-in `h3` binary: `h3 serve --addr HOST:PORT …` answers `/api/info` ready after a
/// moment and appends a line to `<bin dir>/h3.starts` each time it is started.
fn fake_h3(bin_dir: &std::path::Path) {
    use std::os::unix::fs::PermissionsExt;
    std::fs::create_dir_all(bin_dir).unwrap();
    let script = r#"#!/usr/bin/env python3
import json, os, sys, time
from http.server import BaseHTTPRequestHandler, HTTPServer
args = sys.argv[1:]
here = os.path.dirname(os.path.abspath(__file__))
if not args or args[0] != "serve":
    print("h3 0.0.0-fake"); sys.exit(0)
host, port = args[args.index("--addr") + 1].rsplit(":", 1)
with open(os.path.join(here, "h3.starts"), "a") as f:
    f.write(" ".join(args) + "\n")
t0 = time.time()
class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_GET(self):
        body = json.dumps({"ready": time.time() - t0 > 0.4, "tasks": ["t2va", "fl2va"], "tables": "engine"}).encode()
        self.send_response(200); self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
HTTPServer((host, int(port)), H).serve_forever()
"#;
    let path = bin_dir.join("h3");
    std::fs::write(&path, script).unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
}

/// A volume holding (empty stand-ins of) the trees h3-plug4 and h3-turbo4 name.
fn fake_h3_volume(dir: &std::path::Path, env: &mut HashMap<String, String>) {
    let w = dir.join("vol/weights");
    for sub in ["transformer", "text_encoder", "tokenizer", "vae", "audio_vae"] {
        std::fs::create_dir_all(w.join("h3-base").join(sub)).unwrap();
        std::fs::write(w.join("h3-base").join(sub).join("x.safetensors"), b"weights").unwrap();
    }
    for t in ["h3-ref2va", "h3-turbo-fl2v"] {
        std::fs::create_dir_all(w.join(t)).unwrap();
        std::fs::write(w.join(t).join("x.safetensors"), b"weights").unwrap();
    }
    std::fs::create_dir_all(dir.join("vol/h3-rs/plug4")).unwrap();
    std::fs::write(dir.join("vol/h3-rs/plug4/plug4.tables"), b"tables").unwrap();
    // h3-rs's F32 AdaLN tables, kept on the volume in their revision folder.
    let t = w.join("h3-rs/tables/20261214-h3-1e859f1-f32");
    std::fs::create_dir_all(&t).unwrap();
    for f in ["h3-plug4", "h3-plug4-ref", "h3-turbo4", "h3-turbo4-ref"] {
        std::fs::write(t.join(format!("{f}.adaln.safetensors")), b"tables").unwrap();
    }
    for (k, v) in [
        ("STUDIO_VOLUME_WEIGHTS", "vol/weights"),
        ("STUDIO_VOLUME_EXTRAS", "vol/h3-rs"),
        ("STUDIO_STAGE_DIR", "stage"),
        ("STUDIO_LINK_ROOT", "w"),
        ("STUDIO_BIN_DIR", "bin"),
    ] {
        env.insert(k.into(), dir.join(v).to_string_lossy().into_owned());
    }
    fake_h3(&dir.join("bin"));
}

/// A stand-in `ltx`: with `serve` (ltx-rs#13) it answers `/api/info` and writes a 2-frame clip
/// for each `POST /api/generate`, logging its starts and requests beside itself; `old` is an
/// `ltx` from before `serve` (the subcommand is refused).
fn fake_ltx(dir: &std::path::Path, env: &mut HashMap<String, String>, old: bool) {
    use std::os::unix::fs::PermissionsExt;
    let script = r#"#!/usr/bin/env python3
import json, os, sys, time
from http.server import BaseHTTPRequestHandler, HTTPServer
args = sys.argv[1:]
here = os.path.dirname(os.path.abspath(__file__))
OLD = __OLD__
if args[:1] == ["serve"] and OLD:
    sys.stderr.write("error: unrecognized subcommand 'serve'\n"); sys.exit(2)
if args[:2] == ["serve", "--help"]:
    print("ltx serve\n      --conditions"); sys.exit(0)
if args[:1] != ["serve"]:
    print("ltx 0.0.0-fake"); sys.exit(0)
host, port = args[args.index("--addr") + 1].rsplit(":", 1)
out_dir = args[args.index("--out-dir") + 1]
with open(os.path.join(here, "ltx.starts"), "a") as f:
    f.write(" ".join(args) + "\n")
t0 = time.time()
class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def send(self, code, obj):
        body = json.dumps(obj).encode()
        self.send_response(code); self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
    def do_GET(self):
        self.send(200, {"engine": "ltx", "ready": time.time() - t0 > 0.3, "error": None})
    def do_POST(self):
        req = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if "cond" in req:
            req["cond_is_file"] = os.path.isfile(os.path.join(out_dir, req["cond"]["path"]))
        with open(os.path.join(here, "ltx.requests"), "a") as f:
            f.write(json.dumps(req) + "\n")
        if req["prompt"] == "fail":
            return self.send(500, {"error": "CUDA out of memory (stand-in)"})
        w, h = req["width"], req["height"]
        stem = os.path.join(out_dir, req["out"])
        os.makedirs(os.path.dirname(stem), exist_ok=True)
        with open(stem + ".y4m", "wb") as f:
            f.write(("YUV4MPEG2 W%d H%d F%d:1 Ip A1:1 C420jpeg\n" % (w, h, req["fps"])).encode())
            for _ in range(2):
                f.write(b"FRAME\n" + bytes([128]) * (w * h * 3 // 2))
        self.send(200, {"out": stem, "frames": 2, "seconds": {"prompt": 0.1, "denoise": 0.2, "decode": 0.05, "audio": 0.01, "total": 0.4}})
HTTPServer((host, int(port)), H).serve_forever()
"#
    .replace("__OLD__", if old { "True" } else { "False" });
    std::fs::create_dir_all(dir.join("bin")).unwrap();
    let path = dir.join("bin/ltx");
    std::fs::write(&path, script).unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    let w = dir.join("vol/weights/ltx25/transformer");
    std::fs::create_dir_all(&w).unwrap();
    std::fs::write(w.join("x.safetensors"), b"weights").unwrap();
    for (k, v) in [("STUDIO_VOLUME_WEIGHTS", "vol/weights"), ("STUDIO_STAGE_DIR", "stage"), ("STUDIO_LINK_ROOT", "w"), ("STUDIO_BIN_DIR", "bin")] {
        env.insert(k.into(), dir.join(v).to_string_lossy().into_owned());
    }
    env.insert("STUDIO_LTX_PORT".into(), free_port().to_string());
}

#[test]
fn ltx_stays_loaded_between_jobs_when_its_binary_has_serve() {
    // `ltx generate` loaded the model for every job (410-447 s per job on a pod, 2026-12-12).
    // With an `ltx` that has `serve`, the warm-up starts it and every job of the recipe is a
    // request to the same process.
    let dir = fvstudio::tempdir("serve-ltx-resident");
    let mut env = env_map(&dir);
    fake_ltx(&dir, &mut env, false);
    let pod = Pod::start(env);
    let lines = |f: &str| std::fs::read_to_string(dir.join("bin").join(f)).unwrap_or_default().lines().map(str::to_string).collect::<Vec<_>>();

    let (code, w) = pod.call("POST", "/warm", Some(json!({"model": "ltx25-rs"})), true);
    assert_eq!((code, w["state"].as_str()), (202, Some("loading")), "{w}");
    let done = wait_warm(&pod, "ltx25-rs");
    assert_eq!((done["state"].as_str(), done["weights_only"].as_bool()), (Some("ready"), Some(false)), "{done}");
    let starts = lines("ltx.starts");
    assert_eq!(starts.len(), 1, "{starts:?}");
    let jobs_dir = dir.join("jobs");
    assert!(starts[0].contains("--model-dir /workspace/w/ltx25") && starts[0].contains(&format!("--out-dir {}", jobs_dir.display())), "{}", starts[0]);
    let (_, h) = pod.call("GET", "/health", None, true);
    assert_eq!(h["sidecars"]["ltx"]["alive"], true, "{h}");

    // Two jobs: two requests, no second load. (The clip is then muxed by ffmpeg, which this
    // machine may not have: what is checked is what reached the engine.)
    let submit = |prompt: &str, seed: u64| {
        let (code, s) = pod.call("POST", "/jobs", Some(json!({"engine": "ltx", "model": "ltx25-rs", "prompt": prompt, "seed": seed, "frames": 49})), true);
        assert_eq!(code, 202, "{s}");
        pod.wait(s["id"].as_str().unwrap())
    };
    let a = submit("a fox in the snow", 5);
    let b = submit("an owl at night", 6);
    let reqs: Vec<Value> = lines("ltx.requests").iter().map(|l| serde_json::from_str(l).unwrap()).collect();
    assert_eq!(reqs.len(), 2, "{a} {b}");
    assert_eq!((reqs[0]["prompt"].as_str(), reqs[0]["seed"].as_u64(), reqs[0]["frames"].as_u64()), (Some("a fox in the snow"), Some(5), Some(49)));
    assert_eq!((reqs[0]["width"].as_u64(), reqs[0]["height"].as_u64(), reqs[0]["fps"].as_u64()), (Some(832), Some(480), Some(24)));
    assert_eq!(reqs[1]["prompt"], "an owl at night");
    assert_ne!(reqs[0]["out"], reqs[1]["out"]);
    assert!(reqs[0]["out"].as_str().unwrap().ends_with("/out"));
    assert_eq!(lines("ltx.starts").len(), 1, "the model was loaded once");
    if fvstudio::mux::ffmpeg_path().is_some() {
        assert_eq!(a["status"], "COMPLETED", "{a}");
        assert_eq!(a["output"]["timings"]["denoise_s"].as_f64(), Some(0.2), "{a}");
    }

    // A clip the engine fails is the job's error, with the engine's reason; the process stays.
    let f = submit("fail", 1);
    assert_eq!(f["status"], "FAILED", "{f}");
    assert!(f.to_string().contains("CUDA out of memory (stand-in)"), "{f}");
    assert_eq!(lines("ltx.starts").len(), 1);
    let (_, h) = pod.call("GET", "/health", None, true);
    assert_eq!(h["sidecars"]["ltx"]["alive"], true, "{h}");
}

#[test]
fn a_warm_up_that_starts_a_few_step_engine_runs_one_clip_on_it() {
    let dir = fvstudio::tempdir("serve-warm-clip");
    let mut env = env_map(&dir);
    env.remove("STUDIO_WARM_CLIP");
    fake_ltx(&dir, &mut env, false);
    let pod = Pod::start(env);
    let (code, w) = pod.call("POST", "/warm", Some(json!({"model": "ltx25-rs"})), true);
    assert_eq!(code, 202, "{w}");
    let done = wait_warm(&pod, "ltx25-rs");
    assert_eq!(done["state"], "ready", "{done}");
    assert!(done["warm_clip_s"].as_f64().is_some(), "{done}");
    // One clip at the model's defaults reached the engine, and nothing of it is left.
    let reqs: Vec<Value> = std::fs::read_to_string(dir.join("bin/ltx.requests")).unwrap().lines().map(|l| serde_json::from_str(l).unwrap()).collect();
    assert_eq!(reqs.len(), 1, "{reqs:?}");
    assert_eq!((reqs[0]["out"].as_str(), reqs[0]["width"].as_u64(), reqs[0]["frames"].as_u64()), (Some("warm/out"), Some(832), Some(121)), "{reqs:?}");
    assert!(!dir.join("jobs/warm").exists());
    // Asked again, the engine is up: no second clip.
    let (code, again) = pod.call("POST", "/warm", Some(json!({"model": "ltx25-rs"})), true);
    assert_eq!((code, again["state"].as_str()), (200, Some("ready")), "{again}");
    assert_eq!(std::fs::read_to_string(dir.join("bin/ltx.requests")).unwrap().lines().count(), 1);
}

/// A stand-in `longlive`: `serve` with `--out-dir` (longlive-rs#15) takes a job's `frames`
/// and `y4m`, answers its status and writes a 2-frame Y4M when the job is first polled.
fn fake_longlive(dir: &std::path::Path, env: &mut HashMap<String, String>) {
    use std::os::unix::fs::PermissionsExt;
    let script = r#"#!/usr/bin/env python3
import json, os, sys, time
from http.server import BaseHTTPRequestHandler, HTTPServer
args = sys.argv[1:]
here = os.path.dirname(os.path.abspath(__file__))
if args[:2] == ["serve", "--help"]:
    print("longlive serve\n      --out-dir <OUT_DIR>"); sys.exit(0)
if args[:1] != ["serve"]:
    print("longlive 0.0.0-fake"); sys.exit(0)
host, port = args[args.index("--addr") + 1].rsplit(":", 1)
out_dir = args[args.index("--out-dir") + 1]
with open(os.path.join(here, "longlive.starts"), "a") as f:
    f.write(" ".join(args) + "\n")
jobs = {}
class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def send(self, code, obj):
        body = json.dumps(obj).encode()
        self.send_response(code); self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
    def do_GET(self):
        if self.path == "/api/info":
            return self.send(200, {"ready": True, "error": None, "y4m": True})
        req = jobs[int(self.path.rsplit("/", 1)[1])]
        if req["prompt"] == "fail":
            return self.send(200, {"stage": "failed", "error": "CUDA out of memory (stand-in)"})
        path = os.path.join(out_dir, req["y4m"])
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "wb") as f:
            f.write(b"YUV4MPEG2 W16 H16 F16:1 Ip A1:1 C444 XCOLORRANGE=FULL\n")
            for _ in range(2):
                f.write(b"FRAME\n" + bytes([128]) * (16 * 16 * 3))
        self.send(200, {"stage": "done", "blocks": 2, "blocks_done": 2, "denoise": [0.25, 0.25], "decode": [0.1], "encode_s": 0.3})
    def do_POST(self):
        req = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        with open(os.path.join(here, "longlive.requests"), "a") as f:
            f.write(json.dumps(req) + "\n")
        jobs[len(jobs) + 1] = req
        self.send(200, {"id": len(jobs), "seed": req["seed"]})
HTTPServer((host, int(port)), H).serve_forever()
"#;
    std::fs::create_dir_all(dir.join("bin")).unwrap();
    let path = dir.join("bin/longlive");
    std::fs::write(&path, script).unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    for f in ["longlive-rs/longlive-1.3b.safetensors", "longlive-rs/longlive-1.3b-lora.safetensors", "longlive-rs/taew2_1.safetensors", "wan22-ti2v-5b/text_encoder/x.safetensors", "wan22-ti2v-5b/tokenizer/tokenizer.json"] {
        let p = dir.join("vol/weights").join(f);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(&p, b"weights").unwrap();
    }
    for (k, v) in [("STUDIO_VOLUME_WEIGHTS", "vol/weights"), ("STUDIO_STAGE_DIR", "stage"), ("STUDIO_LINK_ROOT", "w"), ("STUDIO_BIN_DIR", "bin")] {
        env.insert(k.into(), dir.join(v).to_string_lossy().into_owned());
    }
    env.insert("STUDIO_LONGLIVE_PORT".into(), free_port().to_string());
}

#[test]
fn longlive_stays_loaded_between_jobs_when_its_serve_writes_y4m() {
    // `longlive long` loaded the model for every clip. With a `longlive serve` that takes
    // `frames` and `y4m`, every clip of a recipe is a job on the same process.
    let dir = fvstudio::tempdir("serve-longlive-resident");
    let mut env = env_map(&dir);
    fake_longlive(&dir, &mut env);
    let pod = Pod::start(env);
    let lines = |f: &str| std::fs::read_to_string(dir.join("bin").join(f)).unwrap_or_default().lines().map(str::to_string).collect::<Vec<_>>();
    let submit = |prompt: &str, seed: u64| {
        let (code, s) = pod.call("POST", "/jobs", Some(json!({"engine": "longlive", "model": "longlive-rs-1.0", "task": "long", "prompt": prompt, "seed": seed, "frames": 477})), true);
        assert_eq!(code, 202, "{s}");
        pod.wait(s["id"].as_str().unwrap())
    };
    let a = submit("a fox in the snow", 5);
    let b = submit("an owl at night", 6);
    let reqs: Vec<Value> = lines("longlive.requests").iter().map(|l| serde_json::from_str(l).unwrap()).collect();
    assert_eq!(reqs.len(), 2, "{a} {b}");
    assert_eq!((reqs[0]["prompt"].as_str(), reqs[0]["seed"].as_u64(), reqs[0]["frames"].as_u64()), (Some("a fox in the snow"), Some(5), Some(477)));
    assert!(reqs[0]["y4m"].as_str().unwrap().ends_with("/out.y4m") && reqs[0]["y4m"] != reqs[1]["y4m"]);
    let starts = lines("longlive.starts");
    assert_eq!(starts.len(), 1, "the model was loaded once: {starts:?}");
    let s = &starts[0];
    assert!(s.contains("--variant longlive ") && s.contains("--lora /workspace/w/longlive-rs/longlive-1.3b-lora.safetensors"), "{s}");
    assert!(s.contains("--width 832 --height 480") && s.contains(&format!("--out-dir {}", dir.join("jobs").display())), "{s}");
    // The engine's own limit is 60 s; the catalog's longest clip is 969 frames at 16 fps.
    assert!(s.contains("--max-seconds 69"), "{s}");
    if fvstudio::mux::ffmpeg_path().is_some() {
        assert_eq!(a["status"], "COMPLETED", "{a}");
        assert_eq!(a["output"]["timings"]["denoise_s"].as_f64(), Some(0.5), "{a}");
    }
    let f = submit("fail", 1);
    assert_eq!(f["status"], "FAILED", "{f}");
    assert!(f.to_string().contains("CUDA out of memory (stand-in)"), "{f}");
    assert_eq!(lines("longlive.starts").len(), 1);
}

#[test]
fn an_ltx_image_to_video_job_goes_to_the_resident_engine_with_its_first_frame() {
    let dir = fvstudio::tempdir("serve-ltx-i2v");
    let mut env = env_map(&dir);
    fake_ltx(&dir, &mut env, false);
    let pod = Pod::start(env);
    let lines = |f: &str| {
        std::fs::read_to_string(dir.join("bin").join(f))
            .unwrap_or_default()
            .lines()
            .map(str::to_string)
            .collect::<Vec<_>>()
    };
    // A 1x1 PNG.
    let png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    let run = |body: Value| {
        let (code, s) = pod.call("POST", "/jobs", Some(body), true);
        assert_eq!(code, 202, "{s}");
        pod.wait(s["id"].as_str().unwrap())
    };
    let i2v = run(
        json!({"engine": "ltx", "model": "ltx25-rs", "task": "i2v", "prompt": "a fox turns its head", "seed": 5,
                         "inputs": {"first_image": {"b64": png, "mime": "image/png"}}}),
    );
    let t2v =
        run(json!({"engine": "ltx", "model": "ltx25-rs", "prompt": "an owl at night", "seed": 6}));
    let reqs: Vec<Value> = lines("ltx.requests")
        .iter()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(reqs.len(), 2, "{i2v} {t2v}");
    // The first frame travels as a path under the engine's --out-dir, and was there.
    let cond = reqs[0]["cond"]["path"].as_str().expect("a cond path");
    assert!(
        cond.contains("/in/first_image") && !cond.starts_with('/'),
        "{cond}"
    );
    assert_eq!(reqs[0]["cond_is_file"], true, "{}", reqs[0]);
    assert!(reqs[1].get("cond").is_none(), "{}", reqs[1]);
    // One process for both tasks, started with the encoder.
    let starts = lines("ltx.starts");
    assert_eq!(starts.len(), 1, "{starts:?}");
    assert!(starts[0].contains("--conditions"), "{}", starts[0]);
    // The task needs its image.
    let (code, e) = pod.call(
        "POST",
        "/jobs",
        Some(json!({"engine": "ltx", "model": "ltx25-rs", "task": "i2v", "prompt": "a fox"})),
        true,
    );
    assert!(
        code == 400 || pod.wait(e["id"].as_str().unwrap_or(""))["status"] == "FAILED",
        "{e}"
    );
}

#[test]
fn an_ltx_without_serve_is_still_one_generate_per_job() {
    let dir = fvstudio::tempdir("serve-ltx-cli");
    let mut env = env_map(&dir);
    fake_ltx(&dir, &mut env, true);
    let pod = Pod::start(env);
    let (code, w) = pod.call("POST", "/warm", Some(json!({"model": "ltx25-rs"})), true);
    assert_eq!(code, 202, "{w}");
    let done = wait_warm(&pod, "ltx25-rs");
    assert_eq!((done["state"].as_str(), done["weights_only"].as_bool()), (Some("ready"), Some(true)), "{done}");
    assert!(!dir.join("bin/ltx.starts").exists());
    let (_, h) = pod.call("GET", "/health", None, true);
    assert!(h["sidecars"]["ltx"].is_null(), "{h}");
}

fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port()
}

fn wait_warm(pod: &Pod, model: &str) -> Value {
    for _ in 0..400 {
        let (code, g) = pod.call("GET", &format!("/warm/{model}"), None, true);
        assert_eq!(code, 200, "{g}");
        if g["state"] != "loading" {
            return g;
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    panic!("{model} still loading");
}

#[test]
fn a_warm_up_starts_the_engine_so_the_first_job_finds_it_resident() {
    // An h3 model's warm-up used to stage its weights only: the page said "ready" and the first
    // segment then loaded the model itself (146 s on h3-plug4, 2026-12-12). On an idle pod the
    // warm-up now starts `h3 serve` at the recipe's defaults too.
    let dir = fvstudio::tempdir("serve-warm-h3");
    let mut env = env_map(&dir);
    fake_h3_volume(&dir, &mut env);
    env.insert("STUDIO_H3_PORT".into(), free_port().to_string());
    let pod = Pod::start(env);
    let starts = || std::fs::read_to_string(dir.join("bin/h3.starts")).unwrap_or_default().lines().map(str::to_string).collect::<Vec<_>>();

    let (code, w) = pod.call("POST", "/warm", Some(json!({"model": "h3-plug4"})), true);
    assert_eq!((code, w["state"].as_str()), (202, Some("loading")), "{w}");
    let done = wait_warm(&pod, "h3-plug4");
    assert_eq!(done["state"], "ready", "{done}");
    assert_eq!(done["weights_only"], false, "the engine was started: {done}");
    assert!(done["load_s"].as_f64().unwrap() > 0.0 && done["stage_s"].is_number(), "{done}");
    let s = starts();
    assert_eq!(s.len(), 1, "{s:?}");
    assert!(s[0].contains("--variant h3-plug4") && s[0].contains("h3-plug4.adaln.safetensors"), "{}", s[0]);
    let (_, h) = pod.call("GET", "/health", None, true);
    assert_eq!(h["sidecars"]["h3"]["alive"], true, "{h}");

    // Asked again, the warm-up holds while that engine is up: no second load.
    let (code, w) = pod.call("POST", "/warm", Some(json!({"model": "h3-plug4"})), true);
    assert_eq!((code, w["state"].as_str()), (200, Some("ready")), "{w}");
    assert_eq!(starts().len(), 1);

    // Another model of the engine takes the sidecar over; the first's warm-up no longer holds
    // and is run again when asked.
    let (code, w) = pod.call("POST", "/warm", Some(json!({"model": "h3-turbo4"})), true);
    assert_eq!(code, 202, "{w}");
    // One warm-up at a time: they share the disk and the GPU.
    let (code, busy) = pod.call("POST", "/warm", Some(json!({"model": "h3-plug4"})), true);
    assert_eq!(code, 409, "{busy}");
    assert!(busy["error"].as_str().unwrap().contains("h3-turbo4 is warming"), "{busy}");
    assert_eq!(wait_warm(&pod, "h3-turbo4")["weights_only"], false);
    assert_eq!(starts().len(), 2);
    assert!(starts()[1].contains("--variant h3-turbo4"));
    let (code, w) = pod.call("POST", "/warm", Some(json!({"model": "h3-plug4"})), true);
    assert_eq!((code, w["state"].as_str()), (202, Some("loading")), "{w}");
    assert_eq!(wait_warm(&pod, "h3-plug4")["state"], "ready");
    assert_eq!(starts().len(), 3);
}

#[test]
fn a_warm_up_is_refused_while_the_pod_works_on_another_model() {
    // A warm-up for the next model stopped the engine a running story was using (2026-12-12).
    // With a job running or queued, or a session open, on another model, the pod says what it
    // is busy with (409) and touches nothing; the same model's warm-up is still taken.
    let dir = fvstudio::tempdir("serve-warm-busy");
    let mut env = env_map(&dir);
    fake_h3_volume(&dir, &mut env);
    env.insert("STUDIO_H3_PORT".into(), free_port().to_string());
    let pod = Pod::start(env);
    // An open h3 segment stream on h3-plug4 (its first segment is a queued job).
    let (code, a) = pod.call(
        "POST",
        "/segments",
        Some(json!({"stream_id": "s1", "segment_index": 0, "model": "h3-plug4", "prompt": "a fox", "resolution": "480p", "aspect_ratio": "16:9"})),
        true,
    );
    assert_eq!(code, 202, "{a}");
    let (code, busy) = pod.call("POST", "/warm", Some(json!({"model": "h3-turbo4"})), true);
    assert_eq!(code, 409, "{busy}");
    let msg = busy["error"].as_str().unwrap();
    assert!(msg.contains("the pod is busy with") && msg.contains("on h3-plug4") && msg.contains("warming h3-turbo4"), "{msg}");
    assert!(busy["busy"].as_array().unwrap().iter().any(|b| b.as_str().unwrap().starts_with("segment stream s1")), "{busy}");
    assert_eq!(pod.call("GET", "/warm/h3-turbo4", None, true).0, 404, "nothing was started");
    // The model in use may be warmed: it disturbs nothing.
    let (code, w) = pod.call("POST", "/warm", Some(json!({"model": "h3-plug4"})), true);
    assert!(code == 202 || code == 200, "{code} {w}");
    wait_warm(&pod, "h3-plug4");
    // With the stream closed and its job over, the other model warms.
    pod.wait(a["job_id"].as_str().unwrap());
    assert_eq!(pod.call("DELETE", "/segments/streams/s1", None, true).0, 200);
    let (code, w) = pod.call("POST", "/warm", Some(json!({"model": "h3-turbo4"})), true);
    assert_eq!(code, 202, "{w}");
    assert_eq!(wait_warm(&pod, "h3-turbo4")["state"], "ready");
}

#[test]
fn the_boot_prewarms_the_models_it_is_given() {
    // STUDIO_PREWARM: the weights are staged (and the first model's engine started) before
    // anyone asks, one model after another; an unknown model is skipped.
    assert_eq!(fvstudio::serve::prewarm_list(Some(" h3-plug4, h3-turbo4 ,,h3-plug4 ")), ["h3-plug4", "h3-turbo4"]);
    assert!(fvstudio::serve::prewarm_list(None).is_empty());
    let dir = fvstudio::tempdir("serve-prewarm");
    let mut env = env_map(&dir);
    fake_h3_volume(&dir, &mut env);
    env.insert("STUDIO_H3_PORT".into(), free_port().to_string());
    env.insert("STUDIO_PREWARM".into(), "nope,h3-plug4".into());
    let pod = Pod::start(env);
    let t0 = Instant::now();
    loop {
        let (code, g) = pod.call("GET", "/warm/h3-plug4", None, true);
        if code == 200 && g["state"] == "ready" {
            assert_eq!(g["weights_only"], false, "{g}");
            break;
        }
        assert!(code == 404 || g["state"] == "loading", "{code} {g}");
        assert!(t0.elapsed() < Duration::from_secs(30), "the boot did not prewarm: {g}");
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(dir.join("stage/h3-base/transformer/x.safetensors").is_file(), "staged onto the disk");
    assert_eq!(pod.call("GET", "/warm/nope", None, true).0, 404);
}

#[test]
fn netcheck_reads_the_mapped_address_of_a_stun_reply() {
    // A local UDP "STUN server" answers one binding request with an XOR-MAPPED-ADDRESS.
    let srv = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
    let addr = srv.local_addr().unwrap();
    let th = std::thread::spawn(move || {
        let mut b = [0u8; 64];
        let (n, from) = srv.recv_from(&mut b).unwrap();
        assert_eq!(n, 20);
        let mut r = vec![1u8, 1, 0, 12];
        r.extend_from_slice(&b[4..20]);
        // attribute 0x0020, len 8: family 1, port 4242 ^ 0x2112, ip 203.0.113.9 ^ cookie
        let port = 4242u16 ^ 0x2112;
        r.extend_from_slice(&[0, 0x20, 0, 8, 0, 1, (port >> 8) as u8, port as u8, 203 ^ 0x21, 0 ^ 0x12, 113 ^ 0xA4, 9 ^ 0x42]);
        srv.send_to(&r, from).unwrap();
    });
    let v = fvstudio::serve::stun_binding(&addr.to_string(), std::time::Duration::from_secs(2));
    th.join().unwrap();
    assert_eq!(v["ok"], true, "{v}");
    assert_eq!(v["mapped"], "203.0.113.9:4242");
    // a server that never answers
    let silent = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
    let v = fvstudio::serve::stun_binding(&silent.local_addr().unwrap().to_string(), std::time::Duration::from_millis(300));
    assert_eq!(v["ok"], false, "{v}");
}

#[test]
fn an_ice_check_is_a_valid_authenticated_stun_request() {
    // A local "ICE-lite" peer: it checks the request's MESSAGE-INTEGRITY and FINGERPRINT the way a
    // real one does, and answers with a binding success only for a request that passes.
    use hmac::{Hmac, Mac};
    let srv = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
    let addr = srv.local_addr().unwrap();
    let key = b"uhdMcnfVNnZdQDxrWztShdnOXszJzxnQ".to_vec();
    let k2 = key.clone();
    let th = std::thread::spawn(move || {
        let mut b = [0u8; 512];
        let (n, from) = srv.recv_from(&mut b).unwrap();
        let m = &b[..n];
        assert_eq!(&m[4..8], &[0x21, 0x12, 0xA4, 0x42], "magic cookie");
        assert_eq!(u16::from_be_bytes([m[2], m[3]]) as usize, n - 20, "length covers every attribute");
        // walk the attributes
        let (mut i, mut mi_at, mut fp_at, mut username) = (20, 0, 0, String::new());
        while i + 4 <= n {
            let (t, l) = (u16::from_be_bytes([m[i], m[i + 1]]), u16::from_be_bytes([m[i + 2], m[i + 3]]) as usize);
            match t {
                0x0006 => username = String::from_utf8_lossy(&m[i + 4..i + 4 + l]).into_owned(),
                0x0008 => mi_at = i,
                0x8028 => fp_at = i,
                _ => {}
            }
            i += 4 + l + (4 - l % 4) % 4;
        }
        assert_eq!(username, "remoteufrag:localufrag");
        // MESSAGE-INTEGRITY: HMAC-SHA1 over the message up to it, length rewritten to end after it
        let mut covered = m[..mi_at].to_vec();
        let len = (mi_at - 20 + 24) as u16;
        covered[2..4].copy_from_slice(&len.to_be_bytes());
        let mut mac = <Hmac<sha1::Sha1> as Mac>::new_from_slice(&k2).unwrap();
        mac.update(&covered);
        assert_eq!(&m[mi_at + 4..mi_at + 24], &mac.finalize().into_bytes()[..], "message integrity");
        // FINGERPRINT: CRC-32 of the message up to it, length rewritten to end after it
        let mut covered = m[..fp_at].to_vec();
        covered[2..4].copy_from_slice(&((fp_at - 20 + 8) as u16).to_be_bytes());
        let mut crc = 0xFFFF_FFFFu32;
        for b in &covered {
            crc ^= *b as u32;
            for _ in 0..8 { crc = if crc & 1 != 0 { (crc >> 1) ^ 0xEDB8_8320 } else { crc >> 1 }; }
        }
        assert_eq!(u32::from_be_bytes([m[fp_at + 4], m[fp_at + 5], m[fp_at + 6], m[fp_at + 7]]), !crc ^ 0x5354_554E, "fingerprint");
        let mut r = vec![1u8, 1, 0, 0, 0x21, 0x12, 0xA4, 0x42];
        r.extend_from_slice(&m[8..20]);
        srv.send_to(&r, from).unwrap();
    });
    let v = fvstudio::serve::ice_check(&addr.to_string(), "remoteufrag:localufrag", &key, std::time::Duration::from_secs(2));
    th.join().unwrap();
    assert_eq!(v["reply"], true, "{v}");
    assert_eq!(v["meaning"], "binding success");
}

#[test]
fn serve_runs_segments_and_mirrors_their_mp4s_to_the_bucket() {
    let dir = fvstudio::tempdir("serve-segments");
    let fake = FakeFvServe::start(dir.join("fvfiles"), 2, 0.1, None);
    let mut env = env_map(&dir);
    env.insert("STUDIO_FV_FAKE".into(), "1".into());
    env.insert("STUDIO_FV_PORT".into(), fake.fake.port.to_string());
    let pod = Pod::start(env);

    assert_eq!(
        pod.call(
            "POST",
            "/segments",
            Some(json!({"stream_id": "s1", "model": "sfwan21-1.3b", "prompt": "x"})),
            true
        )
        .0,
        400
    );
    assert_eq!(pod.call("POST", "/segments", Some(json!({"stream_id": "bad id", "segment_index": 0, "model": "sfwan21-1.3b", "prompt": "x"})), true).0, 400);
    assert_eq!(
        pod.call(
            "POST",
            "/segments",
            Some(
                json!({"stream_id": "s1", "segment_index": 0, "model": "fasth3-v2", "prompt": "x"})
            ),
            true
        )
        .0,
        400
    );
    assert_eq!(pod.call("GET", "/segments/none", None, true).0, 404);
    assert_eq!(pod.call("GET", "/segments/streams/none", None, true).0, 404);

    // A segment takes resolution + ratio, and the pod drops a stream-only
    // field rather than letting fv-serve refuse the whole request.
    let (code, a) = pod.call("POST", "/segments", Some(json!({"stream_id": "s1", "segment_index": 0, "model": "sfwan21-1.3b", "prompt": "a harbour at night", "duration_sec": 6, "resolution": "480p", "aspect_ratio": "16:9", "autoplay": true})), true);
    assert_eq!(code, 202, "{a}");
    let id = a["id"].as_str().unwrap().to_string();
    assert_eq!(a["status"], "queued");
    assert_eq!(a["studio_model"], "sfwan21-1.3b");
    let sent = fake.state.lock().unwrap().requests.last().cloned().unwrap();
    assert_eq!(sent["model"], "sfwan21-1.3b");
    assert_eq!(sent["duration_sec"], 6);
    let (_, h) = pod.call("GET", "/health", None, true);
    assert_eq!(h["segment_streams"], json!(["s1"]));

    // The first poll finds it succeeded: the MP4 is mirrored to the bucket, fv-serve's URL kept beside it.
    let (code, g) = pod.call("GET", &format!("/segments/{id}"), None, true);
    assert_eq!(code, 200, "{g}");
    assert_eq!(g["status"], "succeeded");
    let url = g["video_url"].as_str().unwrap().to_string();
    assert!(
        g["fv_video_url"]
            .as_str()
            .unwrap()
            .starts_with("http://127.0.0.1:"),
        "{g}"
    );
    assert!(url.contains(&format!("segments/s1/0000-{id}.mp4")), "{url}");
    assert!(g.get("mirror_error").is_none(), "{g}");
    // A second poll answers the same mirrored URL without another upload.
    let (_, g2) = pod.call("GET", &format!("/segments/{id}"), None, true);
    assert_eq!(g2["video_url"], g["video_url"]);
    // The next segment of the stream stays on the same fv-serve; the session can be read and closed.
    let (code, b) = pod.call("POST", "/segments", Some(json!({"stream_id": "s1", "segment_index": 1, "model": "sfwan21-1.3b", "prompt": "mist rolls in", "duration_sec": 6})), true);
    assert_eq!(code, 202, "{b}");
    let (code, ses) = pod.call("GET", "/segments/streams/s1", None, true);
    assert_eq!(code, 200);
    assert_eq!(ses["segments"], 2);
    // A segment stream on a sibling model (the same process group) would
    // restart fv-serve under this session: refused, not started.
    let (code, conflict) = pod.call(
        "POST",
        "/segments",
        Some(
            json!({"stream_id": "s2", "segment_index": 0, "model": "longlive-1.3b", "prompt": "x"}),
        ),
        true,
    );
    assert_eq!(code, 409, "{conflict}");
    assert!(
        conflict["error"]
            .as_str()
            .unwrap()
            .contains("a segment stream is open on this pod (s1 on sfwan21-1.3b)"),
        "{conflict}"
    );
    assert_eq!(
        pod.call("DELETE", "/segments/streams/s1", None, true).0,
        204
    );
    let (_, h) = pod.call("GET", "/health", None, true);
    assert_eq!(h["segment_streams"], json!([]));
    assert_eq!(pod.call("GET", "/segments/streams/s1", None, true).0, 404);

    // A session fv-serve has forgotten (a segment that failed at the open,
    // or an idle close) must not hold the job queue: on a pod a failed
    // segment left every job waiting "for the live stream" (2026-11-21).
    let (code, _) = pod.call(
        "POST",
        "/segments",
        Some(
            json!({"stream_id": "s9", "segment_index": 0, "model": "sfwan21-1.3b", "prompt": "x"}),
        ),
        true,
    );
    assert_eq!(code, 202);
    fake.state.lock().unwrap().seg_sessions.remove("s9");
    let (_, h) = pod.call("GET", "/health", None, true);
    assert_eq!(h["segment_streams"], json!(["s9"]), "still registered here");
    let (_, sub) = pod.call("POST", "/jobs", Some(json!({"op": "info"})), true);
    let jid = sub["id"].as_str().unwrap().to_string();
    let t0 = std::time::Instant::now();
    loop {
        let (_, j) = pod.call("GET", &format!("/jobs/{jid}"), None, true);
        if j["status"] == "COMPLETED" {
            break;
        }
        assert!(
            t0.elapsed() < Duration::from_secs(30),
            "the job never ran: {j}"
        );
        std::thread::sleep(Duration::from_millis(100));
    }
    let (_, h) = pod.call("GET", "/health", None, true);
    assert_eq!(h["segment_streams"], json!([]), "pruned");
}

#[test]
fn h3_segments_chain_on_the_last_frame_through_the_job_queue() {
    let dir = fvstudio::tempdir("serve-h3-segments");
    let pod = Pod::start(env_map(&dir));
    let seg = |stream: &str, index: u64, extra: Value| {
        let mut b = json!({"stream_id": stream, "segment_index": index, "model": "h3-plug4", "prompt": "a fox in the snow", "resolution": "480p", "aspect_ratio": "16:9"});
        for (k, v) in extra.as_object().unwrap() {
            b[k] = v.clone();
        }
        pod.call("POST", "/segments", Some(b), true)
    };

    // A model that cannot do first-frame to video cannot chain; a later segment needs its stream.
    let (code, e) = pod.call(
        "POST",
        "/segments",
        Some(json!({"stream_id": "h0", "segment_index": 0, "model": "fasth3-v2", "prompt": "x"})),
        true,
    );
    assert_eq!(code, 400, "{e}");
    assert!(e["error"].as_str().unwrap().contains("cannot chain"), "{e}");
    let (code, e) = seg("h1", 1, json!({}));
    assert_eq!(code, 409, "{e}");
    assert!(e["error"].as_str().unwrap().contains("start the stream at segment 0"), "{e}");

    // Segment 0 is a job on the queue (here it fails: no h3 engine on this machine), shaped as a segment.
    let (code, a) = seg("h1", 0, json!({"duration_sec": 5, "seed": 7}));
    assert_eq!(code, 202, "{a}");
    assert_eq!(a["engine"], "h3");
    assert_eq!(a["continuity"], "none");
    assert_eq!(a["studio_model"], "h3-plug4");
    let id = a["id"].as_str().unwrap().to_string();
    let job = pod.wait(a["job_id"].as_str().unwrap());
    assert_eq!(job["status"], "FAILED", "{job}");
    // The job input: 832x480, the nearest of the model's frame choices (5 s = 120 frames -> 124).
    let (code, g) = pod.call("GET", &format!("/segments/{id}"), None, true);
    assert_eq!(code, 200, "{g}");
    assert_eq!(g["status"], "failed");
    assert!(g["error"].is_string() || g["error"].is_object(), "{g}");
    assert_eq!(g["planned_duration_sec"].as_f64().unwrap(), 124.0 / 24.0);

    // The next segment continues the last frame of a finished one: this one did not finish.
    let (code, e) = seg("h1", 1, json!({}));
    assert_eq!(code, 409, "{e}");
    assert!(e["error"].as_str().unwrap().contains("the segment before is failed"), "{e}");
    // A `reset` starts again from text; another model on the stream is refused.
    let (code, b) = seg("h1", 1, json!({"reset": true}));
    assert_eq!(code, 202, "{b}");
    assert_eq!(b["continuity"], "none");
    let (code, e) = pod.call(
        "POST",
        "/segments",
        Some(json!({"stream_id": "h1", "segment_index": 2, "model": "h3-turbo4", "prompt": "x"})),
        true,
    );
    assert_eq!(code, 409, "{e}");

    let (code, st) = pod.call("GET", "/segments/streams/h1", None, true);
    assert_eq!(code, 200, "{st}");
    assert_eq!(st["segments"], 1, "a reset starts the stream's chain again");
    assert_eq!(pod.call("DELETE", "/segments/streams/h1", None, true).0, 200);
    assert_eq!(pod.call("GET", "/segments/streams/h1", None, true).0, 404);
    assert_eq!(pod.call("GET", &format!("/segments/{id}"), None, true).0, 404);
}

#[test]
fn a_story_stream_plans_steers_and_survives_a_missing_prompt_model_and_failing_renders() {
    let dir = fvstudio::tempdir("serve-story");
    let pod = Pod::start(env_map(&dir));
    let world = json!({"premise": "A lighthouse keeper on a stormy island.", "style": "35mm film",
        "entities": [{"id": "mara", "kind": "character", "name": "Mara", "descriptor": "a wiry woman in a yellow coat"}]});
    let make = |extra: Value| {
        let mut b = json!({"title": "Harbor", "world": world.clone(),
            "generation": {"model": "h3-plug4", "lookahead": 2, "bufferSegments": 4, "maxSegments": 6, "segmentSeconds": 5}});
        for (k, v) in extra.as_object().unwrap() {
            b[k] = v.clone();
        }
        pod.call("POST", "/story", Some(b), true)
    };

    // Validation first: the model, the world, the limits.
    let (code, e) = make(json!({"generation": {"model": "fasth3-v2"}}));
    assert_eq!(code, 400, "{e}");
    assert!(e["error"].as_str().unwrap().contains("first-frame"), "{e}");
    let (code, _) = make(json!({"world": {"premise": ""}}));
    assert_eq!(code, 400);
    let (code, e) = make(json!({"generation": {"model": "h3-plug4", "lookahead": 9}}));
    assert_eq!(code, 400, "{e}");
    let (code, e) = make(json!({"generation": {"model": "h3-plug4", "continuity": "native"}}));
    assert_eq!(code, 400, "{e}");

    let (code, s) = make(json!({}));
    assert_eq!(code, 201, "{s}");
    let id = s["id"].as_str().unwrap().to_string();
    assert_eq!(s["mode"], "director");
    let code = s["steering"]["code"].as_str().unwrap();
    assert!(code.len() == 6 && code.chars().all(|c| "ABCDEFGHJKLMNPQRSTUVWXYZ23456789".contains(c)), "{code}");
    assert_eq!(s["generation"]["continuity"], "last_frame");
    assert_eq!(s["world"]["entities"].as_array().unwrap().len(), 1);

    // Steering: moderated and queued (an empty one is refused and reported).
    let (code, d) = pod.call("POST", &format!("/story/{id}/directions"), Some(json!({"text": "the storm breaks", "channel": "api"})), true);
    assert_eq!(code, 202, "{d}");
    assert_eq!(d["id"], "d1");
    let (code, _) = pod.call("POST", &format!("/story/{id}/directions"), Some(json!({"text": "  "})), true);
    assert_eq!(code, 400);
    let (code, _) = pod.call("POST", &format!("/story/{id}/directions"), Some(json!({"text": "x", "channel": "fax"})), true);
    assert_eq!(code, 400);

    // No prompt model and no engine on this machine: the stream still plans (the direction or the
    // premise becomes the prompt) and each render fails, reported per segment.
    let t0 = Instant::now();
    let seg = loop {
        let (code, v) = pod.call("GET", &format!("/story/{id}"), None, true);
        assert_eq!(code, 200, "{v}");
        if let Some(s) = v["segments"].as_array().and_then(|a| a.iter().find(|s| s["status"] == "failed")) {
            break s.clone();
        }
        assert!(t0.elapsed() < Duration::from_secs(60), "no segment failed: {v}");
        std::thread::sleep(Duration::from_millis(200));
    };
    assert_eq!(seg["expanded_by"], "fallback");
    assert!(seg["expand_error"].as_str().unwrap().contains("prompt model"), "{seg}");
    assert!(seg["prompt"].as_str().unwrap().contains("35mm film"));
    let (_, ev) = pod.call("GET", &format!("/story/{id}/events?since=0"), None, true);
    let kinds: Vec<&str> = ev["events"].as_array().unwrap().iter().map(|e| e["type"].as_str().unwrap()).collect();
    for k in ["stream.started", "direction.queued", "direction.accepted", "segment.expansion_failed", "segment.expanded", "segment.submitted", "segment.failed"] {
        assert!(kinds.contains(&k), "{k} in {kinds:?}");
    }
    let last = ev["last"].as_u64().unwrap();
    let (_, none) = pod.call("GET", &format!("/story/{id}/events?since={last}"), None, true);
    assert!(none["events"].as_array().unwrap().is_empty());

    let (code, a) = pod.call("POST", &format!("/story/{id}/ack"), Some(json!({"watched": 1})), true);
    assert_eq!(code, 200, "{a}");
    assert_eq!(pod.call("POST", &format!("/story/{id}/ack"), Some(json!({})), true).0, 400);
    let (code, list) = pod.call("GET", "/story", None, true);
    assert_eq!((code, list["streams"].as_array().unwrap().len()), (200, 1));
    assert_eq!(list["streams"][0]["code"].as_str().unwrap().len(), 6);

    // A prompt must pass the job validator (2000 characters): with the prompt model away and no direction,
    // the premise is the prompt, cut to the limit (the first re-run of a story on a pod failed every render
    // with "prompt is over 2000 characters" because H3's budget is 3200).
    // One session at a time: the first story ends before the next starts.
    assert_eq!(make(json!({"world": {"premise": "another", "style": ""}})).0, 409);
    assert_eq!(pod.call("DELETE", &format!("/story/{id}"), None, true).0, 200);
    let long = "A lighthouse keeper keeps the light on a stormy island. ".repeat(120);
    let (code, lp) = make(json!({"world": {"premise": long, "style": ""}}));
    assert_eq!(code, 201, "{lp}");
    let lid = lp["id"].as_str().unwrap().to_string();
    let t1 = Instant::now();
    let planned = loop {
        let (_, v) = pod.call("GET", &format!("/story/{lid}"), None, true);
        if let Some(s) = v["segments"].as_array().and_then(|a| a.first()) {
            break s.clone();
        }
        assert!(t1.elapsed() < Duration::from_secs(60), "nothing planned: {v}");
        std::thread::sleep(Duration::from_millis(100));
    };
    let n = planned["prompt"].as_str().unwrap().chars().count();
    assert!(n > 1500 && n <= 2000, "a prompt of {n} characters");
    pod.call("DELETE", &format!("/story/{lid}"), None, true);

    // Script mode: the beats are the directions, so steering is refused.
    let (code, sc) = make(json!({"script": [{"text": "Mara lights the lamp"}, {"text": "RAW", "upsample": false}], "onScriptEnd": "stop"}));
    assert_eq!(code, 201, "{sc}");
    assert_eq!(sc["mode"], "script");
    let sid = sc["id"].as_str().unwrap();
    let (code, e) = pod.call("POST", &format!("/story/{sid}/directions"), Some(json!({"text": "x"})), true);
    assert_eq!(code, 400, "{e}");
    assert!(e["error"].as_str().unwrap().contains("script"), "{e}");

    // Stopping removes the stream and its segments.
    let (code, v) = pod.call("DELETE", &format!("/story/{sid}"), None, true);
    assert_eq!(code, 200, "{v}");
    assert_eq!(v["state"], "stopped");
    assert_eq!(pod.call("GET", &format!("/story/{sid}"), None, true).0, 404);
    assert_eq!(pod.call("DELETE", &format!("/story/{sid}"), None, true).0, 404);
}

#[test]
fn a_story_on_a_fastvideo_model_renders_through_fv_serves_segment_session_and_closes_it() {
    let dir = fvstudio::tempdir("serve-story-fv");
    let fake = FakeFvServe::start(dir.join("fvfiles"), 2, 0.05, None);
    let mut env = env_map(&dir);
    env.insert("STUDIO_FV_FAKE".into(), "1".into());
    env.insert("STUDIO_FV_PORT".into(), fake.fake.port.to_string());
    let pod = Pod::start(env);
    // A long premise and no prompt model: the fallback prompt is the premise cut to what fv-serve takes (800).
    let world = json!({"premise": "A harbour at night, the rain on the stones. ".repeat(60), "style": "35mm film", "entities": []});

    // The continuity follows the engine: native for a fastvideo-rs model.
    let (code, e) = pod.call("POST", "/story", Some(json!({"world": world, "generation": {"model": "sfwan21-1.3b", "continuity": "last_frame"}})), true);
    assert_eq!(code, 400, "{e}");
    assert!(e["error"].as_str().unwrap().contains("native"), "{e}");
    let (code, s) = pod.call("POST", "/story", Some(json!({"world": world, "generation": {"model": "sfwan21-1.3b", "bufferSegments": 8, "maxSegments": 3, "lookahead": 3, "resolution": "480p", "aspectRatio": "16:9", "seed": 5}})), true);
    assert_eq!(code, 201, "{s}");
    assert_eq!(s["generation"]["continuity"], "native");
    let id = s["id"].as_str().unwrap().to_string();
    pod.call("POST", &format!("/story/{id}/directions"), Some(json!({"text": "the storm breaks"})), true);

    // No prompt model on this machine: the direction is the prompt; fv-serve renders each segment and
    // the pod mirrors the MP4s to the bucket.
    let t0 = Instant::now();
    let view = loop {
        let (_, v) = pod.call("GET", &format!("/story/{id}"), None, true);
        if v["segments"].as_array().map(|a| a.len() == 3 && a.iter().all(|s| s["status"] == "succeeded")).unwrap_or(false) {
            break v;
        }
        assert!(t0.elapsed() < Duration::from_secs(60), "the story did not finish: {v}");
        std::thread::sleep(Duration::from_millis(200));
    };
    for seg in view["segments"].as_array().unwrap() {
        assert!(seg["video_url"].as_str().unwrap().contains(&format!("segments/{id}/")), "{seg}");
    }
    assert_eq!(view["state"], "ended");
    // What fv-serve was asked: one session, the stream id of the story, native flags, the seed once.
    let sent: Vec<Value> = fake.state.lock().unwrap().requests.clone();
    assert_eq!(sent.len(), 3, "{sent:?}");
    assert!(sent.iter().all(|r| r["stream_id"] == json!(id)));
    assert!(sent.iter().all(|r| r["prompt"].as_str().unwrap().chars().count() <= 800), "fv-serve takes 800 characters: {:?}", sent.iter().map(|r| r["prompt"].as_str().unwrap().len()).collect::<Vec<_>>());
    assert_eq!(sent[0]["reset"], true);
    assert_eq!(sent[1]["reset"], false);
    // The direction (it raced the first plan) went into one segment, and only that one asked for a recache.
    let carriers: Vec<&Value> = sent.iter().filter(|r| r["prompt"].as_str().unwrap_or("").contains("the storm breaks")).collect();
    assert_eq!(carriers.len(), 1, "{sent:?}");
    assert_eq!(carriers[0]["recache"], true);
    assert_eq!(sent.iter().filter(|r| r["recache"] == true).count(), 1);
    assert_eq!(sent[0]["seed"], 5);
    assert!(sent[1].get("seed").is_none());
    // The session closed when the story ended (the lease is released).
    let t1 = Instant::now();
    while t1.elapsed() < Duration::from_secs(10) {
        let (_, h) = pod.call("GET", "/health", None, true);
        if h["segment_streams"] == json!([]) {
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    let (_, h) = pod.call("GET", "/health", None, true);
    assert_eq!(h["segment_streams"], json!([]), "{h}");

    // The story is in the bucket as a snapshot, and a new one resumes from it: the same world, rendering
    // from text, its ledger numbered on.
    let t2 = Instant::now();
    let snaps = loop {
        let (code, l) = pod.call("GET", "/story/snapshots", None, true);
        assert_eq!(code, 200, "{l}");
        if l["snapshots"].as_array().map(|a| a.iter().any(|s| s["id"] == json!(id) && s["state"] == "ended")).unwrap_or(false) {
            break l;
        }
        assert!(t2.elapsed() < Duration::from_secs(20), "no final snapshot: {l}");
        std::thread::sleep(Duration::from_millis(100));
    };
    assert_eq!(snaps["snapshots"][0]["model"], "sfwan21-1.3b");
    assert_eq!(snaps["snapshots"][0]["segments"], 3);
    let (code, e) = pod.call("POST", "/story", Some(json!({"resume": "story_nope"})), true);
    assert_eq!(code, 404, "{e}");
    let (code, r) = pod.call("POST", "/story", Some(json!({"resume": id})), true);
    assert_eq!(code, 201, "{r}");
    assert_eq!(r["resumedFrom"], json!(id));
    assert_eq!(r["generation"]["continuity"], "native");
    assert_eq!(r["world"]["style"], "35mm film");
    pod.call("DELETE", &format!("/story/{}", r["id"].as_str().unwrap()), None, true);
}
