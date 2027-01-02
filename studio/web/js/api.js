// The Studio Worker's API: one shared token (localStorage `studio.token`),
// JSON calls, uploads. A 401 throws AuthError so the page can re-lock.

export const TOKEN_KEY = "studio.token";

export class AuthError extends Error {}
export class ApiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export function store(k, v) {
  try {
    if (v === undefined) return localStorage.getItem(k);
    if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v);
  } catch { return null; }
  return v;
}

export function getToken() { return store(TOKEN_KEY) || ""; }
export function setToken(t) { store(TOKEN_KEY, t ? t.trim() : null); }

// The page's log watches every call: `fn({method, path, status, ms, error?, rid?})` once it has
// answered or failed (`rid` is the Worker's X-Request-Id, the same id as its own log line's).
let observer = null;
export function observe(fn) { observer = fn; }

async function call(path, { method = "GET", body, headers = {}, raw = false, signal } = {}) {
  const h = { Accept: "application/json", ...headers };
  const token = getToken();
  if (token && path !== "/api/catalog") h.Authorization = `Bearer ${token}`;
  if (body !== undefined && !raw) { h["Content-Type"] = "application/json"; body = JSON.stringify(body); }
  const t0 = Date.now();
  const tell = (status, error, rid) => { try { observer?.({ method, path, status, ms: Date.now() - t0, error, rid: rid || undefined }); } catch { /* the log never fails a call */ } };
  let r;
  try { r = await fetch(path, { method, headers: h, body, cache: "no-store", signal }); }
  catch (e) { const m = `The studio is unreachable (${e?.message || e}).`; tell(0, m); throw new ApiError(0, m); }
  const rid = r.headers.get("X-Request-Id");
  let data = null;
  try { data = await r.json(); } catch { data = null; }
  if (r.status === 401) { const m = data?.error || "unlock the studio with its token"; tell(401, m, rid); throw new AuthError(m); }
  if (!r.ok) { const m = data?.error || `The studio answered ${r.status}.`; tell(r.status, m, rid); throw new ApiError(r.status, m); }
  tell(r.status, undefined, rid);
  return data;
}

export const getCatalog = () => call("/api/catalog");
export const getHealth = () => call("/api/health");
export const submitJob = (input) => call("/api/jobs", { method: "POST", body: input });
export const getJob = (id) => call(`/api/jobs/${encodeURIComponent(id)}`);
// The queue: every job the studio started; clearing it cancels the queued ones (running: the running too).
export const listJobs = () => call("/api/jobs", { signal: AbortSignal.timeout(40_000) });
export const clearQueue = ({ running = false, backend = "all" } = {}) => call(`/api/jobs?backend=${encodeURIComponent(backend)}${running ? "&running=1" : ""}`, { method: "DELETE", signal: AbortSignal.timeout(90_000) });
export const cancelJob = (id) => call(`/api/jobs/${encodeURIComponent(id)}/cancel`, { method: "POST" });
export const getInfo = () => call("/api/info", { method: "POST", signal: AbortSignal.timeout(70_000) });
export const getPod = () => call("/api/pod", { signal: AbortSignal.timeout(30_000) });
export const getPodOptions = () => call("/api/pod/options", { signal: AbortSignal.timeout(30_000) });
export const getOffers = (provider) => call(`/api/offers?provider=${encodeURIComponent(provider)}`, { signal: AbortSignal.timeout(45_000) });
// `body`: { provider, gpu | offer_id, volume, hours, label, … } as /api/pod takes it; {} starts the Worker's default pod.
export const startPod = (body = {}) => call("/api/pod", { method: "POST", body, signal: AbortSignal.timeout(100_000) });
export const stopPod = () => call("/api/pod", { method: "DELETE", signal: AbortSignal.timeout(70_000) });
// A model's warm-up on the pod: fetch + stage (+ fv-serve for a fastvideo-rs model) on the pod's
// thread; the page polls it and shows "downloading weights" until it is ready (web/js/warm.js).
export const warmModel = (model) => call("/api/pod/warm", { method: "POST", body: { model }, signal: AbortSignal.timeout(40_000) });
export const getWarm = (model) => call(`/api/pod/warm/${encodeURIComponent(model)}`, { signal: AbortSignal.timeout(40_000) });
export const openStream = (body) => call("/api/streams", { method: "POST", body, signal: AbortSignal.timeout(620_000) });
export const getStream = (id) => call(`/api/streams/${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(40_000) });
export const streamCommand = (id, cmd) => call(`/api/streams/${encodeURIComponent(id)}/commands`, { method: "POST", body: cmd, signal: AbortSignal.timeout(70_000) });
export const stopStream = (id) => call(`/api/streams/${encodeURIComponent(id)}`, { method: "DELETE", signal: AbortSignal.timeout(70_000) });
// What is open on the pod: a live stream, a segment stream or a story, one at a time (web/js/sessions.js).
export const getSessions = () => call("/api/sessions", { signal: AbortSignal.timeout(40_000) });
export const stopSession = (id) => call(`/api/sessions/${encodeURIComponent(id)}`, { method: "DELETE", signal: AbortSignal.timeout(70_000) });
export const nextSegment = (body) => call("/api/segments", { method: "POST", body, signal: AbortSignal.timeout(620_000) });
export const getSegment = (id) => call(`/api/segments/${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(130_000) });
export const closeSegmentStream = (id) => call(`/api/segments/streams/${encodeURIComponent(id)}`, { method: "DELETE", signal: AbortSignal.timeout(70_000) });

export const openStory = (body) => call("/api/story", { method: "POST", body, signal: AbortSignal.timeout(70_000) });
export const getStorySnapshots = () => call("/api/story/snapshots", { signal: AbortSignal.timeout(70_000) });
export const getStory = (id) => call(`/api/story/${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(40_000) });
export const getStoryEvents = (id, since) => call(`/api/story/${encodeURIComponent(id)}/events?since=${since | 0}`, { signal: AbortSignal.timeout(40_000) });
export const steerStory = (id, text) => call(`/api/story/${encodeURIComponent(id)}/directions`, { method: "POST", body: { text, channel: "api" }, signal: AbortSignal.timeout(40_000) });
export const ackStory = (id, watched) => call(`/api/story/${encodeURIComponent(id)}/ack`, { method: "POST", body: { watched }, signal: AbortSignal.timeout(40_000) });
// The writers' room on the Worker: who writes, and a bible from a premise (no pod needed).
export const getStoryWriters = () => call("/api/story/writers", { signal: AbortSignal.timeout(20_000) });
export const developBible = (body) => call("/api/story/bible", { method: "POST", body, signal: AbortSignal.timeout(200_000) });
export const stopStory = (id) => call(`/api/story/${encodeURIComponent(id)}`, { method: "DELETE", signal: AbortSignal.timeout(70_000) });

// A file into the R2 bucket: raw body with its name and type.
export function uploadFile(file) {
  return call("/api/uploads", {
    method: "POST", raw: true, body: file,
    headers: { "Content-Type": file.type || "application/octet-stream", "X-File-Name": encodeURIComponent(file.name || "upload.bin") },
  });
}

// Turns a picked File into a jobs.md <media>: images under the inline limit go
// as {b64, mime}, everything else through the bucket as {r2}.
export async function mediaFor(file, inlineLimit) {
  if (file.type.startsWith("image/") && file.size <= inlineLimit) return { b64: await toBase64(file), mime: file.type };
  const up = await uploadFile(file);
  return { r2: up.r2 };
}

export function toBase64(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ""));
    r.onerror = () => reject(r.error);
    r.readAsDataURL(file);
  });
}
