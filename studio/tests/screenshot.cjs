#!/usr/bin/env node
// The Studio page against a mock of the Worker's API, driven by Playwright.
//
//   node studio/tests/screenshot.cjs                 H3 → FastH3 V2 → t2v, generate, wait for the
//                                                    clip, save docs/screenshot-{light,dark,phone}.png
//   node studio/tests/screenshot.cjs --family fastwan   check the form regenerates for FastWan (no screenshots)
//   node studio/tests/screenshot.cjs --family ltx       … and for LTX-2.5
//   node studio/tests/screenshot.cjs --queue            the Queue panel: list, cancel one, clear the queue,
//                                                    save docs/screenshot-queue.png
//   node studio/tests/screenshot.cjs --layout           the shell at three sizes: dock, pins, tabs, folds, the
//                                                    log and its phase records, in-place editing; saves
//                                                    docs/screenshot-{wide,log}.png
//   node studio/tests/screenshot.cjs --serve [--port N] keep the mock server up for manual use
//
// The mock walks a job through the progress stages over ~3 s and completes
// with a small real MP4 (made with ffmpeg when it is installed, else the
// committed fixture). Token: `studio-test`. No npm deps beyond the preinstalled
// playwright (`require('playwright')`).
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");
const WEB = path.join(ROOT, "web");
const CATALOG = path.join(ROOT, "..", "catalog", "catalog.json");
const DOCS = path.join(ROOT, "docs");
const TOKEN = "studio-test";
const JOB_SECONDS = 3;
const MIME = { ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".json": "application/json", ".mp4": "video/mp4", ".jpg": "image/jpeg", ".png": "image/png", ".wav": "audio/wav" };

const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : dflt; };
const FAMILY = opt("--family", "h3");
const STORY = args.includes("--story");
const LIVE = args.includes("--live");
const SEGMENTS = args.includes("--segments");
const SERVE = args.includes("--serve");
const QUEUE = args.includes("--queue");
const LAYOUT = args.includes("--layout");
const PORT = Number(opt("--port", 0));

// ---- the mock media ----------------------------------------------------------------
function makeMedia() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-mock-"));
  const mp4 = path.join(dir, "video.mp4"), jpg = path.join(dir, "thumb.jpg"), wav = path.join(dir, "audio.wav");
  try {
    execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=duration=1:size=320x180:rate=24", "-f", "lavfi", "-i", "sine=frequency=440:duration=1",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-movflags", "+faststart", "-shortest", mp4], { stdio: "pipe" });
    execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-i", mp4, "-frames:v", "1", "-q:v", "6", jpg], { stdio: "pipe" });
    execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-i", mp4, "-vn", "-ac", "2", "-ar", "32000", wav], { stdio: "pipe" });
    return { dir, mp4, jpg, wav, made: "ffmpeg" };
  } catch {
    fs.copyFileSync(path.join(__dirname, "fixtures", "test.mp4"), mp4);
    fs.copyFileSync(path.join(__dirname, "fixtures", "thumb.jpg"), jpg);
    return { dir, mp4, jpg, wav: null, made: "fixture" };
  }
}

// ---- the mock job ----------------------------------------------------------------
// Stage → the fraction of JOB_SECONDS at which it starts.
const TIMELINE = [["staging", 0.1], ["loading", 0.22], ["encoding", 0.36], ["preparing", 0.46], ["denoising", 0.52], ["decoding", 0.76], ["muxing", 0.9], ["uploading", 0.95]];

function jobView(job, now, origin) {
  const t = (now - job.started) / 1000;
  const frac = t / JOB_SECONDS;
  if (job.cancelled) return { id: job.id, status: "CANCELLED", delayTime: 300 };
  if (frac < 0.1) return { id: job.id, status: "IN_QUEUE" };
  if (frac >= 1) {
    const i = job.input, up = i.upscale ? { factor: i.upscale, width: i.width * i.upscale, height: i.height * i.upscale } : null;
    return {
      id: job.id, status: "COMPLETED", delayTime: 300, executionTime: JOB_SECONDS * 1000,
      output: {
        engine: i.engine, model: i.model, task: i.task, seed: i.seed ?? 4242, width: i.width, height: i.height, frames: i.frames, fps: 24, audio: i.engine === "h3",
        video_url: `${origin}/mock/video.mp4?job=${job.id}`, audio_url: i.engine === "h3" ? `${origin}/mock/audio.wav?job=${job.id}` : undefined,
        thumbnail_url: `${origin}/mock/thumb.jpg?job=${job.id}`, upscale: up,
        timings: { stage_s: 0.4, load_s: 0.42, encode_s: 0.3, denoise_s: 0.72, decode_s: 0.42, upscale_s: 0, mux_s: 0.15, total_s: 2.7, steps_s: [0.09, 0.09, 0.09, 0.09, 0.09, 0.09, 0.09, 0.09] },
        command: `${i.engine === "h3" ? "h3" : i.engine === "fastwan" ? "fastwan" : "fv-serve"} generate --backend cuda --variant ${i.model} --width ${i.width} --height ${i.height} --frames ${i.frames} --seed ${i.seed ?? 4242} --prompt "…"  # mock`,
        worker: { gpu: "NVIDIA RTX PRO 6000 Blackwell Server Edition", driver: "580.65.06", image: "sha-mock" },
        expires_at: new Date(now + 24 * 3600 * 1000).toISOString(),
        client: i.client,
      },
    };
  }
  let stage = "staging";
  for (const [s, at] of TIMELINE) if (frac >= at) stage = s;
  const p = { stage, elapsed_s: Math.round(t * 10) / 10, engine: job.input.engine, model: job.input.model };
  if (stage === "denoising") { p.total_steps = 8; p.step = Math.min(8, Math.floor((frac - 0.52) / 0.24 * 8) + 1); p.detail = `step ${p.step}/8`; }
  if (stage === "decoding") { p.total_frames = job.input.frames; p.frames = Math.min(job.input.frames, Math.floor((frac - 0.76) / 0.14 * job.input.frames)); }
  if (stage === "staging") p.detail = "h3-8step-mxfp8";
  return { id: job.id, status: "IN_PROGRESS", progress: p, delayTime: 300 };
}

// ---- the mock live stream: a causal stream "publishing" to a WHEP URL (the page's RTCPeerConnection is stubbed
// in the browser: it hands the video element a canvas stream, so the recorder has something to record) ----
let mockStream = null;
const mockSegs = new Map(), mockSessionStops = [];
let mockSegStream = null;
function streamView(st, origin) {
  return { id: st.id, mode: st.mode, status: { state: st.stopped ? "closed" : "streaming", output_state: st.stopped ? "ended" : "publishing" }, session: { prompt: "a fox" }, playback: { whep_url: origin + "/mock/whep" }, segments: st.segments || [], prompt_version: 1, ...(st.opened ? { writer_error: null, note: null } : {}) };
}

// ---- the mock story stream (the pod's /story, as the Worker proxies it) ----------------
// A segment is planned every 1.2 s and ready 1.5 s later; a direction lands in the next planned one.
const stories = new Map();
const mockBibleCalls = [], mockStreamCalls = [];
const mockWarm = new Map(), mockWarmCalls = [];
function storyView(st, now) {
  const t = now - st.t0, n = Math.min(Math.floor(t / 1200) + 1, st.max);
  const segments = [];
  for (let i = 0; i < n; i++) {
    const planned = i * 1200, ready = t >= planned + 1500;
    const dir = st.directions.find((d) => d.segment === i);
    segments.push({ index: i, status: ready ? "succeeded" : "running", prompt: `segment ${i}`, summary: dir ? `Turns toward: ${dir.text}` : `beat ${i}`, cut: false, expanded_by: "llm", duration_sec: 5.2, video_url: ready ? st.origin + "/mock/video.mp4" : null });
  }
  return { id: st.id, title: st.body.title || null, state: st.stopped ? "stopped" : "running", mode: st.body.script ? "script" : "director", model: st.body.generation.model,
    generation: { continuity: "last_frame" }, world: { style: st.body.world.style, entities: st.body.world.entities }, segments, queued: 0, watched: st.watched, ready: segments.filter((x) => x.status === "succeeded").length, lastEvent: 0 };
}
function storyRoute(req, res, url, body, origin, send) {
  const parts = url.pathname.replace(/^\/api\/story\/?/, "").split("/").filter(Boolean);
  if (!parts.length && req.method === "POST") {
    const b = JSON.parse(body.toString() || "{}");
    const st = { id: "story_mock1", body: b, t0: Date.now(), max: 6, origin, directions: [], watched: 0, stopped: false, events: [] };
    stories.set(st.id, st); st.events.push({ seq: 1, at_ms: 0, type: "stream.started", data: {} });
    return send(res, 201, storyView(st, Date.now()));
  }
  if (parts[0] === "snapshots" && req.method === "GET") return send(res, 200, { snapshots: [{ id: "story_old1", title: "Harbor Lights", model: "h3-plug4", segments: 7, saved_ms: Date.now() - 3600_000, state: "ended" }] });
  const st = stories.get(parts[0]);
  if (!st) return send(res, 404, { error: "the pod answered 404 on /story: no such story stream on this pod" });
  if (parts.length === 1 && req.method === "GET") return send(res, 200, storyView(st, Date.now()));
  if (parts.length === 1 && req.method === "DELETE") { st.stopped = true; const v = storyView(st, Date.now()); stories.delete(st.id); return send(res, 200, v); }
  if (parts[1] === "events") { const since = Number(url.searchParams.get("since")) || 0; return send(res, 200, { events: st.events.filter((e) => e.seq > since), last: st.events.length }); }
  if (parts[1] === "directions") {
    const d = JSON.parse(body.toString() || "{}"); const seg = Math.min(Math.floor((Date.now() - st.t0) / 1200) + 1, st.max - 1);
    st.directions.push({ text: d.text, segment: seg });
    st.events.push({ seq: st.events.length + 1, at_ms: 0, type: "direction.queued", data: { directionId: "d" + st.directions.length, channel: "api" } });
    st.events.push({ seq: st.events.length + 1, at_ms: 0, type: "direction.accepted", data: { directionId: "d" + st.directions.length, segmentIndex: seg } });
    return send(res, 202, { id: "d" + st.directions.length, state: "queued" });
  }
  if (parts[1] === "ack") { const d = JSON.parse(body.toString() || "{}"); st.watched = Math.max(st.watched, d.watched); return send(res, 200, { watched: st.watched, state: "running" }); }
  return send(res, 404, { error: "no such route" });
}

// ---- the server ----------------------------------------------------------------
// The queue's other jobs: a pod running one and holding two, one more on the serverless queue.
const T0 = Date.now();
const seeded = [
  { id: "pod_3f9a-1", backend: "pod", status: "IN_PROGRESS", stage: "denoising", engine: "h3", model: "fasth3-v2", task: "t2v", prompt: "A lighthouse keeper climbs the spiral stairs at dusk, lantern swinging, rain on the glass.", submitted: T0 - 240_000 },
  { id: "pod_3f9a-2", backend: "pod", status: "IN_QUEUE", position: 1, engine: "fastwan", model: "fastwan-1.3b", task: "t2v", prompt: "Macro shot of dew sliding down a blade of grass at sunrise.", submitted: T0 - 180_000 },
  { id: "pod_3f9a-3", backend: "pod", status: "IN_QUEUE", position: 2, engine: "h3", model: "fasth3-v2", task: "t2v", prompt: "Two kids race paper boats down a flooded street, splashing, golden hour.", submitted: T0 - 120_000 },
  { id: "rp-7c21", backend: "serverless", status: "IN_QUEUE", engine: "ltx", model: "ltx25-distill-sol", task: "t2v", prompt: "A slow dolly through a greenhouse full of hanging ferns, mist in the air.", submitted: T0 - 60_000 },
  { id: "rp-6b10", backend: "serverless", status: "COMPLETED", engine: "h3", model: "fasth3-v2", task: "t2v", prompt: "A red fox trots through fresh snow in a birch forest at dawn.", submitted: T0 - 3_600_000 },
];

function startServer(media) {
  const catalog = JSON.parse(fs.readFileSync(CATALOG, "utf8"));
  const jobs = new Map();
  let n = 0;
  const send = (res, status, data) => { res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end(JSON.stringify(data)); };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    const origin = `http://127.0.0.1:${server.address().port}`;
    if (url.pathname === "/mock/whep") { res.writeHead(201, { "Content-Type": "application/sdp", Location: "/mock/whep/1" }); res.end("v=0\r\n"); return; }
    if (url.pathname.startsWith("/mock/whep/")) { res.writeHead(200); res.end(); return; }
    if (url.pathname.startsWith("/mock/")) {
      const file = { "/mock/video.mp4": media.mp4, "/mock/thumb.jpg": media.jpg, "/mock/audio.wav": media.wav }[url.pathname];
      if (!file || !fs.existsSync(file)) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { "Content-Type": MIME[path.extname(file)], "Content-Length": fs.statSync(file).size, "Accept-Ranges": "none" });
      fs.createReadStream(file).pipe(res); return;
    }
    if (url.pathname.startsWith("/api/")) {
      if (url.pathname === "/api/catalog") return send(res, 200, catalog);
      if ((req.headers.authorization || "") !== `Bearer ${TOKEN}`) return send(res, 401, { error: "unlock the studio with its token" });
      const body = await new Promise((r) => { const c = []; req.on("data", (d) => c.push(d)); req.on("end", () => r(Buffer.concat(c))); });
      if (url.pathname === "/api/health") return send(res, 200, { label: "mock endpoint", workers: { idle: 1, ready: 0, running: 0 }, jobs: { inQueue: 0, inProgress: 0 } });
      if (url.pathname === "/api/jobs" && req.method === "GET") {
        const mine = [...jobs.values()].map((j) => ({ ...jobView(j, Date.now(), origin), backend: "serverless", engine: j.input.engine, model: j.input.model, prompt: j.input.prompt, submitted: j.started }))
          .map(({ output, progress, ...j }) => ({ ...j, ...(progress?.stage ? { stage: progress.stage } : {}) }));
        const list = QUEUE ? [...mine, ...seeded] : mine;
        return send(res, 200, { jobs: list.sort((a, b) => b.submitted - a.submitted), endpoint: { inQueue: list.filter((j) => j.backend === "serverless" && j.status === "IN_QUEUE").length + (QUEUE ? 1 : 0), inProgress: 0 }, errors: {} });
      }
      if (url.pathname === "/api/jobs" && req.method === "DELETE") {
        const running = url.searchParams.get("running") === "1";
        const out = { serverless: { removed: 0, stopped: [] }, pod: { cancelled: [], stopped: [] } };
        for (const j of seeded) {
          if (j.status === "IN_QUEUE") { j.status = "CANCELLED"; if (j.backend === "pod") out.pod.cancelled.push(j.id); else out.serverless.removed++; }
          else if (running && j.status === "IN_PROGRESS") { j.status = "CANCELLED"; out[j.backend === "pod" ? "pod" : "serverless"].stopped.push(j.id); }
        }
        for (const j of jobs.values()) { const st = jobView(j, Date.now(), origin).status; if (st === "IN_QUEUE" || (running && st === "IN_PROGRESS")) { j.cancelled = true; if (st === "IN_QUEUE") out.serverless.removed++; else out.serverless.stopped.push(j.id); } }
        return send(res, 200, out);
      }
      const sj = url.pathname.match(/^\/api\/jobs\/([^/]+)\/cancel$/);
      if (sj && seeded.some((j) => j.id === sj[1])) { const j = seeded.find((x) => x.id === sj[1]); j.status = "CANCELLED"; return send(res, 200, { id: j.id, status: "CANCELLED" }); }
      if (url.pathname === "/api/jobs" && req.method === "POST") {
        const input = JSON.parse(body.toString() || "{}");
        const id = `mock-${++n}-${Date.now().toString(36)}`;
        jobs.set(id, { id, input, started: Date.now(), cancelled: false });
        return send(res, 202, { id, status: "IN_QUEUE" });
      }
      const m = url.pathname.match(/^\/api\/jobs\/([^/]+)(\/cancel)?$/);
      if (m) {
        const job = jobs.get(m[1]);
        if (!job) return send(res, 404, { error: "no such job" });
        if (m[2]) { job.cancelled = true; return send(res, 200, { id: job.id, status: "CANCELLED" }); }
        return send(res, 200, jobView(job, Date.now(), origin));
      }
      if (url.pathname === "/api/pod/options") return send(res, 200, { providers: { runpod: true, vast: true }, gpus: [], volume: { id: "vol", dc: "EU-RO-1" }, defaults: { provider: "runpod", gpu: "NVIDIA RTX PRO 6000 Blackwell Server Edition", hours: 4, max_hours: 24, disk_gb: 300, min_ram_gb: 150 }, vast: { r2_secrets: true } });
      if (url.pathname === "/api/offers") return send(res, 200, url.searchParams.get("provider") === "vast"
        ? { provider: "vast", offers: [{ provider: "vast", offer_id: "77", gpu: "RTX 5090", label: "RTX 5090", fits: true, vram_gb: 32, price_per_hour: 0.55, where: "Norway", reliability: 0.995, driver: "580.65.06", cuda: 13, ram_gb: 192, vcpu: 24, inet_down_mbps: 1800 }] }
        : { provider: "runpod", offers: [{ provider: "runpod", gpu: "NVIDIA RTX PRO 6000 Blackwell Server Edition", label: "RTX PRO 6000 Server", vram_gb: 96, measured: true, fits: true, price_per_hour: 3.69, stock: "High", volume_stock: "Low", volume_dc: "EU-RO-1" }, { provider: "runpod", gpu: "NVIDIA GeForce RTX 4090", label: "RTX 4090", vram_gb: 24, measured: false, fits: false, price_per_hour: 0.59, stock: "Medium", volume_stock: null, volume_dc: "EU-RO-1" }] });
      // The warm-up: two polls of downloading weights (the page shows them), then ready.
      if (url.pathname === "/api/pod/warm" && req.method === "POST") { const b = JSON.parse(body.toString() || "{}"); mockWarm.set(b.model, 0); mockWarmCalls.push(b.model); return send(res, 202, { model: b.model, state: "loading", started_at: 1 }); }
      const mw = url.pathname.match(/^\/api\/pod\/warm\/([^/]+)$/);
      if (mw) {
        if (!mockWarm.has(mw[1])) return send(res, 200, { model: mw[1], state: "none" });
        const n = mockWarm.get(mw[1]) + 1; mockWarm.set(mw[1], n);
        if (n <= 2) return send(res, 200, { model: mw[1], state: "loading", phase: "downloading", download: { tree: "h3-base", files: 12, files_done: n * 3, bytes: 130e9, bytes_done: n * 40e9, rate_bps: 1.1e9, eta_s: (130 - n * 40) / 1.1, done: false } });
        return send(res, 200, { model: mw[1], state: "ready", load_s: 0, weights_only: true, elapsed_s: 4 });
      }
      if (url.pathname === "/api/pod") return send(res, 200, process.env.MOCK_NO_POD ? { state: "none" } : { id: "mockpod", state: "running", ready: true, gpu: "mock", health: { busy: false, queued: 0, jobs_done: 0, uptime_s: 60 } });
      // What is open on the pod, as its GET /sessions tells it.
      const openNow = () => [
        ...(mockStream && !mockStream.stopped ? [{ id: mockStream.id, kind: "live", model: "sfwan21-1.3b", prompt: "a red fox trots through snow", started_at: mockStream.started / 1000 }] : []),
        ...(mockSegStream ? [{ id: mockSegStream.id, kind: "segments", model: "sfwan21-1.3b", prompt: mockSegStream.segments[0].prompt, started_at: mockSegStream.at / 1000, segment_count: mockSegStream.segments.length, segments: mockSegStream.segments }] : []),
      ];
      if (url.pathname === "/api/sessions") return send(res, 200, { sessions: openNow() });
      if (url.pathname.startsWith("/api/sessions/") && req.method === "DELETE") { if (mockStream) mockStream.stopped = true; mockSegStream = null; mockSessionStops.push(url.pathname.split("/").pop()); return send(res, 200, { state: "closed" }); }
      if (url.pathname === "/api/streams" && req.method === "POST") { const b = JSON.parse(body.toString() || "{}"); mockStreamCalls.push(b); mockStream = { id: "fvdirector_mock", mode: "director", started: Date.now(), stopped: false, segments: [{ segment_index: 0, chunk_index: 0, summary: "The fox sets out", prompt: `A red fox trots out of the pines. ${b.style || ""}`, fallback: false }] }; return send(res, 201, streamView(mockStream, origin)); }
      if (/^\/api\/streams\/[^/]+\/commands$/.test(url.pathname) && mockStream) {
        const b = JSON.parse(body.toString() || "{}"); mockStreamCalls.push(b);
        const n = mockStream.segments.length;
        mockStream.segments.push({ segment_index: n, chunk_index: n, summary: b.data.prompt, prompt: `Now: ${b.data.prompt}.`, fallback: false });
        return send(res, 200, { reply: { type: "prompt_pending" } });
      }
      const ms = url.pathname.match(/^\/api\/streams\/([^/]+)$/);
      if (ms && mockStream) { if (req.method === "DELETE") { mockStream.stopped = true; return send(res, 200, { id: mockStream.id, state: "closed" }); } return send(res, 200, streamView(mockStream, origin)); }
      if (url.pathname === "/api/segments" && req.method === "POST") { const b = JSON.parse(body.toString() || "{}"); const id = `mockseg_${b.segment_index}`; mockSegs.set(id, { t0: Date.now(), index: b.segment_index }); mockSegStream ||= { id: b.stream_id, at: Date.now(), segments: [] }; mockSegStream.segments.push({ id, index: b.segment_index, prompt: b.prompt, reset: false, planned_duration_sec: 5.2 }); return send(res, 202, { id, status: "queued", load_s: 0, planned_duration_sec: 5.2 }); }
      const sg = url.pathname.match(/^\/api\/segments\/(mockseg_\d+)$/);
      if (sg && mockSegs.has(sg[1])) { const m = mockSegs.get(sg[1]), done = Date.now() - m.t0 > 800; return send(res, 200, done ? { id: sg[1], status: "succeeded", video_url: origin + "/mock/video.mp4", duration_sec: 5.2 } : { id: sg[1], status: "running" }); }
      if (url.pathname.startsWith("/api/segments/streams/")) { mockSegStream = null; return send(res, 200, { stream_id: "x", state: "closed" }); }
      if (url.pathname === "/api/story/writers") return send(res, 200, process.env.MOCK_NO_WRITER ? { available: false, why: "no writer has a key (ANTHROPIC_API_KEY, OPENAI_API_KEY or GROQ_API_KEY)" } : { available: true, provider: "anthropic", model: "claude-opus-5-5", why: "auto → anthropic" });
      if (url.pathname === "/api/story/bible" && req.method === "POST") {
        const b = JSON.parse(body.toString() || "{}");
        if (!b.premise) return send(res, 400, { error: "premise is required" });
        mockBibleCalls.push(b);
        return send(res, 200, { provider: "anthropic", model: "claude-opus-5-5", bible: {
          title: "Harbor Lights", logline: "One night to get her brother out of a port that wants him dead.", synopsis: "Mara, a smuggler, has until dawn.\n\nThe port is closing.", style: "35mm film, anamorphic, sodium-vapour light, heavy rain",
          cast: [{ id: "mara", kind: "character", name: "Mara", descriptor: "a wiry woman in her thirties, cropped silver hair, oil-stained green flight jacket", notes: "The smuggler." }, { id: "tom", kind: "character", name: "Tom", descriptor: "a gaunt young man, shaved head, a grey blanket over his shoulders", notes: "Her brother." }],
          locations: [{ id: "harbor", kind: "location", name: "the harbor", descriptor: "a rain-slick stone harbor at night, fishing boats knocking together", notes: "" }],
          props: [{ id: "ledger", kind: "prop", name: "the ledger", descriptor: "a water-stained red ledger, its spine taped", notes: "What the port wants back." }],
        } });
      }
      if (url.pathname.startsWith("/api/story")) return storyRoute(req, res, url, body, origin, send);
      if (url.pathname === "/api/uploads") return send(res, 201, { r2: `uploads/2026-11/mock-${decodeURIComponent(req.headers["x-file-name"] || "file")}`, bytes: body.length, mime: req.headers["content-type"] });
      if (url.pathname === "/api/info") return send(res, 200, { gpu: "NVIDIA RTX PRO 6000 Blackwell Server Edition", driver: "580.65.06", image: "sha-mock", catalog_version: catalog.version, versions: { h3: "0.9.0", fastwan: "0.8.1", "fv-serve": "1.4.0" }, sidecars: ["h3 fasth3-v2 (ready)"], staged: ["h3-8step-mxfp8", "h3-8step"], volume: ["h3-base", "h3-ref2va", "h3-8step", "ltx25"] });
      return send(res, 404, { error: "no such route" });
    }
    // static
    let file = path.join(WEB, url.pathname === "/" ? "index.html" : url.pathname);
    if (!file.startsWith(WEB) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end("not found"); return; }
    res.writeHead(200, { "Content-Type": MIME[path.extname(file)] || "application/octet-stream", "Cache-Control": "no-store" });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => server.listen(PORT, "127.0.0.1", () => resolve(server)));
}

// ---- the browser flow ----------------------------------------------------------------
async function unlock(page, base) {
  await page.goto(base + "/");
  await page.waitForSelector("#unlock:not([hidden])");
  await page.fill("#token", TOKEN);
  await page.click("#unlock-go");
  await page.waitForSelector("#eng-dot.ok", { timeout: 10000 });
}

async function describeForm(page) {
  return page.evaluate(() => ({
    family: document.querySelector('#families [aria-pressed="true"]')?.dataset.family,
    model: document.querySelector('#models [aria-pressed="true"]')?.dataset.model,
    models: [...document.querySelectorAll("#models [data-model]")].map((b) => b.dataset.model),
    task: document.querySelector('#tasks [aria-pressed="true"]')?.dataset.task,
    tasks: [...document.querySelectorAll("#tasks [data-task]")].map((b) => b.dataset.task),
    sizes: [...document.querySelectorAll("#size option")].map((o) => o.textContent),
    lengths: [...document.querySelectorAll("#length option")].map((o) => o.textContent),
    knobs: [...document.querySelectorAll("#knobs [data-knob-row]")].map((r) => r.dataset.knobRow + (r.hidden ? " (hidden)" : "")),
    negative: !document.getElementById("neg-row").hidden,
    inputs: [...document.querySelectorAll("#inputs [data-input]")].map((d) => d.dataset.input),
    hint: document.getElementById("steps-hint").textContent,
    cmd: document.getElementById("cmd").textContent,
  }));
}

async function checkFamily(page, base, family, expectModel) {
  await unlock(page, base);
  await page.click(`#families [data-family="${family}"]`);
  const f = await describeForm(page);
  const problems = [];
  if (f.family !== family) problems.push(`family ${f.family}`);
  if (f.model !== expectModel) problems.push(`default model ${f.model}, expected ${expectModel}`);
  if (!f.knobs.length) problems.push("no knobs rendered");
  if (!f.sizes.length || !f.lengths.length) problems.push("sizes / lengths empty");
  if (!f.cmd) problems.push("no command line");
  // Switch to another model of the family and back: the form must follow.
  const other = f.models.find((m) => m !== f.model);
  if (other) {
    await page.click(`#models [data-model="${other}"]`);
    const g = await describeForm(page);
    if (g.model !== other) problems.push(`picking ${other} did not take`);
    if (g.cmd === f.cmd) problems.push("the command line did not change with the model");
    console.log(`  ${other}: tasks ${g.tasks.join(", ")} · ${g.knobs.length} knobs · ${g.sizes.length} sizes · inputs ${g.inputs.join(", ") || "none"}`);
  }
  console.log(`  ${f.model}: tasks ${f.tasks.join(", ")} · knobs ${f.knobs.join(", ")}`);
  console.log(`  sizes: ${f.sizes.join(" | ")}`);
  console.log(`  lengths: ${f.lengths.join(" | ")}`);
  console.log(`  hint: ${f.hint}`);
  console.log(`  cmd: ${f.cmd.slice(0, 160)}${f.cmd.length > 160 ? "…" : ""}`);
  if (problems.length) throw new Error(`${family}: ${problems.join("; ")}`);
  console.log(`  ${family}: form OK`);
}

async function h3Flow(browser, base) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1, colorScheme: "light" });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
  await unlock(page, base);
  await page.click('#families [data-family="h3"]');
  await page.click('#models [data-model="fasth3-v2"]');
  await page.click('#tasks [data-task="t2v"]');
  await page.click('#examples .chip >> nth=1');
  await page.fill("#seed", "7");
  const before = await describeForm(page);
  console.log(`  form: ${before.model} / ${before.task} · ${before.knobs.length} knobs · ${before.sizes[0]} · ${before.lengths[0]}`);
  console.log(`  cmd: ${before.cmd}`);
  await page.click("#go");
  await page.waitForSelector(".stage.active", { timeout: 5000 });
  const active = await page.$eval(".stage.active b", (b) => b.textContent);
  console.log(`  running: first active stage "${active}"`);
  await page.waitForFunction(() => document.querySelectorAll(".stage.done").length >= 8, null, { timeout: 15000 });
  await page.waitForSelector("#video:not([hidden])", { timeout: 15000 });
  await page.waitForFunction(() => document.getElementById("video").readyState >= 2, null, { timeout: 15000 });
  await page.waitForFunction(() => document.querySelectorAll("#history .clip").length >= 1);
  const summary = await page.$eval("#summary", (e) => e.textContent);
  const stages = await page.$$eval(".stage", (xs) => xs.map((x) => `${x.querySelector("b").textContent}=${x.querySelector("span").textContent}${x.classList.contains("done") ? "✓" : ""}`));
  console.log(`  summary: ${summary}`);
  console.log(`  stages: ${stages.join(" · ")}`);
  const links = await page.$$eval("#links a", (as) => as.map((a) => a.textContent));
  console.log(`  links: ${links.join(", ")}`);
  await page.evaluate(() => window.scrollTo(0, 0));
  fs.mkdirSync(DOCS, { recursive: true });
  await page.screenshot({ path: path.join(DOCS, "screenshot-light.png") });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(150);
  await page.screenshot({ path: path.join(DOCS, "screenshot-dark.png") });
  if (process.env.STUDIO_FULLPAGE) {
    await page.emulateMedia({ colorScheme: "light" });
    await page.screenshot({ path: path.join(process.env.STUDIO_FULLPAGE, "full-light.png"), fullPage: true });
  }
  // The phone: same browser storage (token + session), 390×844.
  const storage = await page.evaluate(() => ({ token: localStorage.getItem("studio.token"), session: localStorage.getItem("studio.session"), form: localStorage.getItem("studio.form") }));
  await ctx.close();
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, colorScheme: "light", isMobile: true, hasTouch: true });
  await phone.addInitScript((s) => { localStorage.setItem("studio.token", s.token); localStorage.setItem("studio.session", s.session); localStorage.setItem("studio.form", s.form); }, storage);
  const pp = await phone.newPage();
  pp.on("pageerror", (e) => errors.push(String(e)));
  await pp.goto(base + "/");
  await pp.waitForSelector("#eng-dot.ok", { timeout: 10000 });
  await pp.waitForFunction(() => document.querySelectorAll("#history .clip").length >= 1);
  // One view at a time on a phone: the form first, the tabs at the bottom.
  if ((await pp.$eval("#app", (a) => `${a.dataset.size}:${a.dataset.active}`)) !== "narrow:compose") throw new Error("the phone does not open on the form");
  let overflow = 0;
  for (const view of ["compose", "queue", "session", "log", "endpoint", "output"]) {
    await pp.click(`#vtabs [data-view="${view}"]`);
    await pp.waitForSelector(`#view-${view}[data-shown="yes"]`);
    overflow = Math.max(overflow, await pp.evaluate(() => Math.max(document.documentElement.scrollWidth - document.documentElement.clientWidth, ...[...document.querySelectorAll(".main, .formscroll, .vtabs, .topbar")].map((e) => e.scrollWidth - e.clientWidth))));
  }
  await pp.screenshot({ path: path.join(DOCS, "screenshot-phone.png") });
  if (process.env.STUDIO_FULLPAGE) await pp.screenshot({ path: path.join(process.env.STUDIO_FULLPAGE, "full-phone.png"), fullPage: true });
  console.log(`  phone horizontal overflow: ${overflow}px`);
  await phone.close();
  if (overflow > 0) throw new Error(`the phone layout scrolls horizontally by ${overflow}px`);
  if (errors.length) throw new Error(`page errors: ${errors.join(" | ")}`);
  console.log(`  screenshots: ${["light", "dark", "phone"].map((k) => path.relative(ROOT, path.join(DOCS, `screenshot-${k}.png`))).join(", ")}`);
}

async function storyFlow(browser, base) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 1000 }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
  await unlock(page, base);
  await page.click('#backends [data-backend="pod"]');
  await page.waitForSelector('#modes:not([hidden])');
  await page.click('#families [data-family="h3"]');
  await page.click('#models [data-model="fasth3-v2"]');
  await page.click('#modes [data-mode="story"]');
  await page.waitForSelector("#story:not([hidden])");
  // FastH3 V2 is text to video only, so it cannot chain a story: the mode picks the family's first
  // model that can, and the cards that cannot say why (reported as "h3-rs models always disabled").
  const picked = await describeForm(page);
  if (picked.model !== "h3-plug4") throw new Error(`story mode kept ${picked.model}`);
  const unfit = await page.$$eval("#models .card.unfit", (xs) => xs.map((x) => `${x.dataset.model}: ${x.dataset.unfit}`));
  if (unfit.join(" | ") !== "fasth3-v2: no first-frame task | fasth3-v1: no first-frame task") throw new Error(`unfit cards: ${unfit.join(" | ")}`);
  await page.click('#models [data-model="fasth3-v2"]');
  const nope = await page.$eval("#story-start", (b) => b.textContent);
  if (nope !== "Pick another model (FastH3 V2 · 8 steps: no first-frame task)" || !(await page.$eval("#story-start", (b) => b.disabled))) throw new Error(`start on a text-to-video-only model: "${nope}"`);
  console.log(`  text-to-video-only model: "${nope}"; cards marked: ${unfit.join(", ")}`);
  await page.click('#models [data-model="h3-plug4"]');
  const start = await page.$eval("#story-start", (b) => b.textContent);
  console.log(`  story panel: start button "${start}"`);
  // Bad input is refused on the page, before the Worker.
  await page.click("#story-start");
  await page.waitForFunction(() => !document.getElementById("story-resume-row").hidden, null, { timeout: 5000 });
  const opts = await page.$$eval("#story-resume option", (o) => o.map((x) => x.textContent));
  if (opts.length !== 2 || !/Harbor Lights · h3-plug4 · 7 segments/.test(opts[1])) throw new Error(`resume list: ${opts}`);
  console.log(`  resume list: ${opts[1].slice(0, 60)}`);
  const e1 = await page.$eval("#story-err", (e) => e.textContent);
  if (!/premise/i.test(e1)) throw new Error(`no premise error: ${e1}`);
  // The writers' room: the button waits for a premise, then develops it into cards the page edits.
  if (!(await page.$eval("#story-develop", (b) => b.disabled))) throw new Error("develop enabled without a premise");
  await page.fill("#story-premise", "Noir thriller. Mara has one night to smuggle her brother out of a rain-soaked port.");
  await page.fill("#story-genre", "noir");
  await page.waitForFunction(() => !document.getElementById("story-develop").disabled, null, { timeout: 5000 });
  await page.click("#story-develop");
  await page.waitForFunction(() => document.querySelectorAll("#story-bible .ecard").length === 4, null, { timeout: 5000 });
  const dev = await page.evaluate(() => ({ title: document.getElementById("story-title").value, style: document.getElementById("story-style").value, logline: document.getElementById("story-logline").textContent, hint: document.getElementById("story-writers-hint").textContent, cast: document.querySelectorAll("#story-cards-character .ecard").length, loc: document.querySelectorAll("#story-cards-location .ecard").length, props: document.querySelectorAll("#story-cards-prop .ecard").length }));
  if (dev.title !== "Harbor Lights" || !/35mm/.test(dev.style) || !/One night/.test(dev.logline) || dev.cast !== 2 || dev.loc !== 1 || dev.props !== 1) throw new Error(`development did not fill the form: ${JSON.stringify(dev)}`);
  if (!/Developed by claude-opus-5-5: 2 in the cast, 1 location, 1 prop/.test(dev.hint)) throw new Error(`hint: ${dev.hint}`);
  if (mockBibleCalls.length !== 1 || mockBibleCalls[0].genre !== "noir") throw new Error(`bible request: ${JSON.stringify(mockBibleCalls)}`);
  console.log(`  developed: "${dev.title}", ${dev.cast} cast, ${dev.loc} location, ${dev.props} prop; ${dev.hint.slice(0, 70)}`);
  // A card is edited in place: Edit opens its fields where it stands, Cancel puts back what it said,
  // Save changes it. Tom's descriptor changes; one card is removed; one is added from text.
  const tom = "#story-cards-character .ecard:nth-child(2)";
  if (await page.$(`${tom} [data-field]`)) throw new Error("a card shows its fields before Edit");
  await page.click(`${tom} .ip-edit`);
  await page.fill(`${tom} [data-field="descriptor"]`, "a gaunt young man in a red scarf");
  await page.click(`${tom} .ip-cancel`);
  if (!/grey blanket/.test(await page.$eval(`${tom} .desc`, (e) => e.textContent))) throw new Error("Cancel did not put the card back");
  await page.click(`${tom} .ip-edit`);
  await page.fill(`${tom} [data-field="descriptor"]`, "");
  await page.click(`${tom} .ip-save`);
  if (!/descriptor is required/.test(await page.$eval(`${tom} .ip-err`, (e) => e.textContent))) throw new Error("a card saved without a descriptor");
  await page.fill(`${tom} [data-field="descriptor"]`, "a gaunt young man, shaved head, a torn yellow raincoat");
  await page.press(`${tom} [data-field="descriptor"]`, "Control+Enter");
  if (!/yellow raincoat/.test(await page.$eval(`${tom} .desc`, (e) => e.textContent)) || (await page.$(`${tom} [data-field]`))) throw new Error("Ctrl+Enter did not save the card");
  console.log("  a card in place: Cancel restores, an empty descriptor is refused, Ctrl+Enter saves");
  await page.click('#story-cards-prop .ecard .foot button:has-text("Remove")');
  await page.click("#story-bible details summary");
  await page.fill("#story-cast", "gull | character | the gull | a one-legged herring gull");
  await page.click("#story-cast-import");
  await page.waitForFunction(() => document.querySelectorAll("#story-bible .ecard").length === 4, null, { timeout: 5000 });
  // A new card opens for editing and joins the bible when it is saved; a story does not start over an open card.
  await page.click('#story-bible [data-add="prop"]');
  await page.fill('#story-cards-prop .ecard [data-field="name"]', "The Knife");
  await page.fill('#story-cards-prop .ecard [data-field="descriptor"]', "a short fish knife with a cracked bone handle");
  await page.$eval('#story-cards-prop .ecard [data-field="name"]', (i) => i.blur());
  const knifeId = await page.$eval('#story-cards-prop .ecard [data-field="id"]', (i) => i.value);
  if (knifeId !== "the-knife") throw new Error(`id from the name: ${knifeId}`);
  await page.click("#story-start");
  if (!/open for editing/.test(await page.$eval("#story-err", (e) => e.textContent)) || stories.size) throw new Error("a story started over a card still open for editing");
  await page.click("#story-cards-prop .ecard.editing .ip-save");
  await page.waitForFunction(() => !document.querySelector("#story-bible .ecard.editing"));
  // The logline is edited in place too: Escape cancels, Enter saves.
  await page.click("#story-logline .ip-edit");
  await page.fill("#story-logline .ip-input", "thrown away");
  await page.press("#story-logline .ip-input", "Escape");
  if (!/One night/.test(await page.$eval("#story-logline .ip-text", (e) => e.textContent))) throw new Error("Escape did not cancel the logline edit");
  await page.click("#story-logline .ip-edit");
  await page.fill("#story-logline .ip-input", "One night, one boat, one brother.");
  await page.press("#story-logline .ip-input", "Enter");
  if ((await page.$eval("#story-logline .ip-text", (e) => e.textContent)) !== "One night, one boat, one brother.") throw new Error("Enter did not save the logline");
  // The cards survive a reload (localStorage), then the story starts with them as the engine's entities.
  await page.reload();
  await page.waitForSelector("#story:not([hidden])");
  await page.waitForFunction(() => document.querySelectorAll("#story-bible .ecard").length === 5, null, { timeout: 5000 });
  console.log("  cards edited, removed, added by hand and from text; 5 after a reload");
  await page.locator("#story-bible").scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(DOCS, "screenshot-bible.png") });
  await page.click("#story-start");
  // Downloading weights is a state of its own: the panel shows the fetch's progress and the button
  // says so until the warm-up is ready; only then does the story start.
  await page.waitForFunction(() => /Downloading weights for h3-base: 40 GB of 130 GB, 3 of 12 files, 1.10 GB\/s, about 1 min left\./.test(document.getElementById("story-text").textContent), null, { timeout: 5000 });
  const dlBtn = await page.$eval("#story-start", (b) => b.textContent);
  if (dlBtn !== "Downloading weights…" || (await page.$eval("#go", (b) => b.textContent)) !== "Downloading weights…") throw new Error(`button while downloading: ${dlBtn}`);
  if (stories.size) throw new Error("the story opened while the weights were downloading");
  await page.screenshot({ path: path.join(DOCS, "screenshot-downloading.png") });
  console.log(`  downloading weights: "${await page.$eval("#story-text", (b) => b.textContent)}"`);
  await page.waitForSelector("#story-live:not([hidden])", { timeout: 15000 });
  if (mockWarmCalls.join() !== "h3-plug4") throw new Error(`warm calls: ${mockWarmCalls}`);
  const sent = stories.get("story_mock1")?.body;
  const ids = (sent?.world?.entities || []).map((e) => `${e.kind}:${e.id}`).join(",");
  if (ids !== "character:mara,character:tom,location:harbor,character:gull,prop:the-knife" || !/yellow raincoat/.test(sent.world.entities[1].descriptor) || sent.title !== "Harbor Lights") throw new Error(`the pod got: ${JSON.stringify(sent?.world)} ${sent?.title}`);
  if ("notes" in (sent.world.entities[0] || {})) throw new Error("notes reached the engine");
  console.log(`  the pod got the cards as entities: ${ids}`);
  await page.waitForFunction(() => document.querySelectorAll("#story-list .item").length >= 2, null, { timeout: 15000 });
  await page.waitForFunction(() => { const a = document.querySelector("#story-player .cp-a"); return a && a.src && a.readyState >= 2; }, null, { timeout: 15000 });
  // The player: the clips as one video; rewind to any made so far; Live jumps to the newest.
  await page.waitForFunction(() => document.querySelectorAll("#story-player .cp-ticks i").length >= 2, null, { timeout: 20000 }); // 3+ clips on the scrubber
  const cp = async () => page.evaluate(() => ({ max: Number(document.querySelector("#story-player .cp-seek").max), value: Number(document.querySelector("#story-player .cp-seek").value), live: document.querySelector("#story-player .cp-live").className, label: document.querySelector("#story-player .cp-live").textContent, time: document.querySelector("#story-player .cp-time").textContent, clips: document.querySelectorAll("#story-player .cp-ticks i").length + 1 }));
  const before = await cp();
  console.log(`  player: ${before.clips} clips on the scrubber, ${before.time}, ${before.label.trim()}`);
  await page.evaluate(() => { const r = document.querySelector("#story-player .cp-seek"); r.value = "0"; r.dispatchEvent(new Event("input", { bubbles: true })); r.dispatchEvent(new Event("change", { bubbles: true })); });
  await page.waitForFunction(() => /clips? behind/.test(document.querySelector("#story-player .cp-live").textContent), null, { timeout: 5000 });
  const back = await cp();
  if (!/behind/.test(back.live) || back.value > 1.5) throw new Error(`rewind did not take: ${JSON.stringify(back)}`);
  console.log(`  rewound: "${back.label.trim()}" at ${back.time}`);
  // Watching from the start goes on in order (it does not skip to the newest).
  await page.waitForFunction(() => document.querySelector("#story-player .cp-seek").value > 0.3 && /behind/.test(document.querySelector("#story-player .cp-live").className), null, { timeout: 8000 });
  await page.focus("#story-player");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("End");
  await page.waitForFunction(() => document.querySelector("#story-player .cp-live").classList.contains("live"), null, { timeout: 5000 });
  const live = await cp();
  console.log(`  live again: "${live.label.trim()}" at ${live.time}`);
  // Previous / next clip, and the play button.
  await page.click("#story-player .cp-prev");
  await page.waitForFunction(() => /behind/.test(document.querySelector("#story-player .cp-live").className), null, { timeout: 5000 });
  await page.click("#story-player .cp-live");
  await page.waitForFunction(() => document.querySelector("#story-player .cp-live").classList.contains("live"), null, { timeout: 5000 });
  console.log(`  story: ${await page.$eval("#story-text", (e) => e.textContent)}`);
  await page.fill("#story-direction", "Mara spots a lighthouse and runs for it");
  await page.click("#story-steer");
  await page.waitForFunction(() => /goes into segment/.test(document.getElementById("story-log").textContent), null, { timeout: 8000 });
  await page.waitForFunction(() => /Turns toward: Mara spots a lighthouse/.test(document.getElementById("story-list").textContent), null, { timeout: 8000 });
  console.log("  steered: the direction is in the log and in a segment's summary");
  // A reload follows the story the pod still runs.
  await page.reload();
  await page.waitForSelector("#story:not([hidden])", { timeout: 8000 }).catch(() => {});
  await page.waitForFunction(() => !document.getElementById("story-live").hidden, null, { timeout: 8000 });
  console.log("  reload: the story is followed again");
  await page.screenshot({ path: path.join(DOCS, "screenshot-story.png") });
  await page.click("#story-stop");
  await page.waitForFunction(() => !document.getElementById("story-form").hidden, null, { timeout: 8000 });
  await ctx.close();
  if (errors.length) throw new Error(`page errors: ${errors.join(" | ")}`);
  console.log("  story flow OK");
}

const RTC_STUB = () => {
  // A WHEP "peer": the answer is ignored, the track is a canvas that changes colour and counts.
  window.RTCPeerConnection = class {
    constructor() { this.iceGatheringState = "complete"; this.localDescription = { sdp: "v=0" }; }
    addTransceiver() {}
    async createOffer() { return {}; }
    async setLocalDescription() {}
    async setRemoteDescription() {
      const c = document.createElement("canvas"); c.width = 320; c.height = 180;
      const g = c.getContext("2d"); let k = 0;
      this.timer = setInterval(() => { g.fillStyle = `hsl(${(k++ * 9) % 360},70%,45%)`; g.fillRect(0, 0, 320, 180); g.fillStyle = "#fff"; g.font = "40px sans-serif"; g.fillText(String(k), 20, 100); }, 100);
      const stream = c.captureStream(10);
      setTimeout(() => this.ontrack?.({ streams: [stream] }), 0);
    }
    close() { clearInterval(this.timer); }
  };
  localStorage.setItem("studio.recChunkS", "2");
};

async function liveFlow(browser, base) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 1000 }, deviceScaleFactor: 1 });
  await ctx.addInitScript(RTC_STUB);
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
  await unlock(page, base);
  await page.click('#backends [data-backend="pod"]');
  await page.waitForSelector('#modes:not([hidden])');
  await page.click('#families [data-family="wan"]');
  if (!(await page.$('#models [data-model="sfwan21-1.3b"]'))) await page.click("#models [data-more]");
  await page.click('#models [data-model="sfwan21-1.3b"]');
  await page.click('#modes [data-mode="live"]');
  await page.fill("#prompt", "a red fox trots through snow");
  await page.fill("#live-style", "35mm film");
  await page.click("#go");
  // A director session: the writer's segments, a direction now or as the next beat, no pause.
  await page.waitForFunction(() => /The fox sets out/.test(document.getElementById("live-beats").textContent), null, { timeout: 15000 });
  const open = mockStreamCalls[0];
  if (open.upsample !== true || open.style !== "35mm film") throw new Error(`the stream opened without its world: ${JSON.stringify(open)}`);
  for (const id of ["live-pause", "live-resume", "live-reset", "live-world"]) if (await page.isVisible(`#${id}`)) throw new Error(`#${id} shows on a director stream`);
  await page.fill("#steer", "a storm comes in"); await page.click("#live-steer");
  await page.waitForFunction(() => /a storm comes in/.test(document.getElementById("live-beats").textContent), null, { timeout: 15000 });
  await page.fill("#steer", "dawn"); await page.click("#live-append");
  await page.waitForFunction(() => /dawn/.test(document.querySelector("#live-beats .item").textContent), null, { timeout: 15000 });
  const sent = mockStreamCalls.slice(1).map((c) => c.type).join();
  if (sent !== "set_prompt,append") throw new Error(`the directions went as ${sent}`);
  console.log("  directed: now, and as the next beat; the written segments show");
  await page.screenshot({ path: path.join(os.tmpdir(), "live-director.png") });
  // The live picture plays (a canvas stream) and is recorded in 2 s chunks.
  await page.waitForFunction(() => { const v = document.getElementById("live-video"); return v.srcObject && v.readyState >= 2; }, null, { timeout: 15000 });
  const lp = () => page.evaluate(() => {
    const q = (x) => document.querySelector(`#live-player ${x}`);
    return { max: Number(q(".cp-seek").max), value: Number(q(".cp-seek").value), label: q(".cp-live").textContent, air: !q("#live-video").hidden, over: q(".cp-over").hidden ? "" : q(".cp-over").textContent, clips: document.querySelectorAll("#live-player .cp-ticks i").length + 1 };
  });
  const until = (fn, ms = 15000) => page.waitForFunction(fn, null, { timeout: ms });
  await until(() => document.querySelectorAll("#live-player .cp-ticks i").length >= 2, 20000);
  // One set of controls, its icons drawn rather than typed.
  const bars = await page.evaluate(() => ({ native: [...document.querySelectorAll("#live video")].filter((v) => v.controls).length, bars: document.querySelectorAll("#live .cp-bar").length, icons: [...document.querySelectorAll("#live .cp-bar button:not(.cp-live)")].map((b) => !!b.querySelector("svg path")) }));
  if (bars.native || bars.bars !== 1 || bars.icons.length !== 5 || bars.icons.includes(false)) throw new Error(`the live player's controls: ${JSON.stringify(bars)}`);
  // And they can be seen: in the light theme they were dark on the bar's near-black (2027-01-02).
  const seen = await page.evaluate(() => { const lum = (c) => c.match(/\d+/g).slice(0, 3).reduce((a, x) => a + Number(x), 0) / 3; return lum(getComputedStyle(document.querySelector("#live .cp-play")).color) - lum(getComputedStyle(document.querySelector("#live .cp-bar")).backgroundColor); });
  if (seen < 128) throw new Error(`the icons are ${seen} of 255 away from their bar`);
  let r = await lp();
  if (!r.air || r.label !== "LIVE" || r.over) throw new Error(`on air: ${JSON.stringify(r)}`);
  console.log(`  on air, one control bar, ${r.max.toFixed(1)} s recorded behind it`);
  await page.click("#live-player .cp-mute");
  if (await page.$eval("#live-video", (v) => v.muted)) throw new Error("unmute did not reach the live picture");
  await page.screenshot({ path: path.join(DOCS, "screenshot-live.png") });
  // Drag back: the recording plays in the same player, silent live picture behind it.
  await page.evaluate(() => { const x = document.querySelector("#live-player .cp-seek"); x.value = "0.2"; x.dispatchEvent(new Event("input", { bubbles: true })); x.dispatchEvent(new Event("change", { bubbles: true })); });
  await until(() => { const a = [...document.querySelectorAll("#live-player video")].find((v) => !v.hidden); return a && a.id !== "live-video" && a.currentTime >= 0 && a.currentTime < 1.5 && !a.paused; }, 8000);
  await until(() => Number(document.querySelector("#live-player .cp-seek").value) > 0.5, 8000); // it plays on from there
  if (!(await page.$eval("#live-video", (v) => v.muted))) throw new Error("the live sound plays over the recording");
  await page.click("#live-player .cp-live");
  r = await lp();
  if (!r.air || r.label !== "LIVE") throw new Error(`back to live: ${JSON.stringify(r)}`);
  console.log("  rewound to the start, played on, and back to live");
  // A reload follows the stream the pod still runs, whatever mode the page was left in.
  await page.click('#modes [data-mode="clip"]');
  await page.reload();
  await until(() => !document.getElementById("live").hidden && /The fox sets out/.test(document.getElementById("live-beats").textContent));
  await until(() => { const v = document.getElementById("live-video"); return !v.hidden && v.srcObject && v.readyState >= 2; });
  const row = await page.$eval("#session-list", (e) => e.textContent);
  if (!/Live stream · shown here/.test(row)) throw new Error(`the pod's session list: ${row}`);
  console.log(`  reloaded: the stream goes on; listed as "${row.slice(0, 80)}"`);
  // Nothing else starts while it is open.
  await page.click('#modes [data-mode="segments"]');
  const go = await page.$eval("#go", (b) => [b.textContent, b.disabled]);
  if (go[0] !== "Stop the open live stream first" || !go[1]) throw new Error(`a second session: ${go}`);
  await page.screenshot({ path: path.join(DOCS, "screenshot-sessions.png") });
  await page.click('#session-list [data-do="open"]');
  await until(() => !document.getElementById("live").hidden);
  await until(() => document.querySelectorAll("#live-player .cp-ticks i").length >= 1, 20000);
  // Stopped from the list: the recording stays, and the next session may start.
  await page.click('#session-list [data-do="stop"]');
  await until(() => /Nothing is open/.test(document.getElementById("session-list").textContent));
  await until(() => /Press play to watch the recording/.test(document.querySelector("#live-player .cp-over").textContent));
  if (await page.$eval("#go", (b) => b.textContent !== "Start stream" || b.disabled)) throw new Error("the next stream cannot start");
  await page.click("#live-player .cp-play");
  await until(() => { const a = [...document.querySelectorAll("#live-player video")].find((v) => !v.hidden); return a && a.id !== "live-video" && a.currentTime > 0.3; }, 8000);
  console.log("  stopped from the list; the recording plays; the next stream may start");
  await page.screenshot({ path: path.join(DOCS, "screenshot-live-review.png") });
  await ctx.close();
  if (errors.length) throw new Error(`page errors: ${errors.join(" | ")}`);
  console.log("  live recording flow OK");
}

async function segmentsFlow(browser, base) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 1000 }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
  await unlock(page, base);
  await page.click('#backends [data-backend="pod"]');
  await page.waitForSelector('#modes:not([hidden])');
  await page.click('#families [data-family="wan"]');
  if (!(await page.$('#models [data-model="sfwan21-1.3b"]'))) await page.click("#models [data-more]");
  await page.click('#models [data-model="sfwan21-1.3b"]');
  await page.click('#modes [data-mode="segments"]');
  await page.waitForSelector("#segments:not([hidden])");
  // fv-serve chains only a causal model or a clip model with image to video: the text-only clip models
  // are marked and refused on the page (2026-12-12: the pod answered 400 for fasth3-trim-nvfp4).
  const unfitSeg = await page.$$eval("#models .card.unfit", (xs) => xs.map((x) => `${x.dataset.model}: ${x.dataset.unfit}`).join(" | "));
  const textOnly = ["wan14b-plug-4step", "fastwan21-1.3b", "fastwan-qad-1.3b", "fastwan-qad-1.3b-sa2", "fastwan-qad-fp8-1.3b"];
  if (unfitSeg !== textOnly.map((id) => `${id}: not causal and no image-to-video task`).join(" | ")) throw new Error(`unfit segment cards: ${unfitSeg}`);
  await page.click('#models [data-model="fastwan21-1.3b"]');
  const segNope = await page.$eval("#go", (b) => [b.textContent, b.disabled]);
  if (segNope[0] !== "Pick another model (FastWan 2.1 1.3B (fastvideo-rs): not causal and no image-to-video task)" || !segNope[1]) throw new Error(`segments on a text-only clip model: ${segNope}`);
  console.log(`  text-only clip model: "${segNope[0]}"; cards marked: ${unfitSeg}`);
  await page.click('#models [data-model="sfwan21-1.3b"]');
  for (const text of ["a harbour at night", "the rain stops", "a boat leaves"]) {
    await page.fill("#prompt", text);
    await page.click("#go");
    await page.waitForFunction((n) => document.querySelectorAll("#seg-list .item").length >= n && !document.getElementById("go").disabled, null, { timeout: 15000 }).catch(() => {});
  }
  await page.waitForFunction(() => document.querySelectorAll("#seg-player .cp-ticks i").length >= 2, null, { timeout: 20000 });
  const sp = () => page.evaluate(() => ({ max: Number(document.querySelector("#seg-player .cp-seek").max), value: Number(document.querySelector("#seg-player .cp-seek").value), label: document.querySelector("#seg-player .cp-live").textContent.trim(), current: document.querySelector("#seg-list .item.current")?.textContent.slice(0, 30) || "" }));
  let r = await sp();
  console.log(`  segments player: ${r.max.toFixed(1)} s, at ${r.value.toFixed(1)}, "${r.label}", current in the list: "${r.current}"`);
  await page.evaluate(() => { const x = document.querySelector("#seg-player .cp-seek"); x.value = "0"; x.dispatchEvent(new Event("input", { bubbles: true })); x.dispatchEvent(new Event("change", { bubbles: true })); });
  await page.waitForFunction(() => /behind/.test(document.querySelector("#seg-player .cp-live").textContent), null, { timeout: 5000 });
  console.log("  rewound to the first segment");
  await page.click("#seg-player .cp-live");
  await page.waitForFunction(() => document.querySelector("#seg-player .cp-live").classList.contains("live"), null, { timeout: 5000 });
  console.log("  jumped to the newest");
  // A reload keeps the stream: its segments come back and the next one continues it.
  await page.reload();
  await page.waitForFunction(() => document.querySelectorAll("#seg-list .st.ok").length === 3 && /Next segment \(#3\)/.test(document.getElementById("go").textContent), null, { timeout: 15000 });
  console.log("  reloaded: three segments back, the fourth is next");
  await page.click("#seg-close");
  await page.waitForFunction(() => document.querySelectorAll("#seg-list .item").length === 0, null, { timeout: 8000 });
  await ctx.close();
  if (errors.length) throw new Error(`page errors: ${errors.join(" | ")}`);
  console.log("  segments flow OK");
}

async function queueFlow(browser, base) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1, colorScheme: "light" });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
  page.on("dialog", (d) => d.accept());
  await unlock(page, base);
  await page.click('#vtabs [data-view="queue"]');
  await page.waitForFunction(() => document.querySelectorAll("#queue .item").length === 4, null, { timeout: 8000 });
  if ((await page.$eval('#vtabs [data-view="queue"] .badge', (b) => b.textContent)) !== "4") throw new Error("the Queue tab does not count its jobs");
  const rows = () => page.$$eval("#queue .item", (xs) => xs.map((x) => `${x.dataset.job}:${x.querySelector(".st").textContent}`));
  console.log(`  queue: ${(await rows()).join(" · ")}`);
  console.log(`  sub: ${await page.$eval("#queue-sub", (e) => e.textContent)}`);
  fs.mkdirSync(DOCS, { recursive: true });
  await page.locator("#view-queue").screenshot({ path: path.join(DOCS, "screenshot-queue.png") });
  // Cancel one queued job from its row.
  await page.click('#queue [data-cancel="pod_3f9a-3"]');
  await page.waitForFunction(() => !document.querySelector('#queue [data-job="pod_3f9a-3"]'), null, { timeout: 8000 });
  // Clear the queue: the queued ones go, the running one stays.
  await page.click("#queue-clear");
  await page.waitForFunction(() => document.querySelectorAll("#queue .item").length === 1, null, { timeout: 8000 });
  console.log(`  after clear: ${(await rows()).join(" · ")} · ${await page.$eval("#queue-msg", (e) => e.textContent)}`);
  if (!(await rows())[0].startsWith("pod_3f9a-1")) throw new Error("the running job did not survive Clear queue");
  // Cancel all: the running one too.
  await page.click("#queue-stop");
  await page.waitForFunction(() => document.querySelectorAll("#queue .item").length === 0, null, { timeout: 8000 });
  await page.check("#queue-all");
  const all = await rows();
  console.log(`  show finished: ${all.join(" · ")}`);
  if (all.length !== 5) throw new Error(`show finished lists ${all.length} jobs, expected 5`);
  await ctx.close();
  if (errors.length) throw new Error(`page errors: ${errors.join(" | ")}`);
  console.log(`  screenshot: ${path.relative(ROOT, path.join(DOCS, "screenshot-queue.png"))}`);
}

// The shell: what each screen size shows, pins and tabs, folds, the log and the phases, a value edited in place.
async function layoutFlow(browser, base) {
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 950 }, deviceScaleFactor: 1, colorScheme: "light" });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
  const shell = () => page.evaluate(() => ({
    size: document.getElementById("app").dataset.size, active: document.getElementById("app").dataset.active, sidebar: document.getElementById("app").dataset.sidebar,
    tabs: [...document.querySelectorAll("#vtabs [data-view]")].map((b) => b.dataset.view),
    docked: [...document.querySelectorAll("#dock > .view")].map((v) => v.dataset.view),
    shown: [...document.querySelectorAll(".view[data-shown='yes']")].map((v) => v.dataset.view).sort(),
  }));
  const expect = (what, got, want) => { if (JSON.stringify(got) !== JSON.stringify(want)) throw new Error(`${what}: ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`); };
  const overflow = () => page.evaluate(() => Math.max(document.documentElement.scrollWidth - document.documentElement.clientWidth, ...[...document.querySelectorAll(".main, .formscroll, .dock, .dock .vbody, .vtabs, .topbar, .statusbar")].filter((e) => e.offsetParent).map((e) => e.scrollWidth - e.clientWidth)));
  await unlock(page, base);

  // Wide: the form is a sidebar, Queue and Session are pinned in the dock, the rest are tabs.
  let s = await shell();
  expect("wide tabs", s.tabs, ["output", "log", "endpoint"]);
  expect("wide dock", s.docked, ["queue", "session"]);
  expect("wide shown", s.shown, ["compose", "output", "queue", "session"]);
  console.log(`  wide (1600): sidebar + tabs ${s.tabs.join(", ")} + dock ${s.docked.join(", ")}`);

  // A job: the header's chip follows its phase, and every phase is a record in the log.
  await page.click('#families [data-family="h3"]');
  await page.click('#models [data-model="fasth3-v2"]');
  await page.fill("#seed", "7");
  await page.click("#go");
  await page.waitForFunction(() => /^Clip · /.test(document.getElementById("activity-text").textContent) && document.getElementById("activity").classList.contains("on"), null, { timeout: 8000 });
  const chip = await page.$eval("#activity-text", (e) => e.textContent);
  await page.waitForFunction(() => document.querySelectorAll(".stage.done").length >= 8, null, { timeout: 15000 });
  await page.waitForFunction(() => document.getElementById("activity-text").textContent === "Idle");
  await page.waitForFunction(() => /Done/.test(document.getElementById("fs-stages").textContent));
  console.log(`  the chip while it ran: "${chip}"; after: "Idle"; the Phases fold reads "${await page.$eval("#fs-stages", (e) => e.textContent)}"`);
  await page.click('#vtabs [data-view="log"]');
  await page.waitForSelector("#log .logrow");
  const rows = () => page.$$eval("#log .logrow", (xs) => xs.map((x) => ({ lv: x.querySelector(".lv").textContent, src: x.querySelector(".src").textContent, ev: x.querySelector(".ev").textContent, m: x.querySelector(".m").textContent })));
  let log = await rows();
  const evs = log.map((r) => r.ev);
  for (const want of ["studio.unlocked", "job.submitted", "request.ok", "phase.changed"]) if (!evs.includes(want)) throw new Error(`the log has no ${want}: ${evs.join(", ")}`);
  const phases = log.filter((r) => r.ev === "phase.changed" && r.src === "job").map((r) => r.m).reverse();
  if (phases.length < 2 || !/^Clip mock-\S+: Queue · waiting for a worker$/.test(phases[0]) || !/→ Done after [\d.]+ s · 2\.70 s total$/.test(phases.at(-1))) throw new Error(`phase records: ${phases.join(" | ")}`);
  console.log(`  log: ${log.length} records; the job's phases: ${phases.map((m) => m.replace(/^Clip \S+: /, "")).join("  |  ")}`);
  // A record opens to its fields; the stored log is JSON lines with the job's id on each of its records.
  await page.click("#log details.logrow:has(.ev:text-is('job.submitted')) summary");
  const fields = JSON.parse(await page.$eval("#log details.logrow[open] pre", (e) => e.textContent));
  if (fields.model !== "fasth3-v2" || fields.backend !== "serverless" || fields.seed !== 7 || !/^mock-/.test(fields.job)) throw new Error(`job.submitted fields: ${JSON.stringify(fields)}`);
  const stored = await page.evaluate(() => { window.dispatchEvent(new Event("pagehide")); return JSON.parse(localStorage.getItem("studio.log")); });
  const done = stored.find((e) => e.event === "phase.changed" && e.to === "completed");
  if (!done || done.job !== fields.job || done.timings?.total_s !== 2.7 || typeof done.ms !== "number" || JSON.stringify(stored).includes(TOKEN)) throw new Error(`the stored log: ${JSON.stringify(done)}`);
  console.log(`  a record's fields: ${Object.keys(fields).join(", ")}; the completed record carries timings and ${done.elapsed_ms} ms elapsed`);
  // Filters: words, a level floor.
  await page.fill("#log-text", "job.submitted");
  await page.waitForFunction(() => document.querySelectorAll("#log .logrow").length === 1);
  await page.fill("#log-text", "");
  await page.selectOption("#log-level", "warn");
  await page.waitForFunction(() => /Nothing matches/.test(document.getElementById("log").textContent));
  await page.selectOption("#log-level", "info");
  await page.waitForSelector("#log .logrow");
  // A failure is a record too, and it marks the tab when the log is not in view.
  await page.click('#vtabs [data-view="output"]');
  await page.evaluate(async () => { const api = await import("/js/api.js"); await api.getJob("nope").catch(() => {}); });
  await page.waitForFunction(() => document.querySelector('#vtabs [data-view="log"] .badge')?.textContent === "1", null, { timeout: 5000 });
  if (!/GET \/api\/jobs\/nope → 404/.test(await page.$eval("#sb-log", (e) => e.textContent)) || (await page.$eval("#sb-log", (e) => e.className)) !== "warn") throw new Error("the status bar does not show the failed request");
  await page.click("#sb-log");
  await page.waitForFunction(() => document.getElementById("app").dataset.active === "log" && document.querySelector('#vtabs [data-view="log"] .badge').hidden);
  await page.screenshot({ path: path.join(DOCS, "screenshot-log.png") });

  // Pin the log beside the tabs; collapse a docked panel; unpin one back to a tab.
  await page.click('#view-log [data-pin="log"]');
  s = await shell();
  expect("docked after a pin", s.docked, ["queue", "session", "log"]);
  expect("tabs after a pin", s.tabs, ["output", "endpoint"]);
  await page.click('#view-queue [data-collapse="queue"]');
  if (await page.isVisible("#queue") || (await page.$eval("#view-queue", (v) => v.dataset.collapsed)) !== "yes") throw new Error("the docked Queue did not collapse");
  await page.click('#view-session [data-pin="session"]');
  s = await shell();
  expect("docked after an unpin", s.docked, ["queue", "log"]);
  expect("active after an unpin", s.active, "session");
  await page.click('#vtabs [data-view="output"]');
  // Folds close to a one-line summary of what they hold; the sidebar folds away.
  await page.click('details[data-fold="model"] > summary');
  if (await page.isVisible("#models") || (await page.$eval("#fs-model", (e) => e.textContent)) !== "FastH3 V2 · 8 steps") throw new Error("the Model fold did not close to its summary");
  const before = await page.$eval("#main", (m) => m.clientWidth);
  await page.click("#side-toggle");
  if (await page.isVisible("#form") || (await page.$eval("#main", (m) => m.clientWidth)) <= before) throw new Error("the sidebar did not fold away");
  // All of it survives a reload.
  await page.reload();
  await page.waitForSelector("#eng-dot.ok");
  s = await shell();
  expect("docked after a reload", s.docked, ["queue", "log"]);
  expect("sidebar after a reload", s.sidebar, "closed");
  if ((await page.$eval("#view-queue", (v) => v.dataset.collapsed)) !== "yes" || (await page.$eval('details[data-fold="model"]', (d) => d.open))) throw new Error("the collapsed panel or the closed fold did not survive a reload");
  if (!(await page.$$eval("#log .logrow .ev", (xs) => xs.map((x) => x.textContent))).includes("job.submitted")) throw new Error("the log did not survive a reload");
  await page.click("#side-toggle");
  await page.click('#view-queue [data-collapse="queue"]');
  await page.click('details[data-fold="model"] > summary');
  console.log("  pin, collapse, unpin, folds, the sidebar and the log: all kept across a reload");

  // In place: the clip's name. Escape cancels, Enter saves; the session shows it and a reload keeps it.
  await page.waitForFunction(() => !document.getElementById("clip-title").hidden);
  await page.click("#clip-title .ip-edit");
  await page.fill("#clip-title .ip-input", "thrown away");
  await page.press("#clip-title .ip-input", "Escape");
  if ((await page.$eval("#clip-title .ip-text", (e) => e.textContent)) !== "Untitled clip") throw new Error("Escape did not cancel the name");
  await page.click("#clip-title .ip-edit");
  await page.fill("#clip-title .ip-input", "Rain street, take 1");
  await page.click("#clip-title .ip-save");
  await page.reload();
  await page.waitForSelector("#eng-dot.ok");
  await page.waitForFunction(() => document.querySelector("#clip-title .ip-text")?.textContent === "Rain street, take 1" && document.querySelector("#history .clip .text")?.textContent === "Rain street, take 1");
  if (!/rain-street-take-1\.mp4$/.test(await page.$eval("#links a[download]", (a) => a.getAttribute("download")))) throw new Error("the download does not take the clip's name");
  console.log("  in place: the clip named, kept by the session, used for the download");
  if (await overflow() > 0) throw new Error(`the wide layout overflows by ${await overflow()}px`);
  await page.evaluate(() => localStorage.setItem("studio.layout", JSON.stringify({ pinned: ["queue", "log"] })));
  await page.reload();
  await page.waitForSelector("#eng-dot.ok");
  await page.waitForFunction(() => document.getElementById("video").readyState >= 2, null, { timeout: 15000 });
  fs.mkdirSync(DOCS, { recursive: true });
  await page.screenshot({ path: path.join(DOCS, "screenshot-wide.png") });

  // Medium: no dock, the pinned views are tabs again. Narrow: one view at a time, the form among them.
  await page.setViewportSize({ width: 1000, height: 800 });
  await page.waitForFunction(() => document.getElementById("app").dataset.size === "medium");
  s = await shell();
  expect("medium tabs", s.tabs, ["output", "queue", "session", "log", "endpoint"]);
  expect("medium dock", s.docked, []);
  expect("medium shown", s.shown, ["compose", "output"]);
  if (await page.isVisible("#dock") || await overflow() > 0) throw new Error(`medium: the dock shows or the layout overflows (${await overflow()}px)`);
  for (const v of ["queue", "session", "log", "endpoint", "output"]) { await page.click(`#vtabs [data-view="${v}"]`); if (await overflow() > 0) throw new Error(`medium ${v}: overflows by ${await overflow()}px`); }
  console.log(`  medium (1000): sidebar + tabs ${s.tabs.join(", ")}, no dock`);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForFunction(() => document.getElementById("app").dataset.size === "narrow");
  s = await shell();
  expect("narrow tabs", s.tabs, ["compose", "output", "queue", "session", "log", "endpoint"]);
  expect("narrow shown", s.shown, [s.active]);
  for (const v of s.tabs) {
    await page.click(`#vtabs [data-view="${v}"]`);
    expect(`narrow ${v} shown`, (await shell()).shown, [v]);
    if (await overflow() > 0) throw new Error(`narrow ${v}: overflows by ${await overflow()}px`);
  }
  // Generating from the form brings the output forward.
  await page.click('#vtabs [data-view="compose"]');
  await page.click("#go");
  await page.waitForFunction(() => document.getElementById("app").dataset.active === "output", null, { timeout: 8000 });
  await page.waitForSelector(".stage.active, .stage.done");
  console.log("  narrow (390): one view at a time; Generate brings the output forward; no horizontal overflow at any size");
  // Back on a wide screen the dock returns as it was.
  await page.setViewportSize({ width: 1600, height: 950 });
  await page.waitForFunction(() => document.getElementById("app").dataset.size === "wide");
  expect("wide again", (await shell()).docked, ["queue", "log"]);
  await ctx.close();
  if (errors.filter((e) => !/404/.test(e)).length) throw new Error(`page errors: ${errors.join(" | ")}`);
  console.log(`  layout flow OK; screenshots: docs/screenshot-wide.png, docs/screenshot-log.png`);
}

async function main() {
  const media = makeMedia();
  const server = await startServer(media);
  const base = `http://127.0.0.1:${server.address().port}`;
  console.log(`mock studio at ${base} (token: ${TOKEN}; media via ${media.made})`);
  if (SERVE) { console.log("serving; Ctrl-C to stop"); return; }
  const { chromium } = require("playwright");
  const browser = await chromium.launch();
  try {
    if (LAYOUT) await layoutFlow(browser, base);
    else if (QUEUE) await queueFlow(browser, base);
    else if (SEGMENTS) await segmentsFlow(browser, base);
    else if (LIVE) await liveFlow(browser, base);
    else if (STORY) await storyFlow(browser, base);
    else if (FAMILY === "h3") await h3Flow(browser, base);
    else {
      const expect = { fastwan: "fastwan-1.3b", ltx: "ltx25-distill-sol", wan: "fastwan22-ti2v-5b", "fv-h3": "fasth3-4step-vsa" }[FAMILY];
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 });
      const page = await ctx.newPage();
      const errors = [];
      page.on("pageerror", (e) => errors.push(String(e)));
      await checkFamily(page, base, FAMILY, expect);
      if (errors.length) throw new Error(`page errors: ${errors.join(" | ")}`);
      await ctx.close();
    }
  } finally {
    await browser.close();
    server.close();
    fs.rmSync(media.dir, { recursive: true, force: true });
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
