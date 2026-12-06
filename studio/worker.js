// FastVideo Studio Worker: serves the page from the asset store and proxies
// the RunPod endpoint behind one shared token. No framework, no runtime deps.
//
//   GET  /api/catalog           the catalog (public)
//   GET  /api/health            the endpoint's workers / queue counts
//   POST /api/jobs              body = jobs.md `input` → RunPod /run
//   GET  /api/jobs/:id          RunPod /status/:id, normalised
//   POST /api/jobs/:id/cancel   RunPod /cancel/:id
//   POST /api/uploads           a file into R2 under uploads/<yyyy-mm>/…
//   POST /api/info              RunPod /runsync with {"op": "info"}
//   GET  /api/pod               the pod backend (docs/pod-mode.md): its record, RunPod state, health
//   POST /api/pod               create the pod (RunPod REST v2 POST /v2/pods, the worker image in `serve` mode)
//   DELETE /api/pod             terminate it
//   POST /api/streams           open a live stream on the pod ({model, prompt, max_seconds?, …}) → the stream object (playback.whep_url)
//   GET  /api/streams/:id       its state; POST /api/streams/:id/commands {type, data}; DELETE /api/streams/:id stops it
//   POST /api/segments          the next segment of a stream ({stream_id, segment_index, model, prompt, duration_sec, …}) → 202 segment
//   GET  /api/segments/:id      the segment (video_url once succeeded); GET / DELETE /api/segments/streams/:id its session
//
// A job input with `backend: "pod"` goes to the pod's /jobs instead of the
// queue endpoint; its id is `pod_<id>` and status / cancel follow it.
//
// Secrets: RUNPOD_API_KEY, RUNPOD_ENDPOINT_ID, STUDIO_TOKEN; for the pod
// CF_ACCOUNT_ID + CF_STREAM_API_TOKEN (live streams). Vars: ENDPOINT_LABEL,
// POD_IMAGE, POD_GPU, POD_DC, POD_VOLUME, POD_DISK_GB, POD_HOURS, POD_MIN_CUDA, POD_MIN_RAM_GB,
// STUDIO_R2_ENDPOINT, STUDIO_R2_BUCKET.
import catalog from "../catalog/catalog.json" with { type: "json" };

const RUNPOD = "https://api.runpod.ai/v2";
const RUNPOD_REST = "https://api.runpod.io/v2"; // REST v2 (v1 at rest.runpod.io is retired)
const POD_RECORD = "studio/pod.json";
const POD_DEFAULTS = { gpu: "NVIDIA RTX PRO 6000 Blackwell Server Edition", dc: "EU-RO-1", volume: "bz0ofkfx45", disk: 300, hours: 4, minCuda: "13.0", minRamGb: 150 };
const POD_HEALTH_TIMEOUT_MS = 8_000;
const EXECUTION_TIMEOUT_MS = 1_800_000; // 30 min: the longest jobs (Regen-2K) run ~8 min
const INFO_TIMEOUT_MS = 60_000;
const STATUSES = new Set(["IN_QUEUE", "IN_PROGRESS", "COMPLETED", "FAILED", "CANCELLED", "TIMED_OUT"]);
const UPLOAD_LIMIT = catalog.upload_limits?.r2_upload_bytes ?? 536_870_912;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) return env.ASSETS ? env.ASSETS.fetch(request) : text("not found", 404);
    try {
      return await handleApi(request, env, url);
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message }, e.status);
      return json({ error: `studio: ${e?.message || e}` }, 502);
    }
  },
};

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// ---- routing ---------------------------------------------------------------
async function handleApi(request, env, url) {
  const path = url.pathname.replace(/\/+$/, "");
  const method = request.method.toUpperCase();
  if (method === "OPTIONS") return new Response(null, { status: 204, headers: noStore() });
  if (path === "/api/catalog") return method === "GET" ? json(catalog) : methodNotAllowed("GET");
  // A crowd channel is authenticated by its provider's signature, not the studio token.
  if (path === "/api/channels/twilio") return method === "POST" ? twilioWebhook(request, env, url) : methodNotAllowed("POST");
  requireToken(request, env);
  if (method === "POST") requireSameOrigin(request, url);

  if (path === "/api/health") return method === "GET" ? health(env) : methodNotAllowed("GET");
  if (path === "/api/jobs") return method === "POST" ? submitJob(request, env) : methodNotAllowed("POST");
  if (path === "/api/uploads") return method === "POST" ? upload(request, env) : methodNotAllowed("POST");
  if (path === "/api/info") return method === "POST" ? info(env) : methodNotAllowed("POST");
  if (path === "/api/pod") {
    if (method === "GET") return podStatus(env);
    if (method === "POST") return podCreate(request, env);
    if (method === "DELETE") return podDelete(env);
    return methodNotAllowed("GET, POST, DELETE");
  }
  const job = path.match(/^\/api\/jobs\/([A-Za-z0-9_-]+)(\/cancel)?$/);
  if (job && !job[2]) return method === "GET" ? jobStatus(job[1], env) : methodNotAllowed("GET");
  if (job) return method === "POST" ? cancelJob(job[1], env) : methodNotAllowed("POST");
  if (path === "/api/segments") return method === "POST" ? segmentNext(request, env) : methodNotAllowed("POST");
  const segStream = path.match(/^\/api\/segments\/streams\/([A-Za-z0-9_.-]+)$/);
  if (segStream) {
    if (method === "GET") return segmentStream(segStream[1], env);
    if (method === "DELETE") return segmentStreamClose(segStream[1], env);
    return methodNotAllowed("GET, DELETE");
  }
  const seg = path.match(/^\/api\/segments\/([A-Za-z0-9_.-]+)$/);
  if (seg) return method === "GET" ? segmentStatus(seg[1], env) : methodNotAllowed("GET");
  if (path === "/api/story") {
    if (method === "POST") return storyOpen(request, env);
    if (method === "GET") return storyList(env);
    return methodNotAllowed("GET, POST");
  }
  if (path === "/api/story/snapshots") return method === "GET" ? storySnapshots(env) : methodNotAllowed("GET");
  const story = path.match(/^\/api\/story\/([A-Za-z0-9_-]{1,64})(?:\/(events|directions|ack))?$/);
  if (story) {
    const [, id, sub] = story;
    if (!sub) {
      if (method === "GET") return storyStatus(id, env);
      if (method === "DELETE") return storyStop(id, env);
      return methodNotAllowed("GET, DELETE");
    }
    if (sub === "events") return method === "GET" ? storyEvents(id, url, env) : methodNotAllowed("GET");
    return method === "POST" ? storyPost(id, sub, request, env) : methodNotAllowed("POST");
  }
  if (path === "/api/streams") return method === "POST" ? streamOpen(request, env) : methodNotAllowed("POST");
  const stream = path.match(/^\/api\/streams\/([A-Za-z0-9_-]+)(\/commands)?$/);
  if (stream && stream[2]) return method === "POST" ? streamCommand(stream[1], request, env) : methodNotAllowed("POST");
  if (stream) {
    if (method === "GET") return streamStatus(stream[1], env);
    if (method === "DELETE") return streamStop(stream[1], env);
    return methodNotAllowed("GET, DELETE");
  }
  throw new HttpError(404, "no such route");
}

// ---- guards ----------------------------------------------------------------
function requireToken(request, env) {
  const expected = env.STUDIO_TOKEN;
  if (!expected) throw new HttpError(503, "STUDIO_TOKEN is not set on this Worker");
  const given = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (!given || !sameSecret(given, expected)) throw new HttpError(401, "unlock the studio with its token");
}

// Constant-time string compare (the Worker has no timingSafeEqual on strings).
function sameSecret(a, b) {
  const x = new TextEncoder().encode(a), y = new TextEncoder().encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i % x.length] ?? 0) ^ (y[i % y.length] ?? 0);
  return diff === 0;
}

// The engines' rule: a cross-site form POST skips the preflight, so a foreign
// Origin is refused outright. Same-origin and origin-less (curl) requests pass.
function requireSameOrigin(request, url) {
  const origin = request.headers.get("Origin");
  if (origin && origin !== url.origin) throw new HttpError(403, `foreign origin ${origin}`);
}

function requireEndpoint(env) {
  if (!env.RUNPOD_API_KEY || !env.RUNPOD_ENDPOINT_ID) throw new HttpError(503, "RUNPOD_API_KEY / RUNPOD_ENDPOINT_ID are not set on this Worker");
}

// ---- RunPod ---------------------------------------------------------------
async function runpod(env, path, { method = "GET", body, timeoutMs } = {}) {
  requireEndpoint(env);
  const init = {
    method,
    headers: { Authorization: `Bearer ${env.RUNPOD_API_KEY}`, Accept: "application/json" },
  };
  if (body !== undefined) { init.headers["Content-Type"] = "application/json"; init.body = JSON.stringify(body); }
  if (timeoutMs) init.signal = AbortSignal.timeout(timeoutMs);
  let r;
  try { r = await fetch(`${RUNPOD}/${env.RUNPOD_ENDPOINT_ID}${path}`, init); }
  catch (e) { throw new HttpError(502, `RunPod unreachable: ${e?.name === "TimeoutError" ? "timed out" : e?.message || e}`); }
  const textBody = await r.text();
  let data;
  try { data = textBody ? JSON.parse(textBody) : {}; } catch { data = { raw: textBody }; }
  if (!r.ok) throw new HttpError(r.status === 401 || r.status === 403 ? 502 : r.status, `RunPod ${path} answered ${r.status}: ${errText(data.error) || data.raw || textBody}`.slice(0, 400));
  return data;
}

async function health(env) {
  const [h, pod] = await Promise.all([runpod(env, "/health"), podSummary(env).catch((e) => ({ error: e.message }))]);
  return json({ label: env.ENDPOINT_LABEL || "", workers: h.workers || {}, jobs: h.jobs || {}, pod });
}

async function submitJob(request, env) {
  const input = await readJson(request);
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new HttpError(400, "the body must be a JSON object (the job input)");
  const backend = input.backend ?? "serverless";
  delete input.backend;
  if (backend !== "serverless" && backend !== "pod") throw new HttpError(400, `backend must be serverless or pod, not ${backend}`);
  if ((input.op ?? "generate") === "generate") {
    if (typeof input.prompt !== "string" || !input.prompt.trim()) throw new HttpError(400, "prompt is required");
    if (input.prompt.length > 2000) throw new HttpError(400, "prompt is over 2000 characters");
    if (!catalog.engines[input.engine]) throw new HttpError(400, `unknown engine ${input.engine}`);
    if (!catalog.models.some((m) => m.engine === input.engine && m.id === input.model)) throw new HttpError(400, `unknown model ${input.model} for ${input.engine}`);
  }
  if (backend === "pod") {
    const rec = await podRecord(env);
    if (!rec) throw new HttpError(409, "no pod is running: start one first (POST /api/pod)");
    const r = await pod(env, rec, "/jobs", { method: "POST", body: { input } });
    if (!r.id) throw new HttpError(502, "the pod gave no job id");
    return json({ id: `pod_${r.id}`, status: normalStatus(r.status), backend: "pod" }, 202);
  }
  const r = await runpod(env, "/run", { method: "POST", body: { input, policy: { executionTimeout: EXECUTION_TIMEOUT_MS } } });
  if (!r.id) throw new HttpError(502, "RunPod /run gave no job id");
  return json({ id: r.id, status: normalStatus(r.status), backend: "serverless" }, 202);
}

async function jobStatus(id, env) {
  if (id.startsWith("pod_")) {
    const rec = await podRecord(env);
    if (!rec) throw new HttpError(404, "no pod is running: the job is gone with it");
    const r = await pod(env, rec, `/jobs/${id.slice(4)}`);
    const s = normaliseStatus(id.slice(4), r);
    s.id = id; s.backend = "pod";
    return json(s);
  }
  const r = await runpod(env, `/status/${id}`);
  return json(normaliseStatus(id, r));
}

async function cancelJob(id, env) {
  if (id.startsWith("pod_")) {
    const rec = await podRecord(env);
    if (!rec) throw new HttpError(404, "no pod is running");
    const r = await pod(env, rec, `/jobs/${id.slice(4)}/cancel`, { method: "POST" });
    return json({ id, status: normalStatus(r.status || "CANCELLED"), backend: "pod" });
  }
  const r = await runpod(env, `/cancel/${id}`, { method: "POST" });
  return json({ id, status: normalStatus(r.status || "CANCELLED") });
}

// ---- the pod backend (docs/pod-mode.md) -------------------------------------
// One pod at a time, its record in the bucket. RunPod's REST v2 creates and
// terminates it; the pod's own `serve` answers jobs with its per-pod token.
async function runpodRest(env, path, { method = "GET", body, timeoutMs = 60_000 } = {}) {
  if (!env.RUNPOD_API_KEY) throw new HttpError(503, "RUNPOD_API_KEY is not set on this Worker");
  const init = { method, headers: { Authorization: `Bearer ${env.RUNPOD_API_KEY}`, Accept: "application/json" }, signal: AbortSignal.timeout(timeoutMs) };
  if (body !== undefined) { init.headers["Content-Type"] = "application/json"; init.body = JSON.stringify(body); }
  let r;
  try { r = await fetch(`${RUNPOD_REST}${path}`, init); }
  catch (e) { throw new HttpError(502, `RunPod unreachable: ${e?.name === "TimeoutError" ? "timed out" : e?.message || e}`); }
  const textBody = await r.text();
  let data;
  try { data = textBody ? JSON.parse(textBody) : {}; } catch { data = { raw: textBody }; }
  if (!r.ok) throw new HttpError(r.status === 401 || r.status === 403 ? 502 : r.status, `RunPod ${method} ${path} answered ${r.status}: ${errText(data.error) || errText(data.message) || data.raw || textBody}`.slice(0, 400));
  return data;
}

// fv-serve reports `{error: {message, type, param}}` and the pod relays it
// verbatim, so an error field is not always a string (it printed as
// "[object Object]" on the page, 2026-11-21).
function errText(e) {
  if (e == null) return "";
  if (typeof e === "string") return e;
  if (typeof e !== "object") return String(e);
  const m = e.message || e.error || e.detail || e.msg;
  const where = e.param ? ` (${e.param})` : "";
  return m ? `${typeof m === "string" ? m : JSON.stringify(m)}${where}` : JSON.stringify(e);
}

async function pod(env, rec, path, { method = "GET", body, timeoutMs = 60_000 } = {}) {
  const init = { method, headers: { Authorization: `Bearer ${rec.token}`, Accept: "application/json" }, signal: AbortSignal.timeout(timeoutMs) };
  if (body !== undefined) { init.headers["Content-Type"] = "application/json"; init.body = JSON.stringify(body); }
  let r;
  try { r = await fetch(`${rec.url}${path}`, init); }
  catch (e) { throw new HttpError(502, `the pod is unreachable: ${e?.name === "TimeoutError" ? "timed out" : e?.message || e}`); }
  const textBody = await r.text();
  let data;
  try { data = textBody ? JSON.parse(textBody) : {}; } catch { data = { raw: textBody }; }
  if (!r.ok) {
    // A sidecar's death carries its log tail; one of its lines names the cause
    // ("Address already in use", a missing tree, a load error). Request traces
    // are noise and sit last, so skip them and prefer a line that reports an
    // error.
    const why = podWhy(data);
    throw new HttpError(r.status === 401 ? 502 : r.status, `the pod answered ${r.status} on ${path}: ${errText(data.error) || data.raw || textBody}${why ? ` (${why})` : ""}`.slice(0, 600));
  }
  return data;
}

// The line of a pod error's log tail that names the cause (request traces skipped).
function podWhy(data) {
  const tail = Array.isArray(data?.log_tail) ? data.log_tail.map((l) => String(l).replace(/\x1b\[[0-9;]*m/g, "").trim()).filter(Boolean) : [];
  const lines = tail.filter((l) => !/tower_http|on_failure|on_response|classification=/.test(l));
  return [...lines].reverse().find((l) => /\bERROR\b|error=|failed|refused|No such file|not found/i.test(l)) || lines[lines.length - 1];
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// RunPod's proxy cuts a request at 120 s and staging + loading a cold model takes minutes: the pod
// warms the model on a thread (POST /warm answers at once) and this polls it, so opening a stream or
// a segment session finds the model resident. An older pod image has no /warm (404): the open call
// then loads the model itself, as before.
async function podWarm(env, rec, model, { pollMs = 4000, maxMs = 540_000 } = {}) {
  let s;
  try { s = await pod(env, rec, "/warm", { method: "POST", body: { model }, timeoutMs: 30_000 }); }
  catch (e) { if (e instanceof HttpError && e.status === 404) return; throw e; }
  const t0 = Date.now();
  while (s.state === "loading") {
    if (Date.now() - t0 > maxMs) throw new HttpError(504, `${model} is still loading after ${Math.round(maxMs / 1000)} s`);
    await sleep(pollMs);
    s = await pod(env, rec, `/warm/${encodeURIComponent(model)}`, { timeoutMs: 30_000 });
  }
  if (s.state === "failed") {
    const why = podWhy(s);
    throw new HttpError(503, `${errText(s.error) || "the model failed to load"}${why ? ` (${why})` : ""}`.slice(0, 600));
  }
}

async function podRecord(env) {
  if (!env.UPLOADS) throw new HttpError(503, "no UPLOADS bucket is bound to this Worker");
  const obj = await env.UPLOADS.get(POD_RECORD);
  if (!obj) return null;
  try { return JSON.parse(await obj.text()); } catch { return null; }
}

async function savePodRecord(env, rec) {
  await env.UPLOADS.put(POD_RECORD, JSON.stringify(rec), { httpMetadata: { contentType: "application/json" } });
}

export function podUrl(id) { return `https://${id}-8000.proxy.runpod.net`; }

function podSettings(env) {
  return {
    image: env.POD_IMAGE || "",
    gpu: env.POD_GPU || POD_DEFAULTS.gpu,
    dc: env.POD_DC || POD_DEFAULTS.dc,
    volume: env.POD_VOLUME || POD_DEFAULTS.volume,
    disk: Number(env.POD_DISK_GB) || POD_DEFAULTS.disk,
    hours: Number(env.POD_HOURS) || POD_DEFAULTS.hours,
    minCuda: env.POD_MIN_CUDA || POD_DEFAULTS.minCuda,
    // Host RAM floor (GB) per GPU: RunPod hands out 94 GB hosts too, and Wan 14B was killed loading on one.
    minRamGb: env.POD_MIN_RAM_GB !== undefined ? Number(env.POD_MIN_RAM_GB) || 0 : POD_DEFAULTS.minRamGb,
  };
}

// The pod's env: the serverless endpoint's (the account's R2 secrets by
// reference, the image), the per-pod serve token, the cap, the key the pod
// terminates itself with, and Cloudflare Stream for live streams.
export function podEnv(env, settings, token) {
  const e = {
    FV_R2_ENDPOINT: "{{ RUNPOD_SECRET_fv_r2_endpoint }}",
    FV_R2_ACCESS_KEY_ID: "{{ RUNPOD_SECRET_fv_r2_access_key_id }}",
    FV_R2_SECRET_ACCESS_KEY: "{{ RUNPOD_SECRET_fv_r2_secret_access_key }}",
    FV_R2_BUCKET: "{{ RUNPOD_SECRET_fv_r2_bucket }}",
    STUDIO_R2_ACCESS_KEY_ID: "{{ RUNPOD_SECRET_studio_r2_access_key_id }}",
    STUDIO_R2_SECRET_ACCESS_KEY: "{{ RUNPOD_SECRET_studio_r2_secret_access_key }}",
    STUDIO_R2_BUCKET: env.STUDIO_R2_BUCKET || "fastvideo-studio",
    STUDIO_IMAGE: settings.image,
    STUDIO_SERVE_TOKEN: token,
    STUDIO_POD_HOURS: String(settings.hours),
    RUNPOD_API_KEY: env.RUNPOD_API_KEY,
  };
  if (env.STUDIO_R2_ENDPOINT) e.STUDIO_R2_ENDPOINT = env.STUDIO_R2_ENDPOINT;
  if (env.CF_ACCOUNT_ID && env.CF_STREAM_API_TOKEN) { e.FV_CF_ACCOUNT_ID = env.CF_ACCOUNT_ID; e.FV_CF_STREAM_API_TOKEN = env.CF_STREAM_API_TOKEN; }
  return e;
}

// RunPod REST v2 `POST /v2/pods` (CreatePodRequest).
export function podCreateBody(env, settings, token, name) {
  return {
    name,
    image: settings.image,
    cloud: "SECURE",
    gpu: { id: settings.gpu, count: 1, minCudaVersion: settings.minCuda, ...(settings.minRamGb > 0 ? { minRamPerGpu: settings.minRamGb } : {}) },
    disk: settings.disk,
    ports: ["8000/http"],
    cmd: ["serve"],
    env: podEnv(env, settings, token),
    mounts: { network: [{ volumeId: settings.volume, path: "/runpod-volume" }] },
    dataCenterIds: [settings.dc],
  };
}

async function podSummary(env) {
  const rec = await podRecord(env);
  if (!rec) return { state: "none" };
  const out = { state: "unknown", id: rec.id, image: rec.image, created_at: rec.created_at, hours: rec.hours, gpu: rec.gpu };
  try {
    const p = await runpodRest(env, `/pods/${rec.id}`, { timeoutMs: 15_000 });
    out.state = String(p.status || "unknown").toLowerCase();
    out.cost = p.cost; out.dc = p.dataCenterId; out.gpu = p.gpu?.id || rec.gpu;
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) out.state = "gone";
    else out.error = e.message;
  }
  if (out.state === "running") {
    try { out.health = await pod(env, rec, "/health", { timeoutMs: POD_HEALTH_TIMEOUT_MS }); out.ready = true; }
    catch (e) { out.ready = false; out.health_error = e.message; }
  }
  return out;
}

async function podStatus(env) {
  return json(await podSummary(env));
}

async function podCreate(request, env) {
  const settings = podSettings(env);
  const body = (await readJson(request).catch(() => null)) || {};
  if (body.hours != null) { const h = Number(body.hours); if (!(h > 0 && h <= 24)) throw new HttpError(400, "hours must be in (0, 24]"); settings.hours = h; }
  if (!settings.image) throw new HttpError(503, "POD_IMAGE is not set on this Worker");
  const existing = await podSummary(env);
  if (existing.state !== "none" && existing.state !== "gone" && existing.state !== "terminated") throw new HttpError(409, `a pod is already ${existing.state} (${existing.id}); stop it first`);
  const token = randomId() + randomId();
  const name = `studio-pod-${new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "")}`;
  const p = await runpodRest(env, "/pods", { method: "POST", body: podCreateBody(env, settings, token, name), timeoutMs: 90_000 });
  if (!p.id) throw new HttpError(502, "RunPod gave the pod no id");
  const rec = { id: p.id, url: podUrl(p.id), token, image: settings.image, gpu: settings.gpu, dc: settings.dc, hours: settings.hours, created_at: new Date().toISOString() };
  await savePodRecord(env, rec);
  return json({ state: String(p.status || "provisioning").toLowerCase(), id: p.id, image: rec.image, gpu: rec.gpu, dc: rec.dc, hours: rec.hours, created_at: rec.created_at, cost: p.cost }, 201);
}

async function podDelete(env) {
  const rec = await podRecord(env);
  if (!rec) throw new HttpError(404, "no pod is running");
  let state = "terminated";
  try { await runpodRest(env, `/pods/${rec.id}`, { method: "DELETE", timeoutMs: 60_000 }); }
  catch (e) { if (!(e instanceof HttpError && e.status === 404)) throw e; state = "gone"; }
  await env.UPLOADS.delete(POD_RECORD);
  return json({ state, id: rec.id });
}

async function info(env) {
  const r = await runpod(env, "/runsync", { method: "POST", body: { input: { op: "info" } }, timeoutMs: INFO_TIMEOUT_MS });
  const s = normaliseStatus(r.id || "info", r);
  if (s.status !== "COMPLETED") throw new HttpError(502, s.error || `info job ${s.status}`);
  return json(s.output || {});
}

function normalStatus(s) {
  const u = String(s || "").toUpperCase();
  return STATUSES.has(u) ? u : "IN_QUEUE";
}

// RunPod's /status: `output` holds the SDK's last progress_update while the
// job runs and the handler's result once it is COMPLETED. A handler that
// refuses a job returns {"error", "where"} as its output: that is a failure.
export function normaliseStatus(id, r) {
  const out = { id: r.id || id, status: normalStatus(r.status) };
  const output = r.output && typeof r.output === "object" ? r.output : null;
  if (out.status === "IN_PROGRESS" || out.status === "IN_QUEUE") {
    if (output && (output.stage || output.elapsed_s != null)) out.progress = output;
  } else if (out.status === "COMPLETED") {
    if (output && output.error && !output.video_url) {
      out.status = "FAILED";
      out.error = output.where ? `${output.error} (${output.where})` : String(output.error);
    } else if (output) out.output = output;
  }
  if (r.error) out.error = typeof r.error === "string" ? r.error : JSON.stringify(r.error);
  if (out.status === "FAILED" && !out.error) out.error = "the job failed without a message";
  if (r.delayTime != null) out.delayTime = r.delayTime;
  if (r.executionTime != null) out.executionTime = r.executionTime;
  if (r.workerId) out.workerId = r.workerId;
  return out;
}

// ---- live streams on the pod (docs/pod-mode.md phase 2) ----------------------
async function podRequired(env) {
  const rec = await podRecord(env);
  if (!rec) throw new HttpError(409, "no pod is running: start one first (POST /api/pod)");
  return rec;
}

async function streamOpen(request, env) {
  const body = await readJson(request);
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "the body must be a JSON object");
  if (typeof body.prompt !== "string" || !body.prompt.trim()) throw new HttpError(400, "prompt is required");
  if (body.prompt.length > 2000) throw new HttpError(400, "prompt is over 2000 characters");
  if (!catalog.models.some((m) => m.engine === "fastvideo" && m.id === body.model)) throw new HttpError(400, `unknown fastvideo model ${body.model}`);
  const rec = await podRequired(env);
  await podWarm(env, rec, body.model, env.WARM_POLL_MS ? { pollMs: Number(env.WARM_POLL_MS) } : {});
  const r = await pod(env, rec, "/streams", { method: "POST", body, timeoutMs: 600_000 });
  return json(r, 201);
}

async function streamStatus(id, env) {
  const rec = await podRequired(env);
  return json(await pod(env, rec, `/streams/${id}`, { timeoutMs: 30_000 }));
}

async function streamCommand(id, request, env) {
  const body = await readJson(request);
  if (!body || typeof body.type !== "string") throw new HttpError(400, "a command is {type, data?}");
  const rec = await podRequired(env);
  return json(await pod(env, rec, `/streams/${id}/commands`, { method: "POST", body, timeoutMs: 60_000 }));
}

async function streamStop(id, env) {
  const rec = await podRequired(env);
  await pod(env, rec, `/streams/${id}`, { method: "DELETE", timeoutMs: 60_000 });
  return json({ id, state: "closed" });
}

// ---- segments on the pod (docs/pod-mode.md phase 3) --------------------------
// An h3-engine model with text-to-video and first-frame-to-video chains its segments on the last frame
// (the pod runs each as an fl2v job on the previous segment's last frame: fv-serve's H3 build does not
// reproduce its anchor). Segments are 5 s or more there (the H3 frame floor is 124).
export function segmentChains(m) {
  return m.engine === "h3" && !m.hidden && !m.cli_only && (m.tasks || []).includes("t2v") && (m.tasks || []).includes("fl2v");
}

async function segmentNext(request, env) {
  const body = await readJson(request);
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "the body must be a JSON object");
  if (typeof body.prompt !== "string" || !body.prompt.trim()) throw new HttpError(400, "prompt is required");
  if (body.prompt.length > 2000) throw new HttpError(400, "prompt is over 2000 characters");
  if (typeof body.stream_id !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(body.stream_id)) throw new HttpError(400, "stream_id: 1-64 of letters, digits, - _");
  if (!Number.isInteger(body.segment_index) || body.segment_index < 0) throw new HttpError(400, "segment_index must be a non-negative integer");
  const model = catalog.models.find((m) => m.id === body.model && (m.engine === "fastvideo" || segmentChains(m)));
  if (!model) throw new HttpError(400, `unknown fastvideo model ${body.model}`);
  if (body.duration_sec != null && !(body.duration_sec >= 0.5 && body.duration_sec <= 30)) throw new HttpError(400, "duration_sec must be in [0.5, 30]");
  const rec = await podRequired(env);
  // An h3-engine model renders its segment as a job on the pod's queue (staging included): nothing to warm.
  if (model.engine === "fastvideo") await podWarm(env, rec, body.model, env.WARM_POLL_MS ? { pollMs: Number(env.WARM_POLL_MS) } : {});
  const r = await pod(env, rec, "/segments", { method: "POST", body, timeoutMs: 600_000 });
  return json(r, 202);
}

async function segmentStatus(id, env) {
  const rec = await podRequired(env);
  return json(await pod(env, rec, `/segments/${id}`, { timeoutMs: 120_000 }));
}

async function segmentStream(id, env) {
  const rec = await podRequired(env);
  return json(await pod(env, rec, `/segments/streams/${id}`, { timeoutMs: 30_000 }));
}

async function segmentStreamClose(id, env) {
  const rec = await podRequired(env);
  await pod(env, rec, `/segments/streams/${id}`, { method: "DELETE", timeoutMs: 60_000 });
  return json({ stream_id: id, state: "closed" });
}

// ---- story streams on the pod (docs/story-streams.md) ---------------------------
// A world bible (premise, style, cast), a direction queue and a pipeline that plans the next segment
// while the last renders, chained on the last frame (an h3-engine model). The pod does the work; these
// routes validate the request, check the model and forward.
async function storyOpen(request, env) {
  const body = await readJson(request);
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "the body must be a JSON object");
  // A saved story goes on: the same world, cast and ledger, rendered from text (the pod keeps the snapshot in the bucket).
  if (body.resume !== undefined) {
    if (typeof body.resume !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(body.resume)) throw new HttpError(400, "resume: a story id");
    const rec = await podRequired(env);
    return json(await pod(env, rec, "/story", { method: "POST", body: { resume: body.resume }, timeoutMs: 60_000 }), 201);
  }
  const w = body.world;
  if (!w || typeof w !== "object" || typeof w.premise !== "string" || !w.premise.trim()) throw new HttpError(400, "world.premise is required");
  if (w.premise.length > 50_000) throw new HttpError(400, "world.premise is over 50,000 characters");
  // An h3-engine model chains on the last frame; a fastvideo-rs model keeps its own state in fv-serve's segment session.
  const model = catalog.models.find((m) => m.id === body.generation?.model && (segmentChains(m) || (m.engine === "fastvideo" && !m.hidden && !m.cli_only && (m.tasks || []).includes("t2v"))));
  if (!model) throw new HttpError(400, `generation.model ${JSON.stringify(body.generation?.model)}: an h3-engine model that does text to video and first-frame to video, or a fastvideo-rs model that does text to video`);
  if (body.title != null && (typeof body.title !== "string" || body.title.length > 200)) throw new HttpError(400, "title must be a string of at most 200 characters");
  const rec = await podRequired(env);
  // The story's thread loads the model itself (no request waits on it), but a cold fastvideo-rs model is staged first like a segment session.
  if (model.engine === "fastvideo") await podWarm(env, rec, model.id, env.WARM_POLL_MS ? { pollMs: Number(env.WARM_POLL_MS) } : {});
  return json(await pod(env, rec, "/story", { method: "POST", body, timeoutMs: 60_000 }), 201);
}

async function storySnapshots(env) {
  const rec = await podRequired(env);
  return json(await pod(env, rec, "/story/snapshots", { timeoutMs: 60_000 }));
}

async function storyList(env) {
  const rec = await podRequired(env);
  return json(await pod(env, rec, "/story", { timeoutMs: 30_000 }));
}

async function storyStatus(id, env) {
  const rec = await podRequired(env);
  return json(await pod(env, rec, `/story/${id}`, { timeoutMs: 30_000 }));
}

async function storyEvents(id, url, env) {
  const since = Number(url.searchParams.get("since"));
  const rec = await podRequired(env);
  return json(await pod(env, rec, `/story/${id}/events?since=${Number.isInteger(since) && since >= 0 ? since : 0}`, { timeoutMs: 30_000 }));
}

async function storyPost(id, sub, request, env) {
  const body = await readJson(request);
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "the body must be a JSON object");
  if (sub === "directions") {
    if (typeof body.text !== "string" || !body.text.trim()) throw new HttpError(400, "text is required");
    if (body.text.length > 500) throw new HttpError(400, "a direction is at most 500 characters");
  } else if (!Number.isInteger(body.watched) || body.watched < 0) {
    throw new HttpError(400, "watched must be a non-negative integer (the segments played)");
  }
  const rec = await podRequired(env);
  return json(await pod(env, rec, `/story/${id}/${sub}`, { method: "POST", body, timeoutMs: 30_000 }), sub === "directions" ? 202 : 200);
}

async function storyStop(id, env) {
  const rec = await podRequired(env);
  return json(await pod(env, rec, `/story/${id}`, { method: "DELETE", timeoutMs: 60_000 }));
}

// ---- crowd steering: Twilio SMS and WhatsApp (docs/story-streams.md) ---------------------------
// Point a Twilio number's (or WhatsApp sender's) messaging webhook at POST /api/channels/twilio and set
// TWILIO_AUTH_TOKEN; the route does not exist without it. Grammar (unreel-cloudflare's): `JOIN K7QX2M`
// binds the sender to the story with that code, after which any text steers it; `K7QX2M: the storm
// breaks` steers once; `LEAVE` unbinds. STORY_ALLOWED_SENDERS (comma separated, Twilio's From) limits who may.
// A sender is stored hashed (R2 studio/story-bindings/<hash>.json) and goes to the pod as that hash.
const TWILIO_JOIN = /^\s*JOIN\s+([A-Z0-9]{6})\s*$/i;
const TWILIO_ONCE = /^\s*([A-Z0-9]{6})\s*:\s*([\s\S]+)$/i;

export async function twilioSignatureOk(token, url, params, signature) {
  const keys = Object.keys(params).sort();
  const data = url + keys.map((k) => k + params[k]).join("");
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(token), { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data)));
  const want = btoa(String.fromCharCode(...mac));
  if (want.length !== signature.length) return false;
  let diff = 0;
  for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ signature.charCodeAt(i);
  return diff === 0;
}

async function hashSender(from) {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`story-sender:${from}`)));
  return [...d].slice(0, 8).map((b) => b.toString(16).padStart(2, "0")).join("");
}

const twiml = (msg) => new Response(`<?xml version="1.0" encoding="UTF-8"?><Response><Message>${String(msg).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c])}</Message></Response>`, { status: 200, headers: { "Content-Type": "text/xml; charset=utf-8", "Cache-Control": "no-store" } });

async function twilioWebhook(request, env, url) {
  if (!env.TWILIO_AUTH_TOKEN) throw new HttpError(404, "not found");
  const params = Object.fromEntries((await request.formData()).entries());
  const base = `${(env.PUBLIC_BASE_URL || url.origin).replace(/\/+$/, "")}${url.pathname}`;
  if (!(await twilioSignatureOk(env.TWILIO_AUTH_TOKEN, base, params, request.headers.get("x-twilio-signature") || ""))) throw new HttpError(403, "forbidden");
  const from = String(params.From || "");
  const allowed = String(env.STORY_ALLOWED_SENDERS || "").split(",").map((x) => x.trim()).filter(Boolean);
  if (allowed.length && !allowed.includes(from)) return twiml("This number is not allowed to steer the stream.");
  const body = String(params.Body || "").trim();
  const channel = from.startsWith("whatsapp:") ? "whatsapp" : "sms";
  const who = await hashSender(from);
  const bindKey = `studio/story-bindings/${who}.json`;
  if (!env.UPLOADS) throw new HttpError(503, "no UPLOADS bucket is bound to this Worker");
  const rec = await podRecord(env);
  const podCall = async (path, init) => pod(env, rec, path, init);
  if (!rec) return twiml("No stream is running right now.");
  if (/^\s*LEAVE\s*$/i.test(body)) { await env.UPLOADS.delete(bindKey); return twiml("You left the stream."); }
  const findByCode = async (code) => (await podCall("/story", { timeoutMs: 30_000 })).streams?.find((s) => String(s.code).toUpperCase() === code.toUpperCase() && !["stopped", "ended"].includes(s.state));
  const join = body.match(TWILIO_JOIN);
  if (join) {
    const st = await findByCode(join[1]);
    if (!st) return twiml("That code is not a running stream.");
    await env.UPLOADS.put(bindKey, JSON.stringify({ storyId: st.id, joinedAt: Date.now() }), { httpMetadata: { contentType: "application/json" } });
    return twiml(`You joined ${st.title || "the stream"}. Text what should happen next; LEAVE to stop.`);
  }
  let storyId, text = body;
  const once = body.match(TWILIO_ONCE);
  if (once) {
    const st = await findByCode(once[1]);
    if (!st) return twiml("That code is not a running stream.");
    storyId = st.id; text = once[2].trim();
  } else {
    const obj = await env.UPLOADS.get(bindKey);
    if (!obj) return twiml("Text JOIN and the stream's code first.");
    try { storyId = JSON.parse(await obj.text()).storyId; } catch { storyId = null; }
    if (!storyId) { await env.UPLOADS.delete(bindKey); return twiml("Text JOIN and the stream's code first."); }
  }
  try {
    await podCall(`/story/${storyId}/directions`, { method: "POST", body: { text, channel, sender: who }, timeoutMs: 30_000 });
  } catch (e) {
    if (!(e instanceof HttpError)) throw e;
    if (/404/.test(e.message)) { await env.UPLOADS.delete(bindKey); return twiml("That stream has ended."); }
    return twiml(`Not accepted: ${String(e.message).replace(/^the pod answered \d+ on [^:]+: /, "").slice(0, 160)}`);
  }
  return twiml("Got it: the story will turn toward that.");
}

// ---- uploads ---------------------------------------------------------------
// Raw body + X-File-Name (what the page sends), or multipart with one file.
async function upload(request, env) {
  if (!env.UPLOADS) throw new HttpError(503, "no UPLOADS bucket is bound to this Worker");
  const ctype = request.headers.get("Content-Type") || "application/octet-stream";
  let name, mime, body, bytes;
  if (/^multipart\/form-data/i.test(ctype)) {
    const form = await request.formData();
    const file = [...form.values()].find((v) => typeof v !== "string");
    if (!file) throw new HttpError(400, "the multipart body holds no file");
    name = file.name; mime = file.type || "application/octet-stream"; bytes = file.size;
    if (bytes > UPLOAD_LIMIT) throw new HttpError(413, `the file is over ${UPLOAD_LIMIT} bytes`);
    body = await file.arrayBuffer();
  } else {
    name = decodeURIComponent(request.headers.get("X-File-Name") || "upload.bin");
    mime = ctype.split(";")[0].trim();
    const len = Number(request.headers.get("Content-Length"));
    if (Number.isFinite(len) && len > 0) {
      if (len > UPLOAD_LIMIT) throw new HttpError(413, `the file is over ${UPLOAD_LIMIT} bytes`);
      bytes = len; body = request.body;
    } else {
      body = await request.arrayBuffer(); bytes = body.byteLength;
      if (bytes > UPLOAD_LIMIT) throw new HttpError(413, `the file is over ${UPLOAD_LIMIT} bytes`);
    }
  }
  if (!bytes) throw new HttpError(400, "the upload is empty");
  const key = uploadKey(name, new Date());
  await env.UPLOADS.put(key, body, { httpMetadata: { contentType: mime }, customMetadata: { name } });
  return json({ r2: key, bytes, mime, name }, 201);
}

export function uploadKey(name, now = new Date(), random = randomId()) {
  const safe = String(name).normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^\w.-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "").slice(0, 80) || "upload";
  const ym = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
  return `uploads/${ym}/${random}-${safe}`;
}

function randomId() {
  const b = new Uint8Array(8); crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

// ---- helpers ---------------------------------------------------------------
async function readJson(request) {
  const ctype = request.headers.get("Content-Type") || "";
  if (!/^application\/json\b/i.test(ctype)) throw new HttpError(415, "send application/json");
  try { return await request.json(); } catch { throw new HttpError(400, "the body is not valid JSON"); }
}

function noStore(extra = {}) {
  return { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...extra };
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: noStore({ "Content-Type": "application/json; charset=utf-8" }) });
}

function text(body, status = 200) {
  return new Response(body, { status, headers: noStore({ "Content-Type": "text/plain; charset=utf-8" }) });
}

function methodNotAllowed(allow) {
  return new Response(JSON.stringify({ error: `use ${allow}` }), { status: 405, headers: noStore({ "Content-Type": "application/json; charset=utf-8", Allow: allow }) });
}
