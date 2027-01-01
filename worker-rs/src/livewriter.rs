//! The live streams' writer (docs/pod-mode.md "Who writes"): a loopback relay between fv-serve's
//! director and whoever writes the next segment. For a model the catalog marks
//! `"live_writer": "hosted"` the Studio Worker writes it (`STUDIO_LIVE_WRITER_URL`, with the
//! pod's own token: the model key stays on the Worker), and llama-server on this GPU does when
//! that fails. For every other model llama-server writes.

use crate::Log;
use serde_json::{json, Value};
use std::io::Read;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tiny_http::{Header, Method, Request, Response, Server};

/// `STUDIO_LIVE_WRITER_PORT`
pub const DEFAULT_PORT: u16 = 18082;
/// The Studio Worker gives Claude 9 s.
const HOSTED_TIMEOUT: Duration = Duration::from_secs(10);
/// With the hosted attempt before it, still within the 60 s fv-serve gives a local writer.
const LOCAL_TIMEOUT: Duration = Duration::from_secs(48);
/// After a failure the local writer takes over for this long, so that a hosted writer that is
/// down does not cost every segment its timeout.
const REST: Duration = Duration::from_secs(60);
const BODY_LIMIT: u64 = 4 << 20;

/// The Worker's route and the pod token, when this box has both.
pub fn hosted_of(get: impl Fn(&str) -> Option<String>) -> Option<(String, String)> {
    let set = |k: &str| get(k).map(|v| v.trim().to_string()).filter(|v| !v.is_empty());
    Some((set("STUDIO_LIVE_WRITER_URL")?, set("STUDIO_SERVE_TOKEN")?))
}

/// The relay's `FV_UPSAMPLER_BASE_URL`.
pub fn base_url(port: u16) -> String {
    format!("http://127.0.0.1:{port}/v1")
}

/// Whether the catalog wants this model's live prompts written off the GPU.
pub fn wants_hosted(model: &crate::catalog::Model) -> bool {
    model.raw["live_writer"] == "hosted"
}

pub struct Relay {
    url: String,
    token: String,
    /// llama-server, `http://127.0.0.1:<port>`.
    local: String,
    rest: Duration,
    hosted: AtomicBool,
    resting: Mutex<Option<Instant>>,
    last: Mutex<Option<&'static str>>,
    log: Log,
}

impl Relay {
    pub fn new(url: String, token: String, local: String, log: Log) -> Relay {
        Relay {
            url,
            token,
            local,
            rest: REST,
            hosted: AtomicBool::new(false),
            resting: Mutex::new(None),
            last: Mutex::new(None),
            log,
        }
    }

    /// Who writes from here on: set when a live stream opens.
    pub fn prefer_hosted(&self, yes: bool) {
        self.hosted.store(yes, Ordering::SeqCst);
        *self.resting.lock().unwrap() = None;
        *self.last.lock().unwrap() = None;
    }

    /// Who wrote the last segment: `hosted` or `local`.
    pub fn last(&self) -> Option<&'static str> {
        *self.last.lock().unwrap()
    }

    /// One completion: (status, body), from the hosted writer or from llama-server.
    pub fn complete(&self, body: &[u8]) -> (u16, Value) {
        let resting = self.resting.lock().unwrap().is_some_and(|t| Instant::now() < t);
        if self.hosted.load(Ordering::SeqCst) && !resting {
            let t0 = Instant::now();
            let auth = format!("Bearer {}", self.token);
            let (code, v) = post(&self.url, body, Some(&auth), HOSTED_TIMEOUT);
            if code == 200 && crate::upsampler::content_of(Some(&v)).is_some_and(|c| !c.trim().is_empty()) {
                *self.last.lock().unwrap() = Some("hosted");
                return (code, v);
            }
            *self.resting.lock().unwrap() = Some(Instant::now() + self.rest);
            let why = v["error"].as_str().unwrap_or("no answer").chars().take(200).collect::<String>();
            (self.log)(&format!(
                "live writer: the Studio's answered {code} after {:.1} s ({why}); writing here for {} s",
                t0.elapsed().as_secs_f64(),
                self.rest.as_secs()
            ));
        }
        let r = post(&format!("{}/v1/chat/completions", self.local), body, None, LOCAL_TIMEOUT);
        if r.0 == 200 {
            *self.last.lock().unwrap() = Some("local");
        }
        r
    }

    fn handle(&self, mut req: Request) {
        let mut body = Vec::new();
        let read = req.as_reader().take(BODY_LIMIT + 1).read_to_end(&mut body);
        let (code, v) = if read.is_err() || body.len() as u64 > BODY_LIMIT {
            (400, json!({"error": "the body could not be read, or is over 4 MiB"}))
        } else {
            match (req.method(), req.url()) {
                (Method::Post, "/v1/chat/completions") => self.complete(&body),
                // The director counts the premise's tokens with llama-server's own tokenizer.
                (Method::Post, "/tokenize") => {
                    post(&format!("{}/tokenize", self.local), &body, None, LOCAL_TIMEOUT)
                }
                _ => (404, json!({"error": "no such route"})),
            }
        };
        let json_type = Header::from_bytes("Content-Type", "application/json").expect("header");
        let _ = req.respond(Response::from_string(v.to_string()).with_status_code(code).with_header(json_type));
    }
}

fn post(url: &str, body: &[u8], auth: Option<&str>, timeout: Duration) -> (u16, Value) {
    let mut r = crate::httpc::agent(timeout)
        .post(url)
        .set("Content-Type", "application/json")
        .set("User-Agent", "fastvideo-studio-worker/1");
    if let Some(a) = auth {
        r = r.set("Authorization", a);
    }
    let parse = |r: ureq::Response| {
        let code = r.status();
        let v = r.into_string().ok().and_then(|t| serde_json::from_str(&t).ok());
        match v {
            Some(v) => (code, v),
            None if code < 400 => (502, json!({"error": "the answer is not JSON"})),
            None => (code, json!({"error": "no reason given"})),
        }
    };
    match r.send_bytes(body) {
        Ok(r) | Err(ureq::Error::Status(_, r)) => parse(r),
        Err(ureq::Error::Transport(t)) => (502, json!({"error": t.kind().to_string()})),
    }
}

/// The listener, a thread per call (a segment takes seconds). It ends when dropped.
pub struct Listener {
    server: Arc<Server>,
    thread: Option<std::thread::JoinHandle<()>>,
    pub port: u16,
}

impl Listener {
    pub fn start(relay: Arc<Relay>, port: u16) -> Result<Listener, String> {
        let server = Server::http(("127.0.0.1", port)).map_err(|e| format!("live writer: port {port}: {e}"))?;
        let port = server.server_addr().to_ip().map_or(port, |a| a.port());
        let server = Arc::new(server);
        let s = server.clone();
        let thread = std::thread::Builder::new()
            .name("live-writer".into())
            .spawn(move || {
                for req in s.incoming_requests() {
                    let relay = relay.clone();
                    std::thread::spawn(move || relay.handle(req));
                }
            })
            .map_err(|e| format!("live writer: {e}"))?;
        Ok(Listener { server, thread: Some(thread), port })
    }
}

impl Drop for Listener {
    fn drop(&mut self) {
        self.server.unblock();
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    type Seen = Arc<Mutex<Vec<(String, String, String)>>>;

    /// A server that answers every request with `code` and `body`, and what it was sent.
    fn stub(code: u16, body: Value) -> (String, Arc<Server>, Seen) {
        let server = Arc::new(Server::http("127.0.0.1:0").unwrap());
        let base = format!("http://{}", server.server_addr().to_ip().unwrap());
        let seen = Seen::default();
        let (s, log) = (server.clone(), seen.clone());
        std::thread::spawn(move || {
            for mut req in s.incoming_requests() {
                let mut text = String::new();
                let _ = req.as_reader().read_to_string(&mut text);
                let auth = req.headers().iter().find(|h| h.field.equiv("Authorization"));
                let auth = auth.map(|h| h.value.to_string()).unwrap_or_default();
                log.lock().unwrap().push((req.url().to_string(), auth, text));
                let _ = req.respond(Response::from_string(body.to_string()).with_status_code(code));
            }
        });
        (base, server, seen)
    }

    fn said(s: &str) -> Value {
        json!({"choices": [{"message": {"content": s}}]})
    }

    fn relay(hosted: &str, local: &str) -> Relay {
        Relay::new(format!("{hosted}/api/live/writer"), "tok".into(), local.into(), crate::null_log())
    }

    #[test]
    fn the_hosted_writer_writes_only_for_a_model_that_asks_for_it() {
        let (h, _hs, hosted) = stub(200, said("from claude"));
        let (l, _ls, local) = stub(200, said("from llama"));
        let r = relay(&h, &l);
        assert_eq!(r.complete(b"{}").1, said("from llama"));
        assert_eq!((hosted.lock().unwrap().len(), r.last()), (0, Some("local")));
        r.prefer_hosted(true);
        assert_eq!(r.last(), None);
        assert_eq!(r.complete(br#"{"a":1}"#), (200, said("from claude")));
        assert_eq!(r.last(), Some("hosted"));
        let sent = hosted.lock().unwrap()[0].clone();
        assert_eq!(sent, ("/api/live/writer".into(), "Bearer tok".into(), r#"{"a":1}"#.into()));
        // The pod token is the Studio's business alone.
        assert_eq!(local.lock().unwrap()[0].1, "");
    }

    #[test]
    fn a_hosted_writer_that_fails_hands_over_and_is_left_alone_for_a_while() {
        for (code, body) in [(503, json!({"error": "no key"})), (200, said(" ")), (200, json!({}))] {
            let (h, _hs, hosted) = stub(code, body);
            let (l, _ls, _) = stub(200, said("from llama"));
            let mut r = relay(&h, &l);
            r.prefer_hosted(true);
            for _ in 0..3 {
                assert_eq!(r.complete(b"{}"), (200, said("from llama")));
            }
            assert_eq!((hosted.lock().unwrap().len(), r.last()), (1, Some("local")));
            r.rest = Duration::ZERO;
            r.prefer_hosted(true);
            r.complete(b"{}");
            r.complete(b"{}");
            assert_eq!(hosted.lock().unwrap().len(), 3, "asked again once it has rested");
        }
        // Nobody there at all: an error for the director, which then plays the prompt as written.
        let r = relay("http://127.0.0.1:1", "http://127.0.0.1:1");
        r.prefer_hosted(true);
        assert_eq!((r.complete(b"{}").0, r.last()), (502, None));
    }

    #[test]
    fn the_listener_serves_the_director_and_the_tokenizer() {
        let (l, _ls, local) = stub(200, said("from llama"));
        let on = Listener::start(Arc::new(relay("http://127.0.0.1:1", &l)), 0).unwrap();
        let base = base_url(on.port);
        let (code, v) = post(&format!("{base}/chat/completions"), b"{}", None, LOCAL_TIMEOUT);
        assert_eq!((code, v), (200, said("from llama")));
        let root = base.trim_end_matches("/v1").to_string();
        assert_eq!(post(&format!("{root}/tokenize"), b"{}", None, LOCAL_TIMEOUT).0, 200);
        let paths: Vec<_> = local.lock().unwrap().iter().map(|s| s.0.clone()).collect();
        assert_eq!(paths, ["/v1/chat/completions", "/tokenize"]);
        assert_eq!(post(&format!("{root}/elsewhere"), b"{}", None, LOCAL_TIMEOUT).0, 404);
        drop(on);
        assert_eq!(post(&format!("{root}/tokenize"), b"{}", None, LOCAL_TIMEOUT).0, 502);
    }

    #[test]
    fn it_needs_the_studios_address_and_the_pod_token() {
        let with = |u: &str, t: &str| {
            let (u, t) = (u.to_string(), t.to_string());
            hosted_of(move |k| Some(if k == "STUDIO_SERVE_TOKEN" { t.clone() } else { u.clone() }))
        };
        assert_eq!(with("https://s/api/live/writer", "t"), Some(("https://s/api/live/writer".into(), "t".into())));
        assert_eq!(with("", "t"), None);
        assert_eq!(with("https://s", " "), None);
    }
}
