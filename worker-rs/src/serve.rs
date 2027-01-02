//! `studio-worker serve`: the pod mode (docs/pod-mode.md §2). The job
//! pipeline of the serverless worker over HTTP on a persistent pod, every
//! sidecar kept resident, jobs one at a time on the pod's one GPU. Routes:
//!
//! | route | behaviour |
//! |---|---|
//! | `GET /health` | `{ok, uptime_s, busy, queued, jobs_done, pod}` |
//! | `GET /info` | `op: info` |
//! | `POST /jobs` | the job input (`{"input": …}` or the input itself) → 202 `{id, status}` |
//! | `GET /jobs/{id}` | RunPod's status shape: `output` is the last progress record while `IN_PROGRESS`, the result once `COMPLETED` |
//! | `POST /jobs/{id}/cancel` | queued → `CANCELLED`; running → the sidecars are stopped and the job ends `CANCELLED` |
//! | `GET /jobs` | the recent jobs, newest first (`prompt` cut to 200 characters, `stage`, `position` in the queue while queued) |
//! | `DELETE /jobs` | clears the queue: every queued job → `CANCELLED`; `?running=1` stops the running one too → `{cancelled, stopped}` |
//! | `POST /streams` | `{model, prompt, max_seconds?, seed?, resolution?, aspect_ratio?, output?}`: fv-serve's `POST /fv/v1/streams` on the model's process group (started when it is not up), `output` defaulting to Cloudflare Stream → the stream object (`playback.whep_url`) |
//! | `GET /streams`, `GET /streams/{id}`, `POST /streams/{id}/commands`, `DELETE /streams/{id}` | forwarded to that fv-serve |
//!
//! | `POST /segments` | `{stream_id, segment_index, model, prompt, duration_sec, …}`: fv-serve's `POST /fv/v1/segments` on the model's process group → 202 segment object |
//! | `GET /segments/{id}` | the segment; once `succeeded` its MP4 is mirrored from fv-serve to R2 and `video_url` is the presigned copy (`fv_video_url` keeps fv-serve's) |
//! | `GET /segments/streams/{stream_id}`, `DELETE …` | the segment stream's session, forwarded |
//!
//! A live stream or a segment stream holds the GPU: jobs wait in the queue
//! ("waiting for the live stream") until every one of the pod has ended.
//!
//! Bearer `STUDIO_SERVE_TOKEN` on every route (`STUDIO_SERVE_NO_AUTH=1` for
//! tests). `STUDIO_POD_HOURS` (default 4) is the wall-clock cap: at it the
//! pod terminates itself and the process exits, whatever the Studio does:
//! a RunPod pod through RunPod's REST API v2 (`RUNPOD_API_KEY` +
//! `RUNPOD_POD_ID`, the pod-scoped key RunPod injects), a Vast.ai box
//! through `DELETE /api/v0/instances/{CONTAINER_ID}/` with the
//! instance-scoped `CONTAINER_API_KEY` Vast injects (`STUDIO_PROVIDER`
//! names the provider; without it the one whose variables are set).
//!
//! A box whose provider exposes only an IP and port (Vast; Workers cannot
//! fetch bare IPs) runs with `STUDIO_TUNNEL=cloudflared`: a `cloudflared
//! tunnel --url` quick tunnel in front of this server, its
//! `https://*.trycloudflare.com` name announced to the Studio Worker
//! (`POST $STUDIO_API/api/pod/announce` with this pod's `STUDIO_SERVE_TOKEN`
//! as the bearer), restarted and re-announced if it dies.

use crate::now_s;
use crate::py::py_str;
use crate::worker::Worker;
use crate::{EnvMap, Log};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::io::Read;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;
use tiny_http::{Header, Method, Request, Response, Server};

pub const DEFAULT_BIND: &str = "0.0.0.0:8000";
const KEEP_JOBS: usize = 64;
const BODY_LIMIT: usize = 64 << 20;

/// Who rents the box: decides how it terminates itself at the cap.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Provider {
    Runpod,
    Vast,
    /// Neither provider's variables are set: the process exits and the box stays up.
    None,
}

impl Provider {
    pub fn name(self) -> &'static str {
        match self {
            Provider::Runpod => "runpod",
            Provider::Vast => "vast",
            Provider::None => "none",
        }
    }
}

#[derive(Clone, Debug)]
pub struct ServeConfig {
    pub bind: String,
    /// `None`: no auth (`STUDIO_SERVE_NO_AUTH=1`).
    pub token: Option<String>,
    pub pod_hours: f64,
    pub provider: Provider,
    pub runpod_api_key: Option<String>,
    pub runpod_pod_id: Option<String>,
    /// Vast's instance id and its instance-scoped key (`CONTAINER_ID`, `CONTAINER_API_KEY`).
    pub vast_instance_id: Option<String>,
    pub vast_api_key: Option<String>,
    /// `STUDIO_TUNNEL=cloudflared`: run a quick tunnel and announce its name.
    pub tunnel: bool,
    /// `STUDIO_API`: the Studio Worker's origin the tunnel name is announced to.
    pub api: Option<String>,
    /// `STUDIO_PREWARM`: models warmed as soon as the pod serves, in order.
    pub prewarm: Vec<String>,
}

impl ServeConfig {
    pub fn from_env(e: &EnvMap) -> Result<ServeConfig, String> {
        let get = |k: &str| {
            e.get(k)
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty())
        };
        let no_auth = get("STUDIO_SERVE_NO_AUTH")
            .map(|v| v == "1")
            .unwrap_or(false);
        let token = get("STUDIO_SERVE_TOKEN");
        if token.is_none() && !no_auth {
            return Err(
                "serve: STUDIO_SERVE_TOKEN is not set (STUDIO_SERVE_NO_AUTH=1 only for tests)"
                    .into(),
            );
        }
        let pod_hours = match get("STUDIO_POD_HOURS") {
            Some(v) => v
                .parse::<f64>()
                .map_err(|_| format!("serve: STUDIO_POD_HOURS={v:?} is not a number"))?,
            None => 4.0,
        };
        let runpod_api_key = get("RUNPOD_API_KEY");
        let runpod_pod_id = get("RUNPOD_POD_ID");
        let vast_instance_id = get("CONTAINER_ID");
        let vast_api_key = get("CONTAINER_API_KEY");
        let provider = match get("STUDIO_PROVIDER").as_deref() {
            Some("runpod") => Provider::Runpod,
            Some("vast") => Provider::Vast,
            Some(other) => {
                return Err(format!(
                    "serve: STUDIO_PROVIDER={other:?} is not runpod or vast"
                ))
            }
            None if runpod_pod_id.is_some() => Provider::Runpod,
            None if vast_instance_id.is_some() && vast_api_key.is_some() => Provider::Vast,
            None => Provider::None,
        };
        let tunnel = match get("STUDIO_TUNNEL").as_deref() {
            None | Some("") | Some("none") | Some("0") => false,
            Some("cloudflared") => true,
            Some(other) => {
                return Err(format!(
                    "serve: STUDIO_TUNNEL={other:?} is not cloudflared or none"
                ))
            }
        };
        let api = get("STUDIO_API").map(|a| a.trim_end_matches('/').to_string());
        if tunnel && api.is_none() {
            return Err("serve: STUDIO_TUNNEL needs STUDIO_API (the Studio Worker's origin to announce the tunnel to)".into());
        }
        if tunnel && token.is_none() {
            return Err("serve: STUDIO_TUNNEL needs STUDIO_SERVE_TOKEN (the announce's bearer)".into());
        }
        Ok(ServeConfig {
            bind: get("STUDIO_SERVE_BIND").unwrap_or_else(|| DEFAULT_BIND.into()),
            token: if no_auth { None } else { token },
            pod_hours,
            provider,
            runpod_api_key,
            runpod_pod_id,
            vast_instance_id,
            vast_api_key,
            tunnel,
            api,
            prewarm: prewarm_list(e.get("STUDIO_PREWARM").map(String::as_str)),
        })
    }

    /// The provider's own id for this box.
    pub fn box_id(&self) -> Option<&str> {
        match self.provider {
            Provider::Runpod => self.runpod_pod_id.as_deref(),
            Provider::Vast => self.vast_instance_id.as_deref(),
            Provider::None => None,
        }
    }
}

#[derive(Debug, Clone)]
struct JobRec {
    id: String,
    status: String,
    input: Value,
    progress: Option<Value>,
    output: Option<Value>,
    error: Option<Value>,
    submitted: f64,
    started: Option<f64>,
    finished: Option<f64>,
    cancel: bool,
}

impl JobRec {
    /// RunPod's `/status/{id}` shape, so the Studio Worker's normaliser is shared.
    fn status_json(&self) -> Value {
        let mut o = Map::new();
        o.insert("id".into(), json!(self.id));
        o.insert("status".into(), json!(self.status));
        match self.status.as_str() {
            "IN_PROGRESS" | "IN_QUEUE" => {
                if let Some(p) = &self.progress {
                    o.insert("output".into(), p.clone());
                }
            }
            _ => {
                if let Some(out) = &self.output {
                    o.insert("output".into(), out.clone());
                }
            }
        }
        if let Some(e) = &self.error {
            o.insert("error".into(), e.clone());
        }
        if let Some(s) = self.started {
            o.insert(
                "delayTime".into(),
                json!(((s - self.submitted) * 1000.0).round() as i64),
            );
            if let Some(f) = self.finished {
                o.insert(
                    "executionTime".into(),
                    json!(((f - s) * 1000.0).round() as i64),
                );
            }
        }
        Value::Object(o)
    }
}

/// An H3 segment stream: the model and seed it runs, and its segments' ids in order.
struct H3Stream {
    model: String,
    seed: u64,
    segs: Vec<String>,
}

/// One H3 segment: the job that renders it.
struct H3Seg {
    stream_id: String,
    index: u64,
    job_id: String,
    model: String,
    planned_s: f64,
    chained: bool,
}

/// A session as it was opened (`sessions`).
#[derive(Clone)]
struct Opened {
    at: f64,
    prompt: String,
    segments: Vec<Value>,
}

struct State {
    worker: Arc<Worker>,
    jobs: Mutex<HashMap<String, JobRec>>,
    order: Mutex<VecDeque<String>>,
    queue: Mutex<VecDeque<String>>,
    wake: Condvar,
    running: Mutex<Option<String>>,
    /// Live streams: id → (the fv-serve base they run on, their model id).
    live: Mutex<HashMap<String, (String, String)>>,
    /// The live writer being prepared for a model, and how that ended (`writer_ready`).
    writer: Mutex<Option<(String, WriterSlot)>>,
    /// Between fv-serve and the writer, where the Studio can write (`livewriter`).
    relay: Option<Arc<crate::livewriter::Relay>>,
    /// Segment streams: stream_id → (the fv-serve base, the model id); and
    /// the mirrored segments: segment id → the presigned R2 URL of its MP4.
    seg_streams: Mutex<HashMap<String, (String, String)>>,
    seg_urls: Mutex<HashMap<String, Value>>,
    /// H3 segments chained on the h3 engine (`h3seg`): stream_id → its state, segment id → its job.
    h3_streams: Mutex<HashMap<String, H3Stream>>,
    h3_segs: Mutex<HashMap<String, H3Seg>>,
    /// What the page needs to pick a session up again (`sessions`): id → when it was opened and
    /// with what, and the segments asked of a segment stream.
    opened: Mutex<HashMap<String, Opened>>,
    /// Story streams (`story.rs`): id → the stream, run by its own thread.
    stories: Mutex<HashMap<String, Arc<Mutex<crate::story::Story>>>>,
    /// `POST /warm`: model id → {state: loading | ready | failed, …}. Staging and loading a
    /// model takes minutes, RunPod's proxy cuts a request at 120 s: the Worker starts the
    /// warm-up here and polls it, then opens the stream or segment on a resident model.
    warming: Mutex<HashMap<String, Value>>,
    stop: AtomicBool,
    jobs_done: AtomicU64,
    started: f64,
    log: Log,
    cfg: ServeConfig,
    /// The quick tunnel's `https://*.trycloudflare.com` name once cloudflared printed it.
    tunnel_url: Mutex<Option<String>>,
}

impl State {
    fn job(&self, id: &str) -> Option<JobRec> {
        self.jobs.lock().unwrap().get(id).cloned()
    }

    fn patch(&self, id: &str, f: impl FnOnce(&mut JobRec)) {
        if let Some(j) = self.jobs.lock().unwrap().get_mut(id) {
            f(j);
        }
    }

    fn submit(&self, input: Value) -> String {
        let id = format!("{}-{}", random_hex(6), (now_s() * 1000.0) as u64);
        let rec = JobRec {
            id: id.clone(),
            status: "IN_QUEUE".into(),
            input,
            progress: None,
            output: None,
            error: None,
            submitted: now_s(),
            started: None,
            finished: None,
            cancel: false,
        };
        {
            let mut jobs = self.jobs.lock().unwrap();
            let mut order = self.order.lock().unwrap();
            jobs.insert(id.clone(), rec);
            order.push_back(id.clone());
            while order.len() > KEEP_JOBS {
                if let Some(old) = order.pop_front() {
                    let drop_it = jobs.get(&old).map(|j| j.finished.is_some()).unwrap_or(true);
                    if drop_it {
                        jobs.remove(&old);
                    } else {
                        order.push_front(old);
                        break;
                    }
                }
            }
        }
        self.queue.lock().unwrap().push_back(id.clone());
        self.wake.notify_one();
        id
    }

    /// The job thread: one job at a time, FIFO.
    fn run_jobs(self: &Arc<Self>) {
        loop {
            let next = {
                let mut q = self.queue.lock().unwrap();
                loop {
                    if self.stop.load(Ordering::SeqCst) {
                        return;
                    }
                    if let Some(id) = q.pop_front() {
                        break id;
                    }
                    q = self
                        .wake
                        .wait_timeout(q, Duration::from_millis(250))
                        .unwrap()
                        .0;
                }
            };
            let Some(rec) = self.job(&next) else { continue };
            if rec.status != "IN_QUEUE" {
                continue; // cancelled while queued
            }
            // A live stream holds the GPU: wait for it to end (or the job to be cancelled).
            let mut waited = false;
            let mut ticks: u64 = 0;
            while {
                // A session fv-serve no longer knows (its segment failed at
                // the open, or it closed on idle) must not hold the queue:
                // a failed segment probe blocked every job on a pod
                // (2026-11-21). Checked on entry and then every ~5 s.
                if ticks % 10 == 0 {
                    self.prune_sessions();
                }
                ticks += 1;
                !self.live.lock().unwrap().is_empty()
                    || !self.seg_streams.lock().unwrap().is_empty()
            } && !self.stop.load(Ordering::SeqCst)
            {
                if self
                    .job(&next)
                    .map(|j| j.status != "IN_QUEUE")
                    .unwrap_or(true)
                {
                    break;
                }
                if !waited {
                    self.patch(&next, |j| j.progress = Some(json!({"stage": "queued", "detail": "waiting for the live stream", "elapsed_s": 0})));
                    waited = true;
                }
                std::thread::sleep(Duration::from_millis(500));
            }
            if self
                .job(&next)
                .map(|j| j.status != "IN_QUEUE")
                .unwrap_or(true)
            {
                continue;
            }
            let t0 = now_s();
            self.patch(&next, |j| {
                j.status = "IN_PROGRESS".into();
                j.started = Some(t0);
            });
            *self.running.lock().unwrap() = Some(next.clone());
            let job = json!({"id": next, "input": rec.input});
            let me = Arc::clone(self);
            let id = next.clone();
            let progress = move |p: &Value| {
                me.patch(&id, |j| j.progress = Some(p.clone()));
            };
            let out = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                self.worker.handle(&job, Some(&progress))
            }));
            let now = now_s();
            self.jobs_done.fetch_add(1, Ordering::SeqCst);
            *self.running.lock().unwrap() = None;
            self.patch(&next, |j| {
                j.finished = Some(now);
                match out {
                    Ok(Value::Object(o)) => {
                        let err = o.get("error").filter(|e| crate::py::truthy(e)).cloned();
                        if j.cancel {
                            j.status = "CANCELLED".into();
                        } else if let Some(e) = err {
                            j.status = "FAILED".into();
                            j.error = Some(match o.get("where").and_then(|w| w.as_str()) {
                                Some(w) => json!(format!("{} ({w})", py_str(&e))),
                                None => e,
                            });
                        } else {
                            j.status = "COMPLETED".into();
                        }
                        j.output = Some(Value::Object(o));
                    }
                    Ok(v) => {
                        j.status = if j.cancel {
                            "CANCELLED".into()
                        } else {
                            "COMPLETED".into()
                        };
                        j.output = Some(v);
                    }
                    Err(_) => {
                        j.status = if j.cancel {
                            "CANCELLED".into()
                        } else {
                            "FAILED".into()
                        };
                        j.error = Some(json!("the worker panicked on this job"));
                    }
                }
            });
            if let Some(r) = self.job(&next) {
                (self.log)(&format!(
                    "serve: job {next} {} in {:.1} s",
                    r.status,
                    now - t0
                ));
            }
        }
    }

    fn cancel(&self, id: &str) -> Option<Value> {
        let rec = self.job(id)?;
        match rec.status.as_str() {
            "IN_QUEUE" => {
                self.queue.lock().unwrap().retain(|q| q != id);
                self.patch(id, |j| {
                    j.status = "CANCELLED".into();
                    j.finished = Some(now_s());
                    j.cancel = true;
                });
            }
            "IN_PROGRESS" => {
                self.patch(id, |j| j.cancel = true);
                // The running job dies with its engine; the job thread marks it CANCELLED.
                self.worker.sidecars.stop_all();
            }
            _ => {}
        }
        Some(
            json!({"id": id, "status": self.job(id).map(|j| j.status).unwrap_or_else(|| "CANCELLED".into())}),
        )
    }

    /// Forgets the live and segment sessions fv-serve no longer has (404 on
    /// its own route): they would otherwise hold the job queue for the rest
    /// of the pod's life. Only sessions whose fv-serve answers are dropped;
    /// a transport error leaves the session alone.
    fn prune_sessions(&self) {
        let live: Vec<(String, String)> = self
            .live
            .lock()
            .unwrap()
            .iter()
            .map(|(id, (b, _))| (id.clone(), b.clone()))
            .collect();
        for (id, base) in live {
            if crate::dirstream::gone(&base, &id, |m, u| forward(m, u, None)) {
                self.live.lock().unwrap().remove(&id);
                (self.log)(&format!("serve: live stream {id} is gone from fv-serve"));
            }
        }
        let segs: Vec<(String, String)> = self
            .seg_streams
            .lock()
            .unwrap()
            .iter()
            .map(|(id, (b, _))| (id.clone(), b.clone()))
            .collect();
        for (id, base) in segs {
            if forward("GET", &format!("{base}/fv/v1/segments/streams/{id}"), None).0 == 404 {
                self.seg_streams.lock().unwrap().remove(&id);
                (self.log)(&format!("serve: segment stream {id} is gone from fv-serve"));
            }
        }
    }

    fn health(&self) -> Value {
        json!({
            "ok": true,
            "mode": "pod",
            "uptime_s": crate::py::round_to(now_s() - self.started, 1),
            "busy": self.running.lock().unwrap().is_some(),
            "running": self.running.lock().unwrap().clone(),
            "queued": self.queue.lock().unwrap().len(),
            "jobs_done": self.jobs_done.load(Ordering::SeqCst),
            "pod": self.cfg.box_id(),
            "provider": self.cfg.provider.name(),
            "tunnel": self.tunnel_url.lock().unwrap().clone(),
            "pod_hours": self.cfg.pod_hours,
            "streams": self.live.lock().unwrap().keys().cloned().collect::<Vec<_>>(),
            "segment_streams": self.seg_streams.lock().unwrap().keys().cloned().collect::<Vec<_>>(),
            "image": self.worker.cfg.image,
            "engine_slots": self.worker.sidecars.max_slots,
            "sidecars": self.worker.sidecars.resident(),
            "warming": self.warming_phases(),
            "download": if self.worker.weights.downloading() { self.worker.weights.download_snapshot().unwrap_or(Value::Null) } else { Value::Null },
        })
    }

    /// The warm-ups in flight: model id → phase (`downloading` while an R2 fetch runs,
    /// else the engine's stage: `staging` | `loading`).
    fn warming_phases(&self) -> Value {
        let downloading = self.worker.weights.downloading();
        let w = self.warming.lock().unwrap();
        Value::Object(
            w.iter()
                .filter(|(_, v)| v["state"] == "loading")
                .map(|(id, v)| (id.clone(), json!(Self::phase_of(v, downloading))))
                .collect(),
        )
    }

    fn phase_of(v: &Value, downloading: bool) -> &'static str {
        if downloading {
            "downloading"
        } else {
            match v["progress"]["stage"].as_str() {
                Some("staging") => "staging",
                _ => "loading",
            }
        }
    }

    /// A warm-up entry as `GET /warm/<model>` reports it: while loading, its `phase` and the
    /// R2 fetch's progress (`download`: files / bytes done, rate, eta) the page shows.
    fn warm_view(&self, mut v: Value) -> Value {
        if v["state"] == "loading" {
            let downloading = self.worker.weights.downloading();
            v["phase"] = json!(Self::phase_of(&v, downloading));
            v["download"] = if downloading { self.worker.weights.download_snapshot().unwrap_or(Value::Null) } else { Value::Null };
        }
        v
    }

    /// `GET /jobs`: every job the pod keeps, newest first, with what the queue page shows (the
    /// prompt cut to 200 characters, the stage, the place in the queue: 1 runs next).
    fn recent(&self) -> Value {
        let queue: Vec<String> = self.queue.lock().unwrap().iter().cloned().collect();
        let jobs = self.jobs.lock().unwrap();
        let order = self.order.lock().unwrap();
        Value::Array(order.iter().rev().filter_map(|id| jobs.get(id)).map(|j| {
            let prompt = j.input.get("prompt").and_then(|p| p.as_str()).map(|p| p.chars().take(200).collect::<String>());
            let position = queue.iter().position(|q| q == &j.id).map(|i| i + 1);
            json!({"id": j.id, "status": j.status, "submitted": j.submitted, "started": j.started, "finished": j.finished,
                   "model": j.input.get("model"), "engine": j.input.get("engine"), "op": j.input.get("op"),
                   "task": j.input.get("task"), "prompt": prompt, "position": position,
                   "stage": j.progress.as_ref().and_then(|p| p.get("stage")).cloned()})
        }).collect())
    }

    /// `DELETE /jobs`: every queued job is `CANCELLED`; with `running` the running one is
    /// stopped too (its sidecars, as `POST /jobs/{id}/cancel` does). Answers the ids.
    fn clear(&self, running: bool) -> Value {
        // The queue and the job the thread has taken but holds for a live stream (still
        // `IN_QUEUE`, no longer in the queue): every `IN_QUEUE` record, in submission order.
        self.queue.lock().unwrap().clear();
        let now = now_s();
        let mut cancelled = Vec::new();
        {
            let mut jobs = self.jobs.lock().unwrap();
            let order = self.order.lock().unwrap();
            for id in order.iter() {
                if let Some(j) = jobs.get_mut(id) {
                    if j.status == "IN_QUEUE" {
                        j.status = "CANCELLED".into();
                        j.finished = Some(now);
                        j.cancel = true;
                        cancelled.push(id.clone());
                    }
                }
            }
        }
        let mut stopped = Vec::new();
        if running {
            let current = self.running.lock().unwrap().clone();
            if let Some(id) = current {
                if self.cancel(&id).is_some() {
                    stopped.push(id);
                }
            }
        }
        (self.log)(&format!(
            "serve: queue cleared ({} queued cancelled{})",
            cancelled.len(),
            if stopped.is_empty() { String::new() } else { format!(", running {} stopped", stopped[0]) }
        ));
        json!({"cancelled": cancelled, "stopped": stopped})
    }
}

fn random_hex(n: usize) -> String {
    let mut buf = vec![0u8; n];
    let mut seed = (now_s().to_bits()) ^ (std::process::id() as u64).rotate_left(32);
    for b in buf.iter_mut() {
        // xorshift64*: cheap, not secret (job ids are not secrets; the pod token is).
        seed ^= seed >> 12;
        seed ^= seed << 25;
        seed ^= seed >> 27;
        *b = (seed.wrapping_mul(0x2545F4914F6CDD1D) >> 56) as u8;
    }
    hex::encode(buf)
}

fn constant_time_eq(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    let mut diff = a.len() ^ b.len();
    let n = a.len().max(b.len()).max(1);
    for i in 0..n {
        diff |= (*a.get(i % a.len().max(1)).unwrap_or(&0)
            ^ *b.get(i % b.len().max(1)).unwrap_or(&0)) as usize;
    }
    diff == 0
}

fn header(name: &str, value: &str) -> Header {
    Header::from_bytes(name.as_bytes(), value.as_bytes()).expect("header")
}

fn reply(req: Request, status: u16, body: &Value) {
    let text = serde_json::to_string(body).unwrap_or_default();
    let r = Response::from_string(text)
        .with_status_code(status)
        .with_header(header("Content-Type", "application/json; charset=utf-8"))
        .with_header(header("Cache-Control", "no-store"));
    let _ = req.respond(r);
}

fn authorized(cfg: &ServeConfig, req: &Request) -> bool {
    let Some(want) = &cfg.token else { return true };
    let given = req
        .headers()
        .iter()
        .find(|h| h.field.equiv("Authorization"))
        .map(|h| h.value.as_str().to_string())
        .unwrap_or_default();
    let given = given
        .strip_prefix("Bearer ")
        .or_else(|| given.strip_prefix("bearer "))
        .unwrap_or("")
        .trim();
    !given.is_empty() && constant_time_eq(given, want)
}

fn read_body(req: &mut Request) -> Result<Value, String> {
    let len = req.body_length().unwrap_or(0);
    if len > BODY_LIMIT {
        return Err(format!("the body is over {BODY_LIMIT} bytes"));
    }
    let mut buf = Vec::with_capacity(len.min(BODY_LIMIT));
    req.as_reader()
        .take(BODY_LIMIT as u64 + 1)
        .read_to_end(&mut buf)
        .map_err(|e| format!("read: {e}"))?;
    if buf.len() > BODY_LIMIT {
        return Err(format!("the body is over {BODY_LIMIT} bytes"));
    }
    if buf.is_empty() {
        return Ok(Value::Null);
    }
    serde_json::from_slice(&buf).map_err(|e| format!("the body is not valid JSON: {e}"))
}

/// A forwarded fv-serve call: its status and JSON (an unreachable fv-serve
/// is a 502 with the reason).
fn forward(method: &str, url: &str, body: Option<&Value>) -> (u16, Value) {
    let mut r = ureq::request(method, url).timeout(Duration::from_secs(120));
    if body.is_some() {
        r = r.set("Content-Type", "application/json");
    }
    let resp = match body {
        Some(b) => r.send_string(&b.to_string()),
        None => r.call(),
    };
    let parse = |resp: ureq::Response| -> (u16, Value) {
        let code = resp.status();
        let text = resp.into_string().unwrap_or_default();
        let v = serde_json::from_str(&text).unwrap_or_else(|_| {
            if text.is_empty() {
                json!({})
            } else {
                json!({"raw": text})
            }
        });
        (code, v)
    };
    match resp {
        Ok(ok) => parse(ok),
        Err(ureq::Error::Status(_, resp)) => parse(resp),
        Err(e) => (502, json!({"error": format!("fv-serve: {e}")})),
    }
}

/// A live stream's canvas on the grid the engine generates on. fv-serve pads and crops a job, a
/// segment and a story clip to its model's side multiple, but takes a stream's canvas as it is: on
/// a two-stage LTX model (multiples of 64) an 832x480 stream had every clip refused and showed
/// nothing until its first-frame timeout (2026-12-30). Sides round up, as fv-serve's padding does.
fn stream_canvas(family: &str, w: u64, h: u64) -> (u64, u64) {
    let m = if family.to_ascii_lowercase().contains("ltx") { 64 } else { 32 };
    (w.div_ceil(m) * m, h.div_ceil(m) * m)
}

const TERMINAL_STREAM: [&str; 4] = ["closed", "ended", "failed", "stopped"];

/// The live streams (docs/pod-mode.md §2, phase 2): `POST /streams` opens
/// one on the model's fv-serve; the rest is forwarded by id.
fn handle_streams(state: &Arc<State>, mut req: Request, method: Method, path: &str) {
    if method == Method::Post && path == "/streams" {
        let body = match read_body(&mut req) {
            Ok(b) if b.is_object() => b,
            Ok(_) => {
                return reply(
                    req,
                    400,
                    &json!({"error": "the body must be a JSON object"}),
                )
            }
            Err(e) => return reply(req, 400, &json!({"error": e})),
        };
        let model_id = body.get("model").map(py_str).unwrap_or_default();
        let prompt = body.get("prompt").map(py_str).unwrap_or_default();
        if model_id.is_empty() || prompt.trim().is_empty() {
            return reply(req, 400, &json!({"error": "model and prompt are required"}));
        }
        let Some(model) = state.worker.catalog.model("fastvideo", &model_id).cloned() else {
            return reply(
                req,
                400,
                &json!({"error": format!("unknown fastvideo model {}", crate::py::py_str_repr(&model_id))}),
            );
        };
        let variant = model.recipe.get("variant").map(py_str).unwrap_or_default();
        if let Some(c) = session_open(state, |_| false) {
            return reply(req, 409, &c);
        }
        let (base, load_s) = match state.worker.fastvideo_serve(&model.id, None) {
            Ok(v) => v,
            Err(e) => return reply(req, 503, &e.to_output()),
        };
        match open_director(state, &model, &variant, &base, &body) {
            Ok(None) => {} // an fv-serve without director sessions: a plain stream, below
            Ok(Some((code, mut v))) => {
                if let Some(id) = v.get("id").and_then(Value::as_str).filter(|_| code == 201) {
                    state
                        .live
                        .lock()
                        .unwrap()
                        .insert(id.to_string(), (base.clone(), model.id.clone()));
                    state.note_opened(id, &prompt);
                    (state.log)(&format!("serve: live {id} on {} ({model_id})", model.id));
                    v["studio_model"] = json!(model.id);
                    v["load_s"] = json!(crate::py::round_to(load_s, 1));
                }
                return reply(req, code, &v);
            }
            Err(e) => return reply(req, 503, &e.to_output()),
        }
        let mut out = Map::new();
        out.insert("model".into(), json!(variant));
        out.insert("prompt".into(), json!(prompt));
        out.insert(
            "output".into(),
            body.get("output")
                .cloned()
                .unwrap_or_else(|| json!({"kind": "cloudflare"})),
        );
        // fv-serve's StreamBody, which denies unknown fields: a canvas is
        // `width` / `height` here, not the `resolution` / `aspect_ratio` of
        // jobs and segments (2026-11-21: the page sent those and every
        // stream answered 400 `unknown field`). Anything else the caller
        // sends is dropped, so an older page still opens a stream.
        for k in [
            "width",
            "height",
            "fps",
            "seed",
            "max_seconds",
            "audio",
            "continuity",
            "autoplay",
            "clips",
        ] {
            if let Some(v) = body.get(k) {
                out.insert(k.into(), v.clone());
            }
        }
        if let (Some(w), Some(h)) = (
            out.get("width").and_then(Value::as_u64),
            out.get("height").and_then(Value::as_u64),
        ) {
            let (w, h) = stream_canvas(&model.family, w, h);
            out.insert("width".into(), json!(w));
            out.insert("height".into(), json!(h));
        }
        let (code, mut v) = forward(
            "POST",
            &format!("{base}/fv/v1/streams"),
            Some(&Value::Object(out)),
        );
        if (200..300).contains(&code) {
            if let Some(id) = v.get("id").and_then(|i| i.as_str()) {
                state
                    .live
                    .lock()
                    .unwrap()
                    .insert(id.to_string(), (base.clone(), model.id.clone()));
                state.note_opened(id, &prompt);
                (state.log)(&format!("serve: stream {id} on {} ({model_id})", model.id));
            }
            if let Value::Object(o) = &mut v {
                o.insert("studio_model".into(), json!(model.id));
                o.insert("load_s".into(), json!(crate::py::round_to(load_s, 1)));
            }
        }
        return reply(req, code, &v);
    }
    if method == Method::Get && path == "/streams" {
        let live = state.live.lock().unwrap().clone();
        let bases: HashSet<String> = live.values().map(|(b, _)| b.clone()).collect();
        let mut all = Vec::new();
        for b in bases {
            all.extend(crate::dirstream::list(&b, |m, u| forward(m, u, None)));
            let (code, v) = forward("GET", &format!("{b}/fv/v1/streams"), None);
            if (200..300).contains(&code) {
                if let Some(a) = v.get("data").and_then(|d| d.as_array()) {
                    all.extend(a.iter().cloned());
                } else if let Some(a) = v.as_array() {
                    all.extend(a.iter().cloned());
                }
            }
        }
        return reply(
            req,
            200,
            &json!({"data": all, "live": live.keys().cloned().collect::<Vec<_>>()}),
        );
    }
    let rest = path.strip_prefix("/streams/").unwrap_or("");
    let (id, action) = match rest.split_once('/') {
        Some((id, a)) => (id, Some(a)),
        None => (rest, None),
    };
    if id.is_empty()
        || !id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return reply(req, 404, &json!({"error": "no such stream"}));
    }
    let Some(base) = state.live.lock().unwrap().get(id).map(|(b, _)| b.clone()) else {
        return reply(req, 404, &json!({"error": "no such stream on this pod"}));
    };
    match (method, action) {
        (Method::Get, None) => {
            let (code, mut v) = forward("GET", &crate::dirstream::url(&base, id), None);
            if code == 200 && crate::dirstream::is(id) {
                v = crate::dirstream::view(&v);
                v["writer"] = json!(state.relay.as_ref().and_then(|r| r.last()));
            }
            let st = v
                .get("status")
                .and_then(|s| s.get("state"))
                .and_then(|s| s.as_str())
                .unwrap_or("");
            if code == 404 || TERMINAL_STREAM.contains(&st) {
                state.live.lock().unwrap().remove(id);
            }
            reply(req, code, &v)
        }
        (Method::Post, Some("commands")) => {
            let body = match read_body(&mut req) {
                Ok(b) => b,
                Err(e) => return reply(req, 400, &json!({"error": e})),
            };
            if crate::dirstream::is(id) {
                let msg = match crate::dirstream::message(&body) {
                    Ok(m) => m,
                    Err(e) => return reply(req, 400, &json!({"error": e})),
                };
                let url = format!("{}/messages", crate::dirstream::url(&base, id));
                let (code, v) = forward("POST", &url, Some(&msg));
                let v = if code == 200 { json!({"reply": v["answer"]}) } else { v };
                return reply(req, code, &v);
            }
            let (code, v) = forward(
                "POST",
                &format!("{base}/fv/v1/streams/{id}/commands"),
                Some(&body),
            );
            reply(req, code, &v)
        }
        (Method::Delete, None) => {
            let (code, v) = forward("DELETE", &crate::dirstream::url(&base, id), None);
            if stopped(code) {
                state.live.lock().unwrap().remove(id);
            }
            reply(req, if code == 502 { 200 } else { code }, &v)
        }
        _ => reply(req, 405, &json!({"error": "method not allowed"})),
    }
}

type WriterSlot = Arc<Mutex<Option<Result<(), String>>>>;

/// How long `POST /streams` waits for the writer before it answers 202: under the 120 s at which
/// RunPod's proxy cuts a request.
fn writer_wait(state: &State) -> Duration {
    let set = state.worker.env.get("STUDIO_WRITER_WAIT_MS");
    Duration::from_millis(set.and_then(|v| v.trim().parse().ok()).unwrap_or(60_000).min(100_000))
}

/// llama-server up beside the model's fv-serve, prepared on a thread: its first start fetches the
/// weights. `None`: not yet, ask again (the thread goes on, one at a time).
fn writer_ready(state: &Arc<State>, model: &str, wait: Duration) -> Option<Result<(), String>> {
    let slot = {
        let mut w = state.writer.lock().unwrap();
        match w.as_ref().filter(|(m, _)| m == model) {
            Some((_, slot)) => slot.clone(),
            None => {
                let slot = WriterSlot::default();
                *w = Some((model.to_string(), slot.clone()));
                let (st, m, out) = (state.clone(), model.to_string(), slot.clone());
                std::thread::spawn(move || {
                    let r = st
                        .worker
                        .ensure_llama(None)
                        .map_err(|e| format!("{e:#}"))
                        // Starting it can have taken fv-serve's memory: up again, which
                        // costs nothing when it is.
                        .and_then(|_| {
                            st.worker
                                .fastvideo_serve(&m, None)
                                .map_err(|e| e.message.clone())
                        })
                        .and_then(|_| {
                            let up = st.worker.sidecars.get(crate::upsampler::ENGINE);
                            match up.is_some_and(|s| s.alive()) {
                                true => Ok(()),
                                false => Err(format!("no GPU memory for it beside {m}")),
                            }
                        });
                    *out.lock().unwrap() = Some(r);
                });
                slot
            }
        }
    };
    let t0 = std::time::Instant::now();
    loop {
        let done = slot.lock().unwrap().clone();
        if let Some(r) = done {
            // The next stream looks again: the sidecar may have been stopped meanwhile.
            state.writer.lock().unwrap().take();
            return Some(r);
        }
        if t0.elapsed() >= wait {
            return None;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// Opens a live stream as a director session: the writer (llama-server) up, then the session.
/// `None`: this fv-serve has no director sessions. Without the writer the stream still runs, on
/// the prompts as written, and says why (`writer_error`). Where the Studio writes, llama-server
/// is only its stand-in: the stream is written without it.
fn open_director(
    state: &Arc<State>,
    model: &crate::catalog::Model,
    variant: &str,
    base: &str,
    body: &Value,
) -> crate::errors::JobResult<Option<(u16, Value)>> {
    if !crate::dirstream::served(base, |m, u| forward(m, u, None)) {
        return Ok(None);
    }
    let mut upsample = body.get("upsample").and_then(Value::as_bool).unwrap_or(true);
    let mut writer_error = None;
    let hosted = state.relay.as_ref().filter(|_| crate::livewriter::wants_hosted(model));
    if upsample {
        match writer_ready(state, &model.id, writer_wait(state)) {
            None => {
                return Ok(Some((
                    202,
                    json!({"state": "loading", "phase": "writer", "model": model.id}),
                )))
            }
            Some(Ok(())) => {}
            Some(Err(e)) if hosted.is_some() => {
                (state.log)(&format!("serve: the Studio's live writer has no stand-in: {e}"));
            }
            Some(Err(e)) => {
                (state.log)(&format!("serve: live without the writer: {e}"));
                upsample = false;
                writer_error = Some(e);
            }
        }
    }
    if let Some(r) = &state.relay {
        r.prefer_hosted(hosted.is_some());
    }
    let (out, note) = crate::dirstream::open_body(variant, body, upsample);
    let (code, v) = forward("POST", &crate::dirstream::root(base), Some(&out));
    if code != 201 {
        return Ok(Some((code, v)));
    }
    let mut v = crate::dirstream::view(&v);
    v["writer_error"] = json!(writer_error);
    v["note"] = json!(note);
    Ok(Some((code, v)))
}

/// `POST /segments` for a fastvideo-rs model, without the HTTP: fv-serve's answer (status, body).
/// The story engine renders through it too.
fn fv_segment_create(
    state: &Arc<State>,
    body: &Value,
    model: &crate::catalog::Model,
    stream_id: &str,
) -> (u16, Value) {
    let variant = model.recipe.get("variant").map(py_str).unwrap_or_default();
    // A stream keeps the fv-serve it opened on.
    let known = state
        .seg_streams
        .lock()
        .unwrap()
        .get(stream_id)
        .map(|(b, _)| b.clone());
    let (base, load_s) = match known {
        Some(b) => (b, 0.0),
        None => {
            if let Some(c) = session_open(state, |s| s["id"] == stream_id) {
                return (409, c);
            }
            match state.worker.fastvideo_serve(&model.id, None) {
                Ok(v) => v,
                Err(e) => return (503, e.to_output()),
            }
        }
    };
    // fv-serve's SegmentRequest, which denies unknown fields too (this
    // path used to forward the body as it came).
    let mut out = Map::new();
    out.insert("model".into(), json!(variant));
    for k in [
        "stream_id",
        "segment_index",
        "prompt",
        "duration_sec",
        "resolution",
        "aspect_ratio",
        "seed",
        "recache",
        "reset",
        "reference_image_urls",
        "end_image_url",
        "context",
        "callback_url",
        "extra",
    ] {
        if let Some(v) = body.get(k) {
            out.insert(k.into(), v.clone());
        }
    }
    let (code, mut v) = forward(
        "POST",
        &format!("{base}/fv/v1/segments"),
        Some(&Value::Object(out)),
    );
    if (200..300).contains(&code) {
        state
            .seg_streams
            .lock()
            .unwrap()
            .insert(stream_id.to_string(), (base.clone(), model.id.clone()));
        if let Value::Object(o) = &mut v {
            o.insert("studio_model".into(), json!(model.id));
            o.insert("load_s".into(), json!(crate::py::round_to(load_s, 1)));
        }
    }
    (code, v)
}

/// `GET /segments/{id}` of a fastvideo-rs segment, without the HTTP: fv-serve's segment, a finished
/// one mirrored to the bucket (audio edges faded). The story engine polls it too.
fn fv_segment_value(state: &Arc<State>, id: &str) -> (u16, Value) {
// A segment is looked up on every fv-serve a segment stream runs on (one in practice).
let bases: HashSet<String> = state
    .seg_streams
    .lock()
    .unwrap()
    .values()
    .map(|(b, _)| b.clone())
    .collect();
let mut found: Option<(u16, Value)> = None;
for b in bases {
    let (code, v) = forward("GET", &format!("{b}/fv/v1/segments/{id}"), None);
    if code != 404 {
        found = Some((code, v));
        break;
    }
}
let Some((code, mut v)) = found else {
    return (404, json!({"error": "no such segment on this pod"}));
};
if code == 200 && v.get("status").and_then(|s| s.as_str()) == Some("succeeded") {
    // The guard must not live into the branch that locks again.
    let mirrored = state.seg_urls.lock().unwrap().get(id).cloned();
    let fv_url = v
        .get("video_url")
        .and_then(|u| u.as_str())
        .map(str::to_string);
    match (mirrored, fv_url) {
        (Some(m), _) => {
            v["fv_video_url"] = v["video_url"].clone();
            v["video_url"] = m;
        }
        (None, Some(url)) => match mirror_segment(state, id, &v, &url) {
            Ok(presigned) => {
                state
                    .seg_urls
                    .lock()
                    .unwrap()
                    .insert(id.to_string(), presigned.clone());
                v["fv_video_url"] = json!(url);
                v["video_url"] = presigned;
            }
            Err(e) => {
                v["mirror_error"] = json!(e);
            }
        },
        (None, None) => {}
    }
}
(code, v)
}

/// The segments (docs/pod-mode.md §2, phase 3): fv-serve's `/fv/v1/segments`
/// on the model's fv-serve; a finished segment's MP4 is mirrored to R2 so the
/// page plays a presigned URL (fv-serve's signed local URL is not reachable
/// from outside the pod).
fn handle_segments(state: &Arc<State>, mut req: Request, method: Method, path: &str) {
    let seg_id_ok = |id: &str| {
        !id.is_empty()
            && id
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.')
    };
    if method == Method::Post && path == "/segments" {
        let body = match read_body(&mut req) {
            Ok(b) if b.is_object() => b,
            Ok(_) => {
                return reply(
                    req,
                    400,
                    &json!({"error": "the body must be a JSON object"}),
                )
            }
            Err(e) => return reply(req, 400, &json!({"error": e})),
        };
        let stream_id = body.get("stream_id").map(py_str).unwrap_or_default();
        let model_id = body.get("model").map(py_str).unwrap_or_default();
        let prompt = body.get("prompt").map(py_str).unwrap_or_default();
        if stream_id.is_empty()
            || model_id.is_empty()
            || prompt.trim().is_empty()
            || body.get("segment_index").and_then(|i| i.as_u64()).is_none()
        {
            return reply(
                req,
                400,
                &json!({"error": "stream_id, segment_index, model and prompt are required"}),
            );
        }
        if !seg_id_ok(&stream_id) {
            return reply(
                req,
                400,
                &json!({"error": "stream_id: letters, digits, - _ . only"}),
            );
        }
        if let Some(m) = state.worker.catalog.model("h3", &model_id).cloned() {
            return h3_segment_next(state, req, &body, &m, &stream_id, &prompt);
        }
        let Some(model) = state.worker.catalog.model("fastvideo", &model_id).cloned() else {
            return reply(
                req,
                400,
                &json!({"error": format!("unknown fastvideo or h3 model {}", crate::py::py_str_repr(&model_id))}),
            );
        };
        let (code, v) = fv_segment_create(state, &body, &model, &stream_id);
        if (200..300).contains(&code) {
            state.note_segment(&stream_id, &body, &v);
        }
        return reply(req, code, &v);
    }
    if let Some(rest) = path.strip_prefix("/segments/streams/") {
        let sid = rest.trim_end_matches('/');
        if !seg_id_ok(sid) {
            return reply(req, 404, &json!({"error": "no such stream"}));
        }
        if state.h3_streams.lock().unwrap().contains_key(sid) {
            return h3_segment_stream(state, req, &method, sid);
        }
        let Some(base) = state
            .seg_streams
            .lock()
            .unwrap()
            .get(sid)
            .map(|(b, _)| b.clone())
        else {
            return reply(
                req,
                404,
                &json!({"error": "no such segment stream on this pod"}),
            );
        };
        return match method {
            Method::Get => {
                let (code, v) =
                    forward("GET", &format!("{base}/fv/v1/segments/streams/{sid}"), None);
                if code == 404 {
                    state.seg_streams.lock().unwrap().remove(sid);
                }
                reply(req, code, &v)
            }
            Method::Delete => {
                let (code, v) = forward(
                    "DELETE",
                    &format!("{base}/fv/v1/segments/streams/{sid}"),
                    None,
                );
                if stopped(code) {
                    state.seg_streams.lock().unwrap().remove(sid);
                }
                reply(req, if code == 502 { 200 } else { code }, &v)
            }
            _ => reply(req, 405, &json!({"error": "method not allowed"})),
        };
    }
    let id = path
        .strip_prefix("/segments/")
        .unwrap_or("")
        .trim_end_matches('/');
    if method != Method::Get || !seg_id_ok(id) {
        return reply(
            req,
            if method == Method::Get { 404 } else { 405 },
            &json!({"error": "no such segment"}),
        );
    }
    if state.h3_segs.lock().unwrap().contains_key(id) {
        return h3_segment_status(state, req, id);
    }
    let (code, v) = fv_segment_value(state, id);
    reply(req, code, &v)
}

/// `POST /segments` for an h3-engine model: segment `i + 1` is an `fl2v` job on the last frame of
/// segment `i` (docs/pod-mode.md, `h3seg`); the first segment, or one with `reset`, is `t2v`. The job
/// runs on the pod's job queue, so a long render never holds this request.
fn h3_segment_next(
    state: &Arc<State>,
    req: Request,
    body: &Value,
    model: &crate::catalog::Model,
    stream_id: &str,
    prompt: &str,
) {
    match h3_segment_create(state, body, model, stream_id, prompt) {
        Ok(v) => {
            state.note_segment(stream_id, body, &v);
            reply(req, 202, &v)
        }
        Err((code, v)) => reply(req, code, &v),
    }
}

/// The work of `POST /segments` for an h3 model, without the HTTP: the segment object, or the
/// status and body to answer with. The story engine (`story.rs`) renders through it too.
fn h3_segment_create(
    state: &Arc<State>,
    body: &Value,
    model: &crate::catalog::Model,
    stream_id: &str,
    prompt: &str,
) -> Result<Value, (u16, Value)> {
    use crate::h3seg;
    let err = |code: u16, msg: String| Err((code, json!({"error": msg})));
    if !h3seg::chains(model) {
        return err(
            400,
            format!("{} cannot chain segments: it needs text to video and first-frame to video", model.id),
        );
    }
    let index = body["segment_index"].as_u64().unwrap_or(0);
    let reset = body.get("reset").and_then(|r| r.as_bool()).unwrap_or(false);
    let chained = index > 0 && !reset;
    // The anchor: the last frame of the segment before (always the last one pushed).
    let mut anchor: Option<Vec<u8>> = None;
    let seed = {
        let streams = state.h3_streams.lock().unwrap();
        match streams.get(stream_id) {
            Some(st) if st.model != model.id => {
                return err(409, format!("stream {stream_id} runs {}, not {}", st.model, model.id));
            }
            Some(st) => {
                let seed = st.seed;
                if chained {
                    let Some(prev) = st.segs.last().cloned() else {
                        return err(
                            409,
                            format!("segment {index} continues segment {}, which this stream does not have", index - 1),
                        );
                    };
                    drop(streams);
                    match h3_last_frame(state, &prev) {
                        Ok(png) => anchor = Some(png),
                        Err((code, e)) => return err(code, e),
                    }
                }
                seed
            }
            None => {
                drop(streams);
                if let Some(c) = session_open(state, |s| s["id"] == stream_id) {
                    return Err((409, c));
                }
                if chained {
                    return err(
                        409,
                        format!("segment {index} continues the last frame of the one before: start the stream at segment 0 (or send reset)"),
                    );
                }
                body.get("seed")
                    .and_then(|s| s.as_u64())
                    .unwrap_or_else(|| (now_s() * 1000.0) as u64 % 2_000_000_000)
            }
        }
    };
    let want_s = body
        .get("duration_sec")
        .and_then(|d| d.as_f64())
        .filter(|d| *d > 0.0)
        .unwrap_or(model.frames.default as f64 / model.fps.max(1) as f64);
    let frames = h3seg::frames_for(&model.frames, (want_s * model.fps.max(1) as f64).round() as i64);
    let size = h3seg::canvas(
        model,
        body.get("resolution").and_then(|r| r.as_str()),
        body.get("aspect_ratio").and_then(|r| r.as_str()),
    );
    let input = h3seg::job_input(
        model,
        prompt,
        size,
        frames,
        seed,
        if chained { anchor.as_deref() } else { None },
        body.get("client"),
    );
    let job_id = state.submit(input);
    let seg_id = format!("h3seg-{}", random_hex(6));
    let planned_s = frames as f64 / model.fps.max(1) as f64;
    {
        let mut streams = state.h3_streams.lock().unwrap();
        let st = streams.entry(stream_id.to_string()).or_insert(H3Stream {
            model: model.id.clone(),
            seed,
            segs: Vec::new(),
        });
        if reset {
            st.segs.clear();
        }
        st.segs.push(seg_id.clone());
    }
    state.h3_segs.lock().unwrap().insert(
        seg_id.clone(),
        H3Seg {
            stream_id: stream_id.to_string(),
            index,
            job_id: job_id.clone(),
            model: model.id.clone(),
            planned_s,
            chained,
        },
    );
    let job = state.job(&job_id).map(|j| j.status_json()).unwrap_or(json!({}));
    let mut v = h3seg::segment_json(&seg_id, stream_id, index, &model.id, planned_s, chained, &job);
    v["load_s"] = json!(0.0);
    v["job_id"] = json!(job_id);
    Ok(v)
}

/// The last frame of a finished H3 segment (its mirrored MP4 is not needed: the job's own output).
fn h3_last_frame(state: &Arc<State>, seg_id: &str) -> Result<Vec<u8>, (u16, String)> {
    let job_id = state
        .h3_segs
        .lock()
        .unwrap()
        .get(seg_id)
        .map(|s| s.job_id.clone())
        .ok_or((409, "the segment before is gone".to_string()))?;
    let job = state
        .job(&job_id)
        .ok_or((409, "the segment before is no longer in the job list".to_string()))?;
    if job.status != "COMPLETED" {
        return Err((
            409,
            format!(
                "the segment before is {}: a segment continues the last frame of the one before, so it must have finished",
                job.status.to_lowercase().replace("in_", "")
            ),
        ));
    }
    let url = job
        .output
        .as_ref()
        .and_then(|o| o.get("video_url"))
        .and_then(|u| u.as_str())
        .map(str::to_string)
        .ok_or((500, "the segment before has no video_url".to_string()))?;
    let dir = state.worker.cfg.jobs_dir.join("segments");
    std::fs::create_dir_all(&dir).map_err(|e| (500, e.to_string()))?;
    let local = dir.join(format!("{seg_id}-anchor.mp4"));
    crate::httpc::download(&url, &local, 300.0, None).map_err(|e| (502, format!("download: {e}")))?;
    let png = crate::h3seg::last_frame_png(&local, None).map_err(|e| (500, e));
    let _ = std::fs::remove_file(&local);
    png
}

/// `GET /segments/{id}` of an h3 segment: the job's state as a segment; a finished one is mirrored
/// (audio edges faded) like fv-serve's.
fn h3_segment_status(state: &Arc<State>, req: Request, id: &str) {
    match h3_segment_value(state, id) {
        Ok(v) => reply(req, 200, &v),
        Err((code, v)) => reply(req, code, &v),
    }
}

/// An h3 segment as a segment object; a finished one is mirrored (audio edges faded) like fv-serve's.
fn h3_segment_value(state: &Arc<State>, id: &str) -> Result<Value, (u16, Value)> {
    let Some((stream_id, index, job_id, model, planned_s, chained)) =
        state.h3_segs.lock().unwrap().get(id).map(|s| {
            (s.stream_id.clone(), s.index, s.job_id.clone(), s.model.clone(), s.planned_s, s.chained)
        })
    else {
        return Err((404, json!({"error": "no such segment on this pod"})));
    };
    let Some(job) = state.job(&job_id) else {
        return Err((404, json!({"error": "the segment's job is no longer on this pod"})));
    };
    let mut v = crate::h3seg::segment_json(id, &stream_id, index, &model, planned_s, chained, &job.status_json());
    if v["status"] == "succeeded" {
        let own = v["video_url"].as_str().map(str::to_string);
        let mirrored = state.seg_urls.lock().unwrap().get(id).cloned();
        match (mirrored, own) {
            (Some(m), Some(own)) => {
                v["fv_video_url"] = json!(own);
                v["video_url"] = m;
            }
            (None, Some(own)) => match mirror_segment(state, id, &v, &own) {
                Ok(presigned) => {
                    state.seg_urls.lock().unwrap().insert(id.to_string(), presigned.clone());
                    v["fv_video_url"] = json!(own);
                    v["video_url"] = presigned;
                }
                Err(e) => v["mirror_error"] = json!(e),
            },
            _ => {}
        }
    }
    Ok(v)
}

/// `GET` / `DELETE /segments/streams/{id}` of an h3 stream: the session is this pod's bookkeeping.
fn h3_segment_stream(state: &Arc<State>, req: Request, method: &Method, sid: &str) {
    match method {
        Method::Get => {
            let v = state.h3_streams.lock().unwrap().get(sid).map(|s| {
                json!({"id": sid, "object": "segment_stream", "model": s.model, "engine": "h3",
                       "segments": s.segs.len(), "continuity": "last-frame"})
            });
            match v {
                Some(v) => reply(req, 200, &v),
                None => reply(req, 404, &json!({"error": "no such segment stream on this pod"})),
            }
        }
        Method::Delete => {
            // Every segment of the stream goes, those before a `reset` too.
            state.h3_streams.lock().unwrap().remove(sid);
            state.h3_segs.lock().unwrap().retain(|_, s| s.stream_id != sid);
            reply(req, 200, &json!({"id": sid, "state": "closed"}))
        }
        _ => reply(req, 405, &json!({"error": "method not allowed"})),
    }
}

// ---- story streams (docs/story-streams.md) ------------------------------------------

/// Renders a story's segments as h3 segments: the engine's `fl2v` chain on the last frame.
struct PodH3Renderer {
    state: Arc<State>,
    stream_id: String,
    model: crate::catalog::Model,
    resolution: Option<String>,
    aspect: Option<String>,
    seed: Option<u64>,
}

impl crate::story::Renderer for PodH3Renderer {
    fn submit(&mut self, r: &crate::story::RenderRequest) -> Result<String, String> {
        let mut body = json!({"segment_index": r.index, "reset": r.reset, "duration_sec": r.seconds});
        if let Some(v) = &self.resolution {
            body["resolution"] = json!(v);
        }
        if let Some(v) = &self.aspect {
            body["aspect_ratio"] = json!(v);
        }
        if let (Some(seed), 0) = (self.seed, r.index) {
            body["seed"] = json!(seed);
        }
        match h3_segment_create(&self.state, &body, &self.model, &self.stream_id, r.prompt) {
            Ok(v) => v["id"].as_str().map(str::to_string).ok_or_else(|| "no segment id".into()),
            Err((_, v)) => Err(v["error"].as_str().unwrap_or("the pod refused the segment").to_string()),
        }
    }

    fn poll(&mut self, id: &str) -> crate::story::RenderState {
        use crate::story::RenderState as R;
        match h3_segment_value(&self.state, id) {
            Err(_) => R::Failed("the segment is no longer on this pod".into()),
            Ok(v) => match v["status"].as_str().unwrap_or("queued") {
                "succeeded" => match v["video_url"].as_str() {
                    Some(u) => R::Done { video_url: u.to_string(), duration_sec: v["duration_sec"].as_f64() },
                    None => R::Failed("the segment has no video".into()),
                },
                "failed" | "canceled" => R::Failed(match &v["error"] {
                    Value::String(s) => s.clone(),
                    Value::Null => "the render failed".into(),
                    e => e.to_string(),
                }),
                "running" => R::Running,
                _ => R::Queued,
            },
        }
    }
}

/// Snapshots of the stories go to the bucket (`story-snapshots/<id>.json`) as they change, so a story can
/// be resumed on another pod: the world, the cast as it grew, the ledger, the segments planned.
const SNAPSHOT_PREFIX: &str = "story-snapshots/";

fn save_snapshot(state: &Arc<State>, id: &str, snap: &Value) {
    let (Some(store), Some(bucket)) = (state.worker.store.as_ref(), state.worker.bucket.as_ref()) else {
        return;
    };
    let dir = state.worker.cfg.jobs_dir.join("stories");
    if std::fs::create_dir_all(&dir).is_err() {
        return;
    }
    let path = dir.join(format!("{id}.json"));
    if std::fs::write(&path, snap.to_string()).is_err() {
        return;
    }
    if let Err(e) = store.put_file(bucket, &format!("{SNAPSHOT_PREFIX}{id}.json"), &path, Some("application/json")) {
        (state.log)(&format!("serve: story {id}: snapshot not saved: {e}"));
    }
    let _ = std::fs::remove_file(&path);
}

fn load_snapshot(state: &Arc<State>, id: &str) -> Result<Value, String> {
    if !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') || id.is_empty() {
        return Err("resume: a story id".into());
    }
    let (Some(store), Some(bucket)) = (state.worker.store.as_ref(), state.worker.bucket.as_ref()) else {
        return Err("no object store on this pod: snapshots are not kept".into());
    };
    let bytes = store
        .get_bytes(bucket, &format!("{SNAPSHOT_PREFIX}{id}.json"))
        .map_err(|_| format!("no snapshot of story {id}"))?;
    serde_json::from_slice(&bytes).map_err(|e| format!("the snapshot of {id} is unreadable: {e}"))
}

/// Six characters a person can type from a phone: no 0, 1, I, O.
fn story_code() -> String {
    const A: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let h = random_hex(6);
    h.as_bytes().chunks(2).map(|c| A[(u8::from_str_radix(std::str::from_utf8(c).unwrap_or("0"), 16).unwrap_or(0) as usize) % A.len()] as char).collect::<String>()
}

/// Renders a story's segments on fv-serve's segment session (`native` continuity): a causal rollout's
/// KV cache or a clip model's anchor stays in fv-serve; a direction asks for a `recache`, a cut a `reset`.
struct PodFvRenderer {
    state: Arc<State>,
    stream_id: String,
    model: crate::catalog::Model,
    resolution: Option<String>,
    aspect: Option<String>,
    seed: Option<u64>,
}

/// fv-serve's errors are `{error: {message, type, param}}`, the pod's `{error: "text"}`.
fn error_text(v: &Value) -> String {
    match &v["error"] {
        Value::String(s) => s.clone(),
        Value::Object(o) => o.get("message").and_then(|m| m.as_str()).unwrap_or("the render failed").to_string(),
        Value::Null => "the render failed".into(),
        e => e.to_string(),
    }
}

impl crate::story::Renderer for PodFvRenderer {
    fn submit(&mut self, r: &crate::story::RenderRequest) -> Result<String, String> {
        let mut body = json!({"stream_id": self.stream_id, "segment_index": r.index, "model": self.model.id,
            "prompt": r.prompt, "duration_sec": r.seconds, "reset": r.reset, "recache": r.recache});
        if let Some(v) = &self.resolution {
            body["resolution"] = json!(v);
        }
        if let Some(v) = &self.aspect {
            body["aspect_ratio"] = json!(v);
        }
        if let (Some(seed), 0) = (self.seed, r.index) {
            body["seed"] = json!(seed);
        }
        let (code, v) = fv_segment_create(&self.state, &body, &self.model, &self.stream_id);
        if (200..300).contains(&code) {
            v["id"].as_str().map(str::to_string).ok_or_else(|| "no segment id".into())
        } else {
            Err(error_text(&v))
        }
    }

    fn poll(&mut self, id: &str) -> crate::story::RenderState {
        use crate::story::RenderState as R;
        let (code, v) = fv_segment_value(&self.state, id);
        if code == 404 {
            return R::Failed("the segment is no longer on fv-serve".into());
        }
        match v["status"].as_str().unwrap_or("queued") {
            "succeeded" => match v["video_url"].as_str() {
                Some(u) => R::Done { video_url: u.to_string(), duration_sec: v["duration_sec"].as_f64().or(v["planned_duration_sec"].as_f64()) },
                None => R::Failed("the segment has no video".into()),
            },
            "failed" | "canceled" | "cancelled" => R::Failed(error_text(&v)),
            "running" => R::Running,
            _ => R::Queued,
        }
    }
}

/// Close a story's fv-serve segment session (it holds the GPU lease), if it has one.
fn story_close_session(state: &Arc<State>, id: &str) {
    let base = state.seg_streams.lock().unwrap().remove(id).map(|(b, _)| b);
    if let Some(b) = base {
        forward("DELETE", &format!("{b}/fv/v1/segments/streams/{id}"), None);
    }
}

fn story_ms() -> u64 {
    (now_s() * 1000.0) as u64
}

/// How long a story waits for the page before it stops itself (a closed tab must not keep the GPU).
fn story_idle_ms() -> u64 {
    std::env::var("STUDIO_STORY_IDLE_S")
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .unwrap_or(900)
        * 1000
}

/// The story's thread: poll and submit under the lock, ask the LLM outside it.
fn story_loop(state: Arc<State>, story: Arc<Mutex<crate::story::Story>>, model: crate::catalog::Model) {
    use crate::director::{Chat, LlamaChat};
    use crate::story::State as S;
    let (id, resolution, aspect, seed) = {
        let g = story.lock().unwrap();
        (g.id.clone(), g.cfg.resolution.clone(), g.cfg.aspect.clone(), g.cfg.seed)
    };
    let mut renderer: Box<dyn crate::story::Renderer> = if model.engine == "h3" {
        Box::new(PodH3Renderer { state: state.clone(), stream_id: id.clone(), model, resolution, aspect, seed })
    } else {
        Box::new(PodFvRenderer { state: state.clone(), stream_id: id.clone(), model, resolution, aspect, seed })
    };
    // After a failure to start the prompt model, the stream goes on with raw prompts for a while.
    let mut llm_down_until: u64 = 0;
    (state.log)(&format!("serve: story {id} started"));
    // A premise over the LLM's budget is condensed into a series bible once, before the first segment.
    let needs = story.lock().unwrap().runner.needs_digest();
    if needs {
        let (premise, budget) = {
            let g = story.lock().unwrap();
            (g.runner.world.premise.clone(), g.runner.cfg.premise_budget_chars)
        };
        match state.worker.ensure_llama(None) {
            Ok(base) => {
                let chat: Arc<dyn Chat> = Arc::new(LlamaChat { base, model: crate::upsampler::ALIAS.into() });
                let (text, rep) = crate::director::digest_premise(&chat, &premise, budget, Duration::from_secs(120));
                story.lock().unwrap().set_digest(text, &rep, story_ms());
            }
            Err(err) => {
                let rep = crate::director::DigestReport { chars_in: premise.chars().count(), fallback: true, error: Some(format!("{err:#}")), ..Default::default() };
                let text = crate::director::fit_premise(&premise, budget);
                story.lock().unwrap().set_digest(text, &rep, story_ms());
            }
        }
    }
    loop {
        if state.stop.load(Ordering::SeqCst) {
            break;
        }
        let now = story_ms();
        // The renderer and the LLM are called without the story's lock (a submit may load a model for
        // minutes): the lock is taken to read what to do and again to record what happened.
        let polls = {
            let mut g = story.lock().unwrap();
            if matches!(g.state, S::Stopped | S::Ended)
                && g.segments.iter().all(|s| !matches!(s.status, crate::story::SegStatus::Submitted | crate::story::SegStatus::Running))
            {
                break;
            }
            if now.saturating_sub(g.touched_ms) > story_idle_ms() {
                g.stop(now);
                continue;
            }
            g.renders_in_flight()
        };
        for (pos, rid) in polls {
            let st = renderer.poll(&rid);
            story.lock().unwrap().apply_poll(pos, st, story_ms());
        }
        let job = story.lock().unwrap().next_submit(story_ms());
        if let Some(job) = job {
            let req = crate::story::RenderRequest { index: job.index, prompt: &job.prompt, reset: job.reset, recache: job.recache, seconds: job.seconds };
            let res = renderer.submit(&req);
            story.lock().unwrap().apply_submit(&job, res, story_ms());
        }
        let expand = {
            let mut g = story.lock().unwrap();
            g.begin_expand(story_ms()).map(|e| (e, g.runner.clone()))
        };
        let snap = {
            let mut g = story.lock().unwrap();
            if g.last_seq() != g.saved_seq {
                g.saved_seq = g.last_seq();
                Some(g.snapshot(now))
            } else {
                None
            }
        };
        if let Some(snap) = snap {
            save_snapshot(&state, &id, &snap);
        }
        if let Some((e, runner)) = expand {
            let t0 = story_ms();
            let answer = if e.raw.is_some() {
                None
            } else if t0 < llm_down_until {
                Some(Err("the prompt model is unavailable; using the direction as it is".to_string()))
            } else {
                match state.worker.ensure_llama(None) {
                    Ok(base) => {
                        let chat: Arc<dyn Chat> = Arc::new(LlamaChat { base, model: crate::upsampler::ALIAS.into() });
                        Some(runner.ask(&chat, &e.ticket))
                    }
                    Err(err) => {
                        llm_down_until = t0 + 120_000;
                        Some(Err(format!("the prompt model did not start: {err:#}")))
                    }
                }
            };
            let now = story_ms();
            story.lock().unwrap().finish_expand(e, answer, now.saturating_sub(t0), now);
        }
        std::thread::sleep(Duration::from_millis(800));
    }
    let last = {
        let mut g = story.lock().unwrap();
        g.saved_seq = g.last_seq();
        g.snapshot(story_ms())
    };
    save_snapshot(&state, &id, &last);
    story_close_session(&state, &id);
    (state.log)(&format!("serve: story {id} ended"));
}

fn story_generation(g: &Value, model: &str, engine: &str) -> Result<crate::story::StoryConfig, String> {
    use crate::story::{Continuity, StoryConfig};
    let mut c = StoryConfig::new(model);
    let num = |k: &str| g.get(k).and_then(|v| v.as_f64());
    let int = |k: &str| g.get(k).and_then(|v| v.as_u64()).map(|v| v as usize);
    // The h3 engine chains on the last frame; a fastvideo-rs model keeps its own state (fv-serve's segment session).
    let default = if engine == "h3" { Continuity::LastFrame } else { Continuity::Native };
    c.continuity = match g.get("continuity").and_then(|v| v.as_str()) {
        None => default,
        Some("none") => Continuity::None,
        Some("last_frame") if engine == "h3" => Continuity::LastFrame,
        Some("native") if engine != "h3" => Continuity::Native,
        Some(other) => {
            return Err(format!(
                "generation.continuity {other:?}: {} (overlap and keyframes need a backend that has them)",
                if engine == "h3" { "last_frame or none for an h3-engine model" } else { "native or none for a fastvideo-rs model" }
            ))
        }
    };
    if let Some(v) = num("segmentSeconds") {
        c.segment_seconds = v;
    }
    if let Some(v) = int("lookahead") {
        c.lookahead = v;
    }
    if let Some(v) = int("bufferSegments") {
        c.buffer_segments = v;
    }
    if let Some(v) = int("maxSegments") {
        c.max_segments = v;
    }
    if let Some(v) = g.get("upsample").and_then(|v| v.as_bool()) {
        c.upsample = v;
    }
    c.resolution = g.get("resolution").and_then(|v| v.as_str()).map(str::to_string);
    c.aspect = g.get("aspectRatio").and_then(|v| v.as_str()).map(str::to_string);
    c.seed = g.get("seed").and_then(|v| v.as_u64());
    Ok(c)
}

/// `POST /story {resume: id}`: a new story from a snapshot, its world, cast and ledger, rendering from text.
fn story_resume(state: &Arc<State>, req: Request, from: &str) {
    use crate::director::{Layout, ShowrunnerConfig};
    let snap = match load_snapshot(state, from) {
        Ok(s) => s,
        Err(e) => return reply(req, 404, &json!({"error": e})),
    };
    let model_id = snap["cfg"]["model"].as_str().unwrap_or("").to_string();
    let model = state
        .worker
        .catalog
        .model("h3", &model_id)
        .cloned()
        .filter(crate::h3seg::chains)
        .or_else(|| state.worker.catalog.model("fastvideo", &model_id).cloned());
    let Some(model) = model else {
        return reply(req, 400, &json!({"error": format!("the snapshot's model {model_id:?} is not in this catalog")}));
    };
    if let Some(c) = session_open(state, |_| false) {
        return reply(req, 409, &c);
    }
    state.drop_ended_stories();
    let id = format!("story_{}", random_hex(6));
    let sr = ShowrunnerConfig {
        memory: 12,
        max_prompt_chars: story_prompt_limit(&model),
        layout: Layout::for_family(&model.family),
        hedge: false,
        timeout: story_llm_timeout(),
        ..ShowrunnerConfig::default()
    };
    let block = crate::steer::blocklist_from(std::env::var("STUDIO_STORY_BLOCKLIST").ok().as_deref());
    let mut st = match crate::story::Story::restore(&snap, &id, sr, block, story_ms()) {
        Ok(s) => s,
        Err(e) => return reply(req, 400, &json!({"error": e})),
    };
    st.code = story_code();
    let story = Arc::new(Mutex::new(st));
    state.stories.lock().unwrap().insert(id.clone(), story.clone());
    state.note_opened(&id, snap["title"].as_str().unwrap_or_default());
    let v = story.lock().unwrap().view();
    let st = state.clone();
    std::thread::spawn(move || story_loop(st, story, model));
    reply(req, 201, &v)
}

/// The longest segment prompt: the family's budget, and never over what the renderer accepts:
/// H3's budget is 3 200 characters and the first re-run of a story on a pod failed every render with
/// "prompt is over 2000 characters (validate)".
/// fv-serve's `/v1/segments` takes a prompt of at most this many characters.
const FV_SEGMENT_PROMPT_MAX_CHARS: usize = 800;

fn story_prompt_limit(model: &crate::catalog::Model) -> usize {
    let family = crate::upsampler::max_chars(crate::upsampler::family_of(Some(&model.family)));
    // A job (the h3 engine) stops at PROMPT_MAX_CHARS; fv-serve's segment API at 800 (fastvideo-rs's fast-h3
    // contract: `rules::fast_h3::PROMPT_MAX_CHARS`; the first story on LTX failed every render with
    // "the prompt is longer than 800 characters").
    if model.engine == "h3" { family.min(crate::catalog::PROMPT_MAX_CHARS) } else { family.min(FV_SEGMENT_PROMPT_MAX_CHARS) }
}

fn story_llm_timeout() -> Duration {
    Duration::from_secs(
        std::env::var("STUDIO_STORY_LLM_TIMEOUT_S").ok().and_then(|v| v.trim().parse::<u64>().ok()).unwrap_or(120).clamp(10, 600),
    )
}

/// `POST /story`, `GET /story[/{id}[/events]]`, `POST /story/{id}/directions | ack`, `DELETE /story/{id}`.
fn handle_story(state: &Arc<State>, mut req: Request, method: Method, path: &str, url: &str) {
    use crate::director::{Layout, ShowrunnerConfig, World};
    use crate::steer::Channel;
    let rest = path.strip_prefix("/story").unwrap_or("").trim_matches('/');
    let parts: Vec<&str> = if rest.is_empty() { vec![] } else { rest.split('/').collect() };
    let story_of = |id: &str| state.stories.lock().unwrap().get(id).cloned();
    match (&method, parts.as_slice()) {
        (Method::Post, []) => {
            let body = match read_body(&mut req) {
                Ok(b) if b.is_object() => b,
                Ok(_) => return reply(req, 400, &json!({"error": "the body must be a JSON object"})),
                Err(e) => return reply(req, 400, &json!({"error": e})),
            };
            if let Some(from) = body.get("resume").and_then(|r| r.as_str()) {
                return story_resume(state, req, from);
            }
            let world: World = match serde_json::from_value(body.get("world").cloned().unwrap_or(Value::Null)) {
                Ok(w) => w,
                Err(e) => return reply(req, 400, &json!({"error": format!("world: {e}")})),
            };
            if let Err(e) = world.validate() {
                return reply(req, 400, &json!({"error": e}));
            }
            let gen = body.get("generation").cloned().unwrap_or(json!({}));
            let model_id = gen.get("model").and_then(|m| m.as_str()).unwrap_or("").to_string();
            let model = state
                .worker
                .catalog
                .model("h3", &model_id)
                .cloned()
                .filter(crate::h3seg::chains)
                .or_else(|| state.worker.catalog.model("fastvideo", &model_id).cloned().filter(|m| !m.hidden && !m.cli_only && m.tasks.iter().any(|t| t == "t2v")));
            let Some(model) = model else {
                return reply(req, 400, &json!({"error": format!("generation.model {model_id:?}: an h3-engine model that does text to video and first-frame to video (h3-plug4, h3-turbo4, h3-turbo8, h3, h3-cfg), or a fastvideo-rs model that does text to video")}));
            };
            let mut cfg = match story_generation(&gen, &model.id, &model.engine) {
                Ok(c) => c,
                Err(e) => return reply(req, 400, &json!({"error": e})),
            };
            if let Some(beats) = body.get("script") {
                let beats: Vec<crate::story::ScriptBeat> = match serde_json::from_value(beats.clone()) {
                    Ok(b) => b,
                    Err(e) => return reply(req, 400, &json!({"error": format!("script: {e}")})),
                };
                let on_end = match body.get("onScriptEnd").and_then(|v| v.as_str()) {
                    None | Some("stop") => crate::story::OnEnd::Stop,
                    Some("loop") => crate::story::OnEnd::Loop,
                    Some("continue") => crate::story::OnEnd::Continue,
                    Some(o) => return reply(req, 400, &json!({"error": format!("onScriptEnd {o:?}: stop, loop or continue")})),
                };
                cfg.script = Some((beats, on_end));
            }
            if let Err(e) = cfg.validate() {
                return reply(req, 400, &json!({"error": e}));
            }
            if let Some(c) = session_open(state, |_| false) {
                return reply(req, 409, &c);
            }
            state.drop_ended_stories();
            let id = format!("story_{}", random_hex(6));
            let sr = ShowrunnerConfig {
                memory: gen.get("memory").and_then(|v| v.as_u64()).map(|v| v as usize).unwrap_or(12).clamp(1, 50),
                max_prompt_chars: story_prompt_limit(&model),
                layout: Layout::for_family(&model.family),
                // The prompt model shares the GPU with the renders: a hedged pair of calls doubled the
                // load and 30 s timed out under a render (2026-12-06, RTX PRO 6000: segments 2 and 3 of
                // the first story fell back). fastvideo-rs's local-sidecar defaults: no hedge, a long timeout.
                hedge: false,
                timeout: story_llm_timeout(),
                ..ShowrunnerConfig::default()
            };
            let block = crate::steer::blocklist_from(std::env::var("STUDIO_STORY_BLOCKLIST").ok().as_deref());
            let title = body.get("title").and_then(|t| t.as_str()).map(str::to_string);
            let mut st = crate::story::Story::new(&id, title, cfg, world, sr, block, story_ms());
            st.code = story_code();
            let story = Arc::new(Mutex::new(st));
            state.stories.lock().unwrap().insert(id.clone(), story.clone());
            state.note_opened(&id, body["world"]["premise"].as_str().unwrap_or_default());
            let (st, m) = (state.clone(), model);
            std::thread::spawn(move || story_loop(st, story, m));
            let v = story_of(&id).map(|s| s.lock().unwrap().view()).unwrap_or(Value::Null);
            reply(req, 201, &v)
        }
        (Method::Get, []) => {
            let list: Vec<Value> = state
                .stories
                .lock()
                .unwrap()
                .values()
                .map(|s| {
                    let g = s.lock().unwrap();
                    json!({"id": g.id, "title": g.title, "code": g.code, "state": g.state, "model": g.cfg.model, "segments": g.segments.len()})
                })
                .collect();
            reply(req, 200, &json!({"streams": list}))
        }
        (Method::Get, ["snapshots"]) => {
            // The stories this pod (or an earlier one) saved: ids, titles, how far they got.
            let (Some(store), Some(bucket)) = (state.worker.store.as_ref(), state.worker.bucket.as_ref()) else {
                return reply(req, 200, &json!({"snapshots": []}));
            };
            let mut out = Vec::new();
            for (key, _) in store.list_keys(bucket, SNAPSHOT_PREFIX).unwrap_or_default().into_iter().take(40) {
                let Some(id) = key.strip_prefix(SNAPSHOT_PREFIX).and_then(|k| k.strip_suffix(".json")) else { continue };
                if let Ok(v) = load_snapshot(state, id) {
                    out.push(json!({"id": id, "title": v["title"], "model": v["cfg"]["model"], "segments": v["planned"],
                                    "saved_ms": v["saved_ms"], "state": v["state"]}));
                }
            }
            out.sort_by_key(|v| std::cmp::Reverse(v["saved_ms"].as_u64().unwrap_or(0)));
            reply(req, 200, &json!({"snapshots": out}))
        }
        (Method::Get, [id]) => match story_of(id) {
            Some(s) => {
                let mut g = s.lock().unwrap();
                g.touch(story_ms());
                reply(req, 200, &g.view())
            }
            None => reply(req, 404, &json!({"error": "no such story stream on this pod"})),
        },
        (Method::Get, [id, "events"]) => match story_of(id) {
            Some(s) => {
                let since = url
                    .split_once('?')
                    .and_then(|(_, q)| q.split('&').find_map(|kv| kv.strip_prefix("since=")))
                    .and_then(|v| v.parse::<u64>().ok())
                    .unwrap_or(0);
                let mut g = s.lock().unwrap();
                g.touch(story_ms());
                reply(req, 200, &json!({"events": g.events_since(since), "last": g.last_seq()}))
            }
            None => reply(req, 404, &json!({"error": "no such story stream on this pod"})),
        },
        (Method::Post, [id, "directions"]) => {
            let body = match read_body(&mut req) {
                Ok(b) if b.is_object() => b,
                Ok(_) => return reply(req, 400, &json!({"error": "the body must be a JSON object"})),
                Err(e) => return reply(req, 400, &json!({"error": e})),
            };
            let Some(s) = story_of(id) else {
                return reply(req, 404, &json!({"error": "no such story stream on this pod"}));
            };
            let channel = match body.get("channel").and_then(|c| c.as_str()) {
                None => Channel::Api,
                Some(c) => match Channel::parse(c) {
                    Some(c) => c,
                    None => return reply(req, 400, &json!({"error": format!("channel {c:?}: api, web, sms, whatsapp or email")})),
                },
            };
            let text = body.get("text").map(py_str).unwrap_or_default();
            let sender = body.get("sender").and_then(|v| v.as_str()).map(str::to_string);
            let r = s.lock().unwrap().steer(&text, channel, sender, story_ms());
            match r {
                Ok(d) => reply(req, 202, &json!({"id": d, "state": "queued"})),
                Err(e) => reply(req, 400, &json!({"error": e})),
            }
        }
        (Method::Post, [id, "ack"]) => {
            let body = match read_body(&mut req) {
                Ok(b) if b.is_object() => b,
                _ => return reply(req, 400, &json!({"error": "the body must be a JSON object"})),
            };
            let Some(s) = story_of(id) else {
                return reply(req, 404, &json!({"error": "no such story stream on this pod"}));
            };
            let Some(n) = body.get("watched").and_then(|w| w.as_u64()) else {
                return reply(req, 400, &json!({"error": "watched: the number of segments played"}));
            };
            let mut g = s.lock().unwrap();
            g.ack(n as usize, story_ms());
            reply(req, 200, &json!({"watched": g.watched, "state": g.state}))
        }
        (Method::Delete, [id]) => match state.stories.lock().unwrap().remove(*id) {
            Some(s) => {
                let mut g = s.lock().unwrap();
                g.stop(story_ms());
                let v = g.view();
                drop(g);
                // The stream's segments leave with it (the page keeps the URLs it has).
                state.h3_streams.lock().unwrap().remove(*id);
                state.h3_segs.lock().unwrap().retain(|_, x| x.stream_id != *id);
                story_close_session(state, id);
                reply(req, 200, &v)
            }
            None => reply(req, 404, &json!({"error": "no such story stream on this pod"})),
        },
        _ => reply(req, 405, &json!({"error": "method not allowed"})),
    }
}

/// Download a finished segment from fv-serve and put it in the bucket under
/// `segments/<stream>/<index>-<id>.mp4`; the presigned URL back.
fn mirror_segment(state: &Arc<State>, id: &str, seg: &Value, url: &str) -> Result<Value, String> {
    let (Some(store), Some(bucket)) = (state.worker.store.as_ref(), state.worker.bucket.as_ref())
    else {
        return Err("no object store on this pod: the MP4 stays on fv-serve".into());
    };
    let dir = state.worker.cfg.jobs_dir.join("segments");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let local = dir.join(format!("{id}.mp4"));
    crate::httpc::download(url, &local, 300.0, None).map_err(|e| format!("download: {e}"))?;
    let stream = seg
        .get("stream_id")
        .map(py_str)
        .unwrap_or_else(|| "stream".into());
    let index = seg
        .get("segment_index")
        .and_then(|i| i.as_u64())
        .unwrap_or(0);
    let key = format!("segments/{stream}/{index:04}-{id}.mp4");
    // Segments join on arbitrary audio samples (a click at every join): fade each one's edges.
    let fade_ms: f64 = std::env::var("STUDIO_SEGMENT_FADE_MS")
        .ok()
        .and_then(|v| v.trim().parse().ok())
        .unwrap_or(20.0);
    let mut upload = local.clone();
    let faded = dir.join(format!("{id}-faded.mp4"));
    if fade_ms > 0.0 {
        match crate::mux::fade_audio_edges(&local, &faded, fade_ms / 1000.0, None) {
            Ok(true) => upload = faded.clone(),
            Ok(false) => {}
            Err(e) => (state.log)(&format!("serve: segment {id}: {e}: uploading it as it is")),
        }
    }
    store
        .put_file(bucket, &key, &upload, Some("video/mp4"))
        .map_err(|e| format!("upload: {e}"))?;
    let _ = std::fs::remove_file(&local);
    let _ = std::fs::remove_file(&faded);
    Ok(json!(store.presign_get(
        bucket,
        &key,
        state.worker.cfg.url_ttl_s
    )))
}

/// One request. `POST /jobs` takes `{"input": …}` (RunPod's envelope) or
/// the input itself.
fn handle(state: &Arc<State>, mut req: Request) {
    let url = req.url().to_string();
    let path = url
        .split('?')
        .next()
        .unwrap_or("")
        .trim_end_matches('/')
        .to_string();
    let method = req.method().clone();
    if !authorized(&state.cfg, &req) {
        return reply(req, 401, &json!({"error": "unauthorized"}));
    }
    if path == "/streams" || path.starts_with("/streams/") {
        return handle_streams(state, req, method, &path);
    }
    if path == "/segments" || path.starts_with("/segments/") {
        return handle_segments(state, req, method, &path);
    }
    if path == "/story" || path.starts_with("/story/") {
        return handle_story(state, req, method, &path, &url);
    }
    if path == "/sessions" || path.starts_with("/sessions/") {
        return handle_sessions(state, req, method, &path);
    }
    if path == "/warm" || path.starts_with("/warm/") {
        return handle_warm(state, req, method, &path);
    }
    if path == "/netcheck" && method == Method::Get {
        return reply(req, 200, &netcheck());
    }
    if path == "/netcheck/whip" && method == Method::Get {
        return reply(req, 200, &whip_probe());
    }
    // The last lines a sidecar printed (`?n=` lines, default 200): the only way to see what an
    // fv-serve did around a stream that failed without an error of its own.
    if let (Method::Get, Some(rest)) = (&method, path.strip_prefix("/logs/")) {
        let n = url
            .split_once("n=")
            .and_then(|(_, v)| v.split('&').next())
            .and_then(|v| v.parse::<usize>().ok())
            .unwrap_or(200)
            .min(200_000);
        return match state.worker.sidecars.get(rest) {
            Some(sc) => reply(req, 200, &json!({"engine": rest, "alive": sc.alive(), "lines": sc.tail(n)})),
            None => reply(req, 404, &json!({"error": format!("no {rest} sidecar is running")})),
        };
    }
    match (method, path.as_str()) {
        (Method::Get, "/health") => reply(req, 200, &state.health()),
        (Method::Get, "/info") => {
            let mut info = state.worker.info();
            info["serve"] = state.health();
            reply(req, 200, &info)
        }
        (Method::Get, "/jobs") => reply(req, 200, &json!({"jobs": state.recent()})),
        (Method::Delete, "/jobs") => {
            let running = url
                .split_once('?')
                .map(|(_, q)| q.split('&').any(|kv| matches!(kv, "running=1" | "running=true")))
                .unwrap_or(false);
            reply(req, 200, &state.clear(running))
        }
        (Method::Post, "/jobs") => {
            let body = match read_body(&mut req) {
                Ok(b) => b,
                Err(e) => return reply(req, 400, &json!({"error": e})),
            };
            let input = match body.get("input") {
                Some(i) if i.is_object() => i.clone(),
                _ if body.is_object() => body,
                _ => {
                    return reply(
                        req,
                        400,
                        &json!({"error": "the body must be a JSON object (the job input)"}),
                    )
                }
            };
            if let Some(op) = input.get("op").and_then(|o| o.as_str()) {
                if matches!(op, "serve" | "worker") {
                    return reply(req, 400, &json!({"error": format!("op {op} is not a job")}));
                }
            }
            let id = state.submit(input);
            // RunPod's answer to /run: the job is queued, whatever the thread does next.
            reply(req, 202, &json!({"id": id, "status": "IN_QUEUE"}))
        }
        (m, p) if p.starts_with("/jobs/") => {
            let rest = &p["/jobs/".len()..];
            let (id, action) = match rest.split_once('/') {
                Some((id, a)) => (id, Some(a)),
                None => (rest, None),
            };
            if id.is_empty()
                || !id
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
            {
                return reply(req, 404, &json!({"error": "no such job"}));
            }
            match (m, action) {
                (Method::Get, None) => match state.job(id) {
                    Some(j) => reply(req, 200, &j.status_json()),
                    None => reply(req, 404, &json!({"error": "no such job"})),
                },
                (Method::Post, Some("cancel")) => match state.cancel(id) {
                    Some(v) => reply(req, 200, &v),
                    None => reply(req, 404, &json!({"error": "no such job"})),
                },
                _ => reply(req, 405, &json!({"error": "method not allowed"})),
            }
        }
        _ => reply(req, 404, &json!({"error": "no such route"})),
    }
}

/// Terminate this box through its provider (RunPod's REST API v2 `DELETE
/// /v2/pods/{id}`; Vast's `DELETE /api/v0/instances/{id}/`), if the box
/// knows itself; errors are logged, never fatal.
pub fn terminate_pod(cfg: &ServeConfig, log: &Log) {
    let (url, key, pod) = match cfg.provider {
        Provider::Runpod => match (&cfg.runpod_api_key, &cfg.runpod_pod_id) {
            (Some(key), Some(pod)) => (format!("https://api.runpod.io/v2/pods/{pod}"), key, pod),
            _ => {
                log("serve: no RUNPOD_API_KEY / RUNPOD_POD_ID: the pod stays up (stop it from the Studio)");
                return;
            }
        },
        Provider::Vast => match (&cfg.vast_api_key, &cfg.vast_instance_id) {
            (Some(key), Some(id)) => (format!("https://console.vast.ai/api/v0/instances/{id}/"), key, id),
            _ => {
                log("serve: no CONTAINER_API_KEY / CONTAINER_ID: the Vast box stays up (stop it from the Studio)");
                return;
            }
        },
        Provider::None => {
            log("serve: no provider variables: the box stays up (stop it from the Studio)");
            return;
        }
    };
    for attempt in 1..=3 {
        match ureq::delete(&url)
            .set("Authorization", &format!("Bearer {key}"))
            .set("Accept", "application/json")
            .timeout(Duration::from_secs(30))
            .call()
        {
            Ok(r) => {
                log(&format!("serve: pod {pod} terminated ({})", r.status()));
                return;
            }
            Err(ureq::Error::Status(code, _)) => log(&format!(
                "serve: terminate {pod}: HTTP {code} (attempt {attempt})"
            )),
            Err(e) => log(&format!("serve: terminate {pod}: {e} (attempt {attempt})")),
        }
        std::thread::sleep(Duration::from_secs(5));
    }
}

/// `cloudflared tunnel --url`: a public https name for a box whose provider
/// exposes only an IP and port (Workers cannot fetch bare IPs). Restarts the
/// tunnel when it dies and announces each new URL to the Studio Worker.
fn tunnel(state: Arc<State>, port: u16) {
    std::thread::Builder::new()
        .name("serve-tunnel".into())
        .spawn(move || loop {
            if state.stop.load(Ordering::SeqCst) {
                return;
            }
            let child = std::process::Command::new("cloudflared")
                .args([
                    "tunnel",
                    "--no-autoupdate",
                    "--url",
                    &format!("http://127.0.0.1:{port}"),
                ])
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::piped())
                .spawn();
            match child {
                Ok(mut c) => {
                    use std::io::BufRead;
                    let err = c.stderr.take().expect("piped");
                    for line in std::io::BufReader::new(err).lines().map_while(Result::ok) {
                        if let Some(url) = find_tunnel_url(&line) {
                            (state.log)(&format!("serve: tunnel {url}"));
                            *state.tunnel_url.lock().unwrap() = Some(url.clone());
                            announce(&state.cfg, &state.log, json!({"url": url}));
                        }
                    }
                    let _ = c.wait();
                    (state.log)("serve: the tunnel exited; restarting");
                }
                Err(e) => (state.log)(&format!("serve: cloudflared: {e}")),
            }
            std::thread::sleep(Duration::from_secs(5));
        })
        .expect("tunnel thread");
}

/// The `https://*.trycloudflare.com` name in a cloudflared banner line, if any.
pub fn find_tunnel_url(line: &str) -> Option<String> {
    let i = line.find("https://")?;
    let rest = &line[i..];
    let end = rest
        .find(|c: char| c.is_whitespace() || c == '|' || c == '"')
        .unwrap_or(rest.len());
    let url = &rest[..end];
    url.ends_with(".trycloudflare.com").then(|| url.to_string())
}

/// Tell the Studio Worker this pod's tunnel name (`POST $STUDIO_API/api/pod/announce`, bearer
/// `STUDIO_SERVE_TOKEN`). A few tries: the Worker records the pod before the box boots, but
/// a request can still fail on the box's first network seconds. Best effort.
pub fn announce(cfg: &ServeConfig, log: &Log, body: Value) {
    let (Some(api), Some(token)) = (&cfg.api, &cfg.token) else {
        log("serve: announce: no STUDIO_API / STUDIO_SERVE_TOKEN");
        return;
    };
    let url = format!("{api}/api/pod/announce");
    for attempt in 1..=5 {
        match ureq::post(&url)
            .set("Authorization", &format!("Bearer {token}"))
            .set("User-Agent", "fastvideo-studio-worker/1")
            .set("Content-Type", "application/json")
            .timeout(Duration::from_secs(20))
            .send_string(&body.to_string())
        {
            Ok(r) => {
                log(&format!("serve: announced to the Studio ({})", r.status()));
                return;
            }
            Err(ureq::Error::Status(code, _)) => {
                log(&format!("serve: announce: HTTP {code} (attempt {attempt})"));
                if code == 401 || code == 400 {
                    return;
                }
            }
            Err(e) => log(&format!("serve: announce: {e} (attempt {attempt})")),
        }
        std::thread::sleep(Duration::from_secs(3 * attempt));
    }
}

#[cfg(test)]
mod tunnel_tests {
    use super::*;

    #[test]
    fn tunnel_urls_are_read_from_cloudflared_banners() {
        let l = "2026-12-07T10:00:00Z INF |  https://quiet-fox-lake.trycloudflare.com                                 |";
        assert_eq!(
            find_tunnel_url(l).as_deref(),
            Some("https://quiet-fox-lake.trycloudflare.com")
        );
        assert_eq!(
            find_tunnel_url("INF Visit https://www.cloudflare.com/website-terms/"),
            None
        );
        assert_eq!(find_tunnel_url("no url here"), None);
    }
}

/// A session for another model restarts fv-serve (it keeps one model
/// resident), which would kill the sessions already on it: refuse instead,
/// naming them.
/// Can this pod do what a WebRTC publish needs: send UDP out and get a reply back? A STUN
/// binding request to two public servers; the mapped address is the pod's public IP. A live
/// stream's WHIP publish to Cloudflare Stream failed with `NegotiationTimeout` (2026-12-05).
pub fn netcheck() -> Value {
    let targets = [("stun.cloudflare.com", 3478u16), ("stun.l.google.com", 19302u16)];
    let results: Vec<Value> = targets
        .iter()
        .map(|(h, p)| {
            let mut r = stun_binding(&format!("{h}:{p}"), Duration::from_secs(3));
            r["server"] = json!(format!("{h}:{p}"));
            r
        })
        .collect();
    let ok = results.iter().any(|r| r["ok"] == true);
    json!({"udp_out": ok, "stun": results})
}

/// The WHIP exchange a stream makes, without the media: create a Cloudflare Stream live input
/// (the Studio's `CLOUDFLARE_ACCOUNT_ID` / `CLOUDFLARE_API_TOKEN`, handed to the pod as `FV_CF_*`), POST a minimal send-only H264 offer to its WHIP URL,
/// report the answer's status and its ICE candidates, then delete both. Diagnoses why a pod's
/// WebRTC peer never sends an ICE check (peer_bytes_tx 0 for the whole 30 s negotiation).
pub fn whip_probe() -> Value {
    let (Ok(acct), Ok(tok)) = (std::env::var("FV_CF_ACCOUNT_ID"), std::env::var("FV_CF_STREAM_API_TOKEN")) else {
        return json!({"ok": false, "error": "FV_CF_ACCOUNT_ID / FV_CF_STREAM_API_TOKEN are not set on this pod"});
    };
    let agent = crate::httpc::agent(Duration::from_secs(20));
    let api = format!("https://api.cloudflare.com/client/v4/accounts/{acct}/stream/live_inputs");
    let created = agent
        .post(&api)
        .set("Authorization", &format!("Bearer {tok}"))
        .set("Content-Type", "application/json")
        .send_string(&json!({"meta": {"name": "studio-whip-probe"}, "recording": {"mode": "off"}}).to_string());
    let live: Value = match created {
        Ok(r) => serde_json::from_str(&r.into_string().unwrap_or_default()).unwrap_or(Value::Null),
        Err(e) => return json!({"ok": false, "step": "create live input", "error": e.to_string()}),
    };
    let uid = live["result"]["uid"].as_str().unwrap_or("").to_string();
    let url = live["result"]["webRTC"]["url"].as_str().unwrap_or("").to_string();
    let mut out = json!({"ok": false, "live_input": uid, "whip_url_host": url.split('/').nth(2)});
    if !url.is_empty() {
        let fp: Vec<String> = (0..32).map(|i| format!("{:02X}", (i * 7 + 3) % 251)).collect();
        let (local_ufrag, local_pwd) = (random_hex(4), random_hex(12));
        let offer = format!(
            "v=0\r\no=- 4611731400430051336 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\na=group:BUNDLE 0\r\n\
             a=msid-semantic: WMS\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\nc=IN IP4 0.0.0.0\r\n\
             a=rtcp:9 IN IP4 0.0.0.0\r\na=ice-ufrag:{}\r\na=ice-pwd:{}\r\na=ice-options:trickle\r\n\
             a=fingerprint:sha-256 {}\r\na=setup:actpass\r\na=mid:0\r\na=sendonly\r\na=rtcp-mux\r\n\
             a=rtpmap:96 H264/90000\r\na=fmtp:96 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f\r\n\
             a=ssrc:1234567 cname:probe\r\n",
            local_ufrag,
            local_pwd,
            fp.join(":")
        );
        match agent.post(&url).set("Content-Type", "application/sdp").send_string(&offer) {
            Ok(r) => {
                let status = r.status();
                let location = r.header("Location").map(str::to_string);
                let answer = r.into_string().unwrap_or_default();
                let cands: Vec<&str> = answer.lines().map(str::trim).filter(|l| l.starts_with("a=candidate:")).collect();
                let lite = answer.lines().any(|l| l.trim() == "a=ice-lite");
                out["whip_status"] = json!(status);
                out["ice_lite"] = json!(lite);
                out["candidates"] = json!(cands);
                out["answer_lines"] = json!(answer.lines().map(str::trim).filter(|l| l.starts_with("a=ice") || l.starts_with("a=setup") || l.starts_with("a=candidate") || l.starts_with("c=") || l.starts_with("m=")).collect::<Vec<_>>());
                out["ok"] = json!(true);
                // The check a peer would send: an authenticated ICE binding request to each
                // candidate. A reply means UDP reaches Cloudflare and back; silence means it does not.
                let attr = |name: &str| answer.lines().map(str::trim).find_map(|l| l.strip_prefix(name)).map(str::to_string);
                if let (Some(ru), Some(rp)) = (attr("a=ice-ufrag:"), attr("a=ice-pwd:")) {
                    let mut seen = std::collections::HashSet::new();
                    let mut checks = Vec::new();
                    for c in &cands {
                        let t: Vec<&str> = c.split_whitespace().collect();
                        if t.len() < 6 || t[2] != "udp" || !seen.insert(format!("{}:{}", t[4], t[5])) {
                            continue;
                        }
                        let addr = format!("{}:{}", t[4], t[5]);
                        let mut r = ice_check(&addr, &format!("{ru}:{local_ufrag}"), rp.as_bytes(), Duration::from_secs(4));
                        r["candidate"] = json!(addr);
                        checks.push(r);
                    }
                    out["ice_checks"] = json!(checks);
                }
                if let Some(loc) = location {
                    let base = url.split('/').take(3).collect::<Vec<_>>().join("/");
                    let del = if loc.starts_with("http") { loc } else { format!("{base}{loc}") };
                    let _ = agent.delete(&del).call();
                }
            }
            Err(e) => out["error"] = json!(format!("whip offer: {e}")),
        }
    }
    if !uid.is_empty() {
        let del = agent.delete(&format!("{api}/{uid}")).set("Authorization", &format!("Bearer {tok}")).call();
        out["live_input_deleted"] = json!(del.is_ok());
    }
    out
}

fn crc32(data: &[u8]) -> u32 {
    let mut crc = 0xFFFF_FFFFu32;
    for b in data {
        crc ^= *b as u32;
        for _ in 0..8 {
            crc = if crc & 1 != 0 { (crc >> 1) ^ 0xEDB8_8320 } else { crc >> 1 };
        }
    }
    !crc
}

/// An ICE connectivity check (RFC 8445): a STUN binding request with USERNAME, PRIORITY,
/// ICE-CONTROLLING, MESSAGE-INTEGRITY (HMAC-SHA1 keyed with the remote password) and FINGERPRINT.
pub fn ice_check_request(username: &str, key: &[u8], tid: &[u8; 12]) -> Vec<u8> {
    use hmac::{Hmac, Mac};
    let mut attrs: Vec<u8> = Vec::new();
    let mut push = |attrs: &mut Vec<u8>, ty: u16, val: &[u8]| {
        attrs.extend_from_slice(&ty.to_be_bytes());
        attrs.extend_from_slice(&(val.len() as u16).to_be_bytes());
        attrs.extend_from_slice(val);
        attrs.extend(std::iter::repeat(0u8).take((4 - val.len() % 4) % 4));
    };
    push(&mut attrs, 0x0006, username.as_bytes());
    push(&mut attrs, 0x0024, &1_845_501_695u32.to_be_bytes());
    push(&mut attrs, 0x802A, &0x0102_0304_0506_0708u64.to_be_bytes());
    let header = |len: usize| {
        let mut h = vec![0u8, 1];
        h.extend_from_slice(&(len as u16).to_be_bytes());
        h.extend_from_slice(&[0x21, 0x12, 0xA4, 0x42]);
        h.extend_from_slice(tid);
        h
    };
    // MESSAGE-INTEGRITY covers the message up to itself with the length counting it (+24).
    let mut msg = header(attrs.len() + 24);
    msg.extend_from_slice(&attrs);
    let mut mac = <Hmac<sha1::Sha1> as Mac>::new_from_slice(key).expect("hmac accepts any key length");
    mac.update(&msg);
    let mi = mac.finalize().into_bytes();
    push(&mut attrs, 0x0008, &mi);
    // FINGERPRINT covers the message up to itself with the length counting it (+8).
    let mut msg = header(attrs.len() + 8);
    msg.extend_from_slice(&attrs);
    let fp = crc32(&msg) ^ 0x5354_554E;
    push(&mut attrs, 0x8028, &fp.to_be_bytes());
    let mut out = header(attrs.len());
    out.extend_from_slice(&attrs);
    out
}

/// Send an ICE check to `addr` (retransmitting) and report the reply, if any.
pub fn ice_check(addr: &str, username: &str, key: &[u8], wait: Duration) -> Value {
    use std::net::{ToSocketAddrs, UdpSocket};
    let Some(to) = addr.to_socket_addrs().ok().and_then(|mut a| a.next()) else {
        return json!({"reply": false, "error": "bad address"});
    };
    let sock = match UdpSocket::bind("0.0.0.0:0") {
        Ok(s) => s,
        Err(e) => return json!({"reply": false, "error": format!("bind: {e}")}),
    };
    let _ = sock.set_read_timeout(Some(Duration::from_millis(500)));
    let t0 = std::time::Instant::now();
    let mut sent = 0;
    let mut buf = [0u8; 1500];
    while t0.elapsed() < wait {
        let mut tid = [0u8; 12];
        tid.copy_from_slice(&random_hex(6).as_bytes()[..12]);
        if sock.send_to(&ice_check_request(username, key, &tid), to).is_err() {
            break;
        }
        sent += 1;
        if let Ok((n, from)) = sock.recv_from(&mut buf) {
            let ty = u16::from_be_bytes([buf[0], buf[1]]);
            return json!({"reply": true, "from": from.to_string(), "stun_type": format!("0x{ty:04x}"),
                          "meaning": match ty { 0x0101 => "binding success", 0x0111 => "binding error", _ => "other" },
                          "bytes": n, "after_ms": t0.elapsed().as_millis() as u64, "sent": sent});
        }
    }
    json!({"reply": false, "sent": sent, "waited_ms": t0.elapsed().as_millis() as u64})
}

/// One STUN binding request (RFC 5389) to `server` and the XOR-MAPPED-ADDRESS of the reply.
pub fn stun_binding(server: &str, wait: Duration) -> Value {
    use std::net::{ToSocketAddrs, UdpSocket};
    let Some(addr) = server.to_socket_addrs().ok().and_then(|mut a| a.find(|a| a.is_ipv4())) else {
        return json!({"ok": false, "error": "dns: no IPv4 address"});
    };
    let sock = match UdpSocket::bind("0.0.0.0:0") {
        Ok(s) => s,
        Err(e) => return json!({"ok": false, "error": format!("bind: {e}")}),
    };
    let _ = sock.set_read_timeout(Some(wait));
    let mut req = vec![0u8, 1, 0, 0, 0x21, 0x12, 0xA4, 0x42];
    req.extend_from_slice(&random_hex(6).as_bytes()[..12]);
    if let Err(e) = sock.send_to(&req, addr) {
        return json!({"ok": false, "error": format!("send: {e}")});
    }
    let mut buf = [0u8; 1500];
    let n = match sock.recv_from(&mut buf) {
        Ok((n, _)) => n,
        Err(e) => return json!({"ok": false, "error": format!("no reply in {} s: {e}", wait.as_secs())}),
    };
    let mut i = 20;
    while i + 4 <= n {
        let (t, l) = (u16::from_be_bytes([buf[i], buf[i + 1]]), u16::from_be_bytes([buf[i + 2], buf[i + 3]]) as usize);
        if t == 0x0020 && l >= 8 && i + 4 + l <= n {
            let port = u16::from_be_bytes([buf[i + 6], buf[i + 7]]) ^ 0x2112;
            let ip = [buf[i + 8] ^ 0x21, buf[i + 9] ^ 0x12, buf[i + 10] ^ 0xA4, buf[i + 11] ^ 0x42];
            return json!({"ok": true, "mapped": format!("{}.{}.{}.{}:{port}", ip[0], ip[1], ip[2], ip[3])});
        }
        i += 4 + l + ((4 - l % 4) % 4);
    }
    json!({"ok": true, "mapped": null, "note": "a reply without a mapped address"})
}

/// `POST /warm {model}` starts staging the model's trees and starting its fv-serve on a thread
/// and answers at once; `GET /warm/<model>` reports `{state: loading | ready | failed, …}`, while
/// loading with `phase: downloading | staging | loading` and the R2 fetch's `download` progress.
/// An h3 / fastwan model is warmed weights-only (`weights_only: true` when ready). A repeat on a
/// warm-up that is loading, or ready and still holding, answers that entry (200): idempotent.
/// Opening a live stream or a segment session on a cold model used to hold the request for the
/// whole load, past RunPod's 120 s proxy limit (a 524, the Worker's 503).
fn handle_warm(state: &Arc<State>, mut req: Request, method: Method, path: &str) {
    if method == Method::Get {
        let id = path.strip_prefix("/warm/").unwrap_or("");
        let cur = state.warming.lock().unwrap().get(id).cloned();
        return match cur {
            Some(v) => reply(req, 200, &state.warm_view(v)),
            None => reply(req, 404, &json!({"error": "no warm-up for this model"})),
        };
    }
    if method != Method::Post || path != "/warm" {
        return reply(req, 405, &json!({"error": "method not allowed"}));
    }
    let body = match read_body(&mut req) {
        Ok(b) if b.is_object() => b,
        Ok(_) => return reply(req, 400, &json!({"error": "the body must be a JSON object"})),
        Err(e) => return reply(req, 400, &json!({"error": e})),
    };
    let model_id = body.get("model").map(py_str).unwrap_or_default();
    let (code, v) = warm_begin(state, &model_id);
    reply(req, code, &v)
}

/// What a warm-up of `model` would take from under something else on the pod: a job running or
/// queued, an open stream or segment session, a story still going, on another model. Staging can
/// evict that model's weights and stop every engine, and starting an engine can take another's
/// memory or its sidecar: a warm-up for the next model killed a running story's engine
/// (2026-12-12, `docs/runs/2026-12-12-runpod-6000s-modes`). A warm-up of the model already in
/// use disturbs nothing.
fn warm_conflict(state: &Arc<State>, model: &crate::catalog::Model) -> Option<Value> {
    let mut others: Vec<String> = Vec::new();
    {
        let jobs = state.jobs.lock().unwrap();
        let mut ids: Vec<String> = state.queue.lock().unwrap().iter().cloned().collect();
        ids.extend(state.running.lock().unwrap().clone());
        for id in ids {
            if let Some(j) = jobs.get(&id) {
                let m = j.input.get("model").map(py_str).unwrap_or_default();
                if m != model.id && j.input.get("op").map(py_str).is_none_or(|op| op == "generate") {
                    others.push(format!("job {id} on {m}"));
                }
            }
        }
    }
    for (id, (_, m)) in state.live.lock().unwrap().iter() {
        if *m != model.id {
            others.push(format!("live stream {id} on {m}"));
        }
    }
    for (id, (_, m)) in state.seg_streams.lock().unwrap().iter() {
        if *m != model.id {
            others.push(format!("segment stream {id} on {m}"));
        }
    }
    for (id, st) in state.h3_streams.lock().unwrap().iter() {
        if st.model != model.id {
            others.push(format!("segment stream {id} on {}", st.model));
        }
    }
    for (id, g) in state.stories.lock().unwrap().iter() {
        let g = g.lock().unwrap();
        if g.cfg.model != model.id && !matches!(g.state, crate::story::State::Stopped | crate::story::State::Ended) {
            others.push(format!("story {id} on {}", g.cfg.model));
        }
    }
    if others.is_empty() {
        return None;
    }
    others.sort();
    others.dedup();
    Some(json!({
        "error": format!("the pod is busy with {}: warming {} now would take its engine or its weights; warm it when that is done", others.join(", "), model.id),
        "where": "engine",
        "busy": others,
    }))
}

/// Nothing is running or waiting to run: an engine can be started without taking the GPU from
/// a job.
fn pod_idle(state: &Arc<State>) -> bool {
    state.running.lock().unwrap().is_none() && state.queue.lock().unwrap().is_empty()
}

/// Start a model's warm-up on a thread (`POST /warm`, and the boot's pre-warm): the answer's
/// status and body. A fastvideo-rs model is staged and its fv-serve started. An h3 / fastwan
/// model has its weights fetched and staged and then, when the pod is idle, its engine started
/// at the recipe's defaults (`Worker::start_resident`), so the first job, segment or story at
/// those defaults starts on a resident model instead of paying the load itself (the first
/// segment after a "ready" warm-up took 146 s on h3-plug4, 2026-12-12). With a job in the way
/// the engine is left for that job to start (`weights_only: true`), as before. longlive-rs and
/// ltx-rs models are staged only: their CLI loads per job.
fn warm_begin(state: &Arc<State>, model_id: &str) -> (u16, Value) {
    let Some((engine, model)) = ["fastvideo", "h3", "fastwan", "longlive", "ltx"]
        .iter()
        .find_map(|e| state.worker.catalog.model(e, model_id).map(|m| (e.to_string(), m.clone())))
    else {
        return (400, json!({"error": format!("unknown model {}", crate::py::py_str_repr(model_id))}));
    };
    if engine == "fastvideo" {
        if let Some(c) = session_open(state, |s| s["model"] == model.id.as_str()) {
            return (409, c);
        }
    }
    {
        let mut w = state.warming.lock().unwrap();
        if let Some(cur) = w.get(&model.id) {
            if cur["state"] == "loading" {
                return (200, cur.clone());
            }
        }
        // Checked under the warm-ups' lock, so two warm-ups cannot both pass it; and before
        // "still ready", since the warm-up in flight may be taking this model's engine over.
        if let Some(other) = w.iter().find(|(id, v)| **id != model.id && v["state"] == "loading").map(|(id, _)| id.clone()) {
            return (409, json!({"error": format!("{other} is warming: one warm-up at a time (they share the disk and the GPU)"), "where": "engine", "busy": [format!("warm-up of {other}")]}));
        }
        if let Some(cur) = w.get(&model.id) {
            // A finished warm-up stays ready while what it made is still there (the engine
            // holding the model; the weights linked). The Worker and the page ask again before
            // every story, stream and segment, and restarting here turned a ready model back
            // into `loading`: every story start answered "not ready yet: loading the model"
            // (2026-12-09). A failed one, or a model since swapped out, is warmed again.
            if cur["state"] == "ready" && warm_holds(state, &engine, &model, cur) {
                return (200, cur.clone());
            }
        }
        if let Some(c) = warm_conflict(state, &model) {
            return (409, c);
        }
        w.insert(
            model.id.clone(),
            json!({"model": model.id, "state": "loading", "started_at": now_s()}),
        );
    }
    let st = Arc::clone(state);
    let id = model.id.clone();
    let model_id = model.id.clone();
    let started = now_s();
    let spawned = std::thread::Builder::new().name("serve-warm".into()).spawn(move || {
        // The engine's progress records (`stage`: staging | loading, `detail`) land on the
        // warm-up's entry, so `GET /warm/<model>` can say what the minutes are spent on.
        let (st_p, id_p) = (Arc::clone(&st), id.clone());
        let progress = move |v: &Value| {
            if let Some(cur) = st_p.warming.lock().unwrap().get_mut(&id_p) {
                cur["progress"] = json!({"stage": v["stage"], "detail": v["detail"], "elapsed_s": v["elapsed_s"]});
            }
        };
        let result = if engine == "fastvideo" {
            st.worker.fastvideo_serve(&id, Some(&progress)).map(|(_, load_s)| (load_s, false, 0.0))
        } else {
            st.worker
                .weights
                .ensure_model(&model.trees, &model.stage, Some(&|d: &str| progress(&json!({"stage": "staging", "detail": d}))), Some(&|| st.worker.sidecars.stop_all()))
                .and_then(|staged| {
                    // The engine too, when it keeps one resident and nothing is in its way.
                    if st.worker.resident_key(&engine, &model).is_none() || !pod_idle(&st) || warm_conflict(&st, &model).is_some() {
                        return Ok((0.0, true, staged.stage_s));
                    }
                    let report = crate::progress::Reporter::new(Some(&progress), &engine, &model.id);
                    report.force("loading");
                    st.worker.start_resident(&engine, &model, &report).map(|load_s| (load_s, false, staged.stage_s))
                })
        };
        let out = match result {
            Ok((load_s, weights_only, stage_s)) => json!({
                "model": id, "state": "ready", "load_s": crate::py::round_to(load_s, 1),
                "stage_s": crate::py::round_to(stage_s, 1),
                "warm_clip_s": st.worker.warm_clip_s(&id).filter(|_| load_s > 0.0 && !weights_only).map(|s| crate::py::round_to(s, 1)),
                "weights_only": weights_only,
                "elapsed_s": crate::py::round_to(now_s() - started, 1),
            }),
            Err(e) => {
                let mut v = e.to_output();
                v["model"] = json!(id);
                v["state"] = json!("failed");
                v["elapsed_s"] = json!(crate::py::round_to(now_s() - started, 1));
                v
            }
        };
        (st.log)(&format!("serve: warm {id}: {} {}", out["state"], if out["state"] == "ready" { format!("(staged {} s, loaded {} s{})", out["stage_s"], out["load_s"], if out["weights_only"] == true { ", weights only" } else { "" }) } else { String::new() }));
        st.warming.lock().unwrap().insert(id, out);
    });
    if let Err(e) = spawned {
        state.warming.lock().unwrap().remove(&model_id);
        return (500, json!({"error": format!("warm thread: {e}")}));
    }
    (202, json!({"model": model_id, "state": "loading", "started_at": started}))
}

/// `STUDIO_PREWARM="model[,model…]"`: warm these as soon as the pod serves, one after another,
/// so their weights are on the disk (and the first one's engine resident) before anyone asks.
/// A model the pod is busy for, or that fails, is skipped: the next request warms it as usual.
fn prewarm(state: Arc<State>, models: Vec<String>) {
    for m in models {
        if state.stop.load(Ordering::SeqCst) {
            return;
        }
        let (code, v) = warm_begin(&state, &m);
        (state.log)(&format!("serve: prewarm {m}: {code} {}", v.get("state").or(v.get("error")).map(py_str).unwrap_or_default()));
        if code != 202 {
            continue;
        }
        while !state.stop.load(Ordering::SeqCst) && state.warming.lock().unwrap().get(&m).is_some_and(|w| w["state"] == "loading") {
            std::thread::sleep(Duration::from_millis(500));
        }
    }
}

/// The models of `STUDIO_PREWARM`, in order, without repeats or blanks.
pub fn prewarm_list(v: Option<&str>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for m in v.unwrap_or("").split([',', ' ']).map(str::trim).filter(|m| !m.is_empty()) {
        if !out.iter().any(|x| x == m) {
            out.push(m.to_string());
        }
    }
    out
}

/// Whether a ready warm-up still holds: a fastvideo-rs model resident in its fv-serve; an
/// h3 / fastwan model's trees linked and, when the warm-up started its engine, that engine
/// still up for the same recipe (`weights_only` warm-ups hold on the weights alone).
fn warm_holds(state: &Arc<State>, engine: &str, model: &crate::catalog::Model, entry: &Value) -> bool {
    if engine == "fastvideo" {
        return crate::engines::fastvideo::is_resident(
            &state.worker.sidecars,
            model,
            state.worker.cfg.fv_fake,
        );
    }
    if !state.worker.weights.model_present(&model.trees, &model.stage) {
        return false;
    }
    if entry["weights_only"] != false {
        return true;
    }
    match state.worker.resident_key(engine, model) {
        Some(key) => state.worker.sidecars.holding(engine, &key).is_some(),
        None => false,
    }
}

/// Whether a session's `DELETE` left nothing running: fv-serve closed it, no longer knew it, or is
/// itself gone (502, `forward`), its sessions with it.
fn stopped(code: u16) -> bool {
    (200..300).contains(&code) || matches!(code, 404 | 502)
}

impl State {
    fn note_opened(&self, id: &str, prompt: &str) {
        let rec = Opened { at: now_s(), prompt: prompt.chars().take(300).collect(), segments: Vec::new() };
        self.opened.lock().unwrap().insert(id.to_string(), rec);
    }

    /// A segment the page asked for: a page that reloads finds them all in `GET /sessions`.
    fn note_segment(&self, stream_id: &str, body: &Value, answer: &Value) {
        if !self.opened.lock().unwrap().contains_key(stream_id) {
            self.note_opened(stream_id, body["prompt"].as_str().unwrap_or_default());
        }
        if let Some(o) = self.opened.lock().unwrap().get_mut(stream_id) {
            o.segments.push(json!({
                "id": answer["id"], "index": body["segment_index"], "prompt": body["prompt"],
                "reset": body["reset"] == true, "planned_duration_sec": answer["planned_duration_sec"],
            }));
        }
    }

    /// Stories that ended stay readable until the next one starts.
    fn drop_ended_stories(&self) {
        self.stories.lock().unwrap().retain(|_, g| !story_over(&g.lock().unwrap()));
    }

    /// The sessions that are open: live streams, segment streams and stories, oldest first.
    fn sessions(&self) -> Vec<Value> {
        self.prune_sessions(); // one that ended by itself holds nothing
        let mut found: Vec<(String, &str, String)> = Vec::new();
        for (id, (_, m)) in self.live.lock().unwrap().iter() {
            found.push((id.clone(), "live", m.clone()));
        }
        for (id, (_, m)) in self.seg_streams.lock().unwrap().iter() {
            found.push((id.clone(), "segments", m.clone()));
        }
        for (id, st) in self.h3_streams.lock().unwrap().iter() {
            found.push((id.clone(), "segments", st.model.clone()));
        }
        let mut out = Vec::new();
        {
            // A story renders through a segment stream of its own id: that one is the story.
            let stories = self.stories.lock().unwrap();
            found.retain(|(id, _, _)| !stories.contains_key(id) && !id.starts_with("story_"));
            for (id, g) in stories.iter() {
                let g = g.lock().unwrap();
                if !story_over(&g) {
                    out.push(json!({"id": id, "kind": "story", "model": g.cfg.model, "title": g.title,
                        "state": g.state, "segment_count": g.segments.len()}));
                }
            }
        }
        let opened = self.opened.lock().unwrap().clone();
        for (id, kind, model) in found {
            let mut v = json!({"id": id, "kind": kind, "model": model});
            if let (Some(o), "segments") = (opened.get(&id), kind) {
                v["segment_count"] = json!(o.segments.len());
                v["segments"] = json!(o.segments);
            }
            out.push(v);
        }
        for v in &mut out {
            if let Some(o) = v["id"].as_str().and_then(|id| opened.get(id)) {
                v["prompt"] = json!(o.prompt);
                v["started_at"] = json!(o.at);
            }
        }
        out.sort_by(|a, b| a["started_at"].as_f64().unwrap_or(0.0).total_cmp(&b["started_at"].as_f64().unwrap_or(0.0)));
        let open: HashSet<&str> = out.iter().filter_map(|v| v["id"].as_str()).collect();
        self.opened.lock().unwrap().retain(|id, _| open.contains(id.as_str()));
        out
    }
}

fn story_over(g: &crate::story::Story) -> bool {
    matches!(g.state, crate::story::State::Stopped | crate::story::State::Ended)
}

/// One session at a time on a pod: what a new one is refused with (409) while another is open.
/// `beside` says which open session is not in the way: the asking stream itself, for its next segment.
fn session_open(state: &Arc<State>, beside: impl Fn(&Value) -> bool) -> Option<Value> {
    let open: Vec<Value> = state.sessions().into_iter().filter(|s| !beside(s)).collect();
    let first = open.first()?;
    let kind = match first["kind"].as_str() {
        Some("live") => "live stream",
        Some("segments") => "segment stream",
        _ => "story",
    };
    Some(json!({
        "error": format!(
            "a {kind} is open on this pod ({} on {}): stop it before starting another session",
            first["id"].as_str().unwrap_or_default(),
            first["model"].as_str().unwrap_or_default()
        ),
        "where": "session",
        "sessions": open,
    }))
}

/// `GET /sessions` (what is open on this pod) and `DELETE /sessions/{id}` (stop it, whichever kind).
fn handle_sessions(state: &Arc<State>, req: Request, method: Method, path: &str) {
    let id = path.strip_prefix("/sessions").unwrap_or("").trim_matches('/');
    match (&method, id) {
        (Method::Get, "") => reply(req, 200, &json!({"sessions": state.sessions()})),
        (Method::Delete, id) if !id.is_empty() => {
            let open = state.sessions();
            let kind = open.iter().find(|s| s["id"] == id).and_then(|s| s["kind"].as_str()).map(str::to_string);
            match kind.as_deref() {
                Some("live") => handle_streams(state, req, method, &format!("/streams/{id}")),
                Some("segments") => handle_segments(state, req, method, &format!("/segments/streams/{id}")),
                Some(_) => handle_story(state, req, method, &format!("/story/{id}"), ""),
                None => reply(req, 404, &json!({"error": "no such session on this pod"})),
            }
        }
        _ => reply(req, 405, &json!({"error": "method not allowed"})),
    }
}

/// Serve until the pod-hours cap (then terminate the pod and return) or
/// `stop` is set. `ready` receives the bound address once listening.
pub fn serve(
    worker: Arc<Worker>,
    cfg: ServeConfig,
    log: Log,
    stop: Arc<AtomicBool>,
    ready: Option<&dyn Fn(String)>,
) -> Result<(), String> {
    // fv-serve binds 127.0.0.1:<its port>; the same port here would let the
    // sidecar die at start with "Address already in use" on every stream.
    let fv_port = worker.cfg.ports.get("fastvideo").copied().unwrap_or(0);
    let bind_port = cfg
        .bind
        .rsplit(':')
        .next()
        .and_then(|p| p.parse::<u16>().ok());
    if bind_port == Some(fv_port) && fv_port != 0 {
        return Err(format!(
            "serve: STUDIO_SERVE_BIND {} uses fv-serve's port {fv_port}; set STUDIO_FV_PORT to another port",
            cfg.bind
        ));
    }
    let server = Server::http(&cfg.bind).map_err(|e| format!("serve: bind {}: {e}", cfg.bind))?;
    let addr = server.server_addr().to_string();
    // Up before any fv-serve, whose environment names it (`Worker::env_for`).
    let hosted = crate::livewriter::hosted_of(|k| worker.env.get(k).cloned());
    let port_of = |name: &str| worker.cfg.ports[name];
    let relay = hosted.map(|(url, token)| {
        let llama = crate::upsampler::base_url(port_of("upsampler"));
        Arc::new(crate::livewriter::Relay::new(url, token, llama, log.clone()))
    });
    let _listener = match &relay {
        Some(r) => Some(crate::livewriter::Listener::start(r.clone(), port_of("live_writer"))?),
        None => None,
    };
    let state = Arc::new(State {
        worker,
        jobs: Mutex::new(HashMap::new()),
        order: Mutex::new(VecDeque::new()),
        queue: Mutex::new(VecDeque::new()),
        wake: Condvar::new(),
        running: Mutex::new(None),
        live: Mutex::new(HashMap::new()),
        writer: Mutex::new(None),
        relay,
        seg_streams: Mutex::new(HashMap::new()),
        warming: Mutex::new(HashMap::new()),
        seg_urls: Mutex::new(HashMap::new()),
        h3_streams: Mutex::new(HashMap::new()),
        h3_segs: Mutex::new(HashMap::new()),
        opened: Mutex::new(HashMap::new()),
        stories: Mutex::new(HashMap::new()),
        stop: AtomicBool::new(false),
        jobs_done: AtomicU64::new(0),
        started: now_s(),
        log: log.clone(),
        cfg: cfg.clone(),
        tunnel_url: Mutex::new(None),
    });
    if cfg.tunnel {
        tunnel(Arc::clone(&state), bind_port.unwrap_or(8000));
    }
    log(&format!(
        "serve: listening on {addr} ({} auth), pod cap {:.2} h",
        if cfg.token.is_some() { "token" } else { "no" },
        cfg.pod_hours
    ));
    if let Some(r) = ready {
        r(addr.clone());
    }
    let jobs_thread = {
        let st = Arc::clone(&state);
        std::thread::Builder::new()
            .name("serve-jobs".into())
            .spawn(move || st.run_jobs())
            .map_err(|e| format!("serve: jobs thread: {e}"))?
    };
    // The boot's pre-warm (`STUDIO_PREWARM`): detached, it stops with the server.
    if !cfg.prewarm.is_empty() {
        let (st, models) = (Arc::clone(&state), cfg.prewarm.clone());
        log(&format!("serve: prewarm {}", models.join(", ")));
        std::thread::Builder::new()
            .name("serve-prewarm".into())
            .spawn(move || prewarm(st, models))
            .map_err(|e| format!("serve: prewarm thread: {e}"))?;
    }
    let deadline = state.started + cfg.pod_hours * 3600.0;
    let mut capped = false;
    while !stop.load(Ordering::SeqCst) {
        if now_s() >= deadline {
            log(&format!(
                "serve: the {:.2} h pod cap is up: stopping",
                cfg.pod_hours
            ));
            capped = true;
            break;
        }
        match server.recv_timeout(Duration::from_millis(250)) {
            Ok(Some(req)) => handle(&state, req),
            Ok(None) => {}
            Err(e) => {
                log(&format!("serve: recv: {e}"));
                std::thread::sleep(Duration::from_millis(100));
            }
        }
    }
    state.stop.store(true, Ordering::SeqCst);
    state.wake.notify_all();
    state.worker.sidecars.stop_all();
    let _ = jobs_thread.join();
    if capped {
        terminate_pod(&cfg, &log);
    }
    Ok(())
}
