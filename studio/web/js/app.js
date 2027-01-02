// FastVideo Studio: wiring. State at the top, small named functions, fetch
// polling; the form is generated from the catalog (form.js), the clip panel
// is player.js, the history is session.js, the Worker's API is api.js. The
// shell (sidebar, tabs, dock) is layout.js; what happens is recorded by
// log.js and phases.js; values edited where they stand are inplace.js.
import * as api from "./api.js";
import { families, familyById, modelById, defaultModel, modelsForFamily, taskLabel, taskSpec, knobDef, inlineLimit, liveOk, segmentsOk, storyOk, unfitReason } from "./catalog.js";
import { knobDefaults, buildRequest, CARD_LIMIT, cliLine, hintFor, missingInputs, readKnob, renderFamilies, renderModels, renderTasks, renderSizes, renderLengths, renderKnobs, updateKnobVisibility, renderInputs, isUpscaleKnob } from "./form.js";
import { renderStages, summaryText, showClip, aspectOf, apiRatio, isTerminal, noteStage, fmt } from "./player.js";
import { loadSession, saveSession, addHistory, updateHistory, findItem, isExpired, playableClips, renderHistory } from "./session.js";
import { playWhep, watchWhep, stopPlayer, liveText, isLiveTerminal, liveDead, clipFailure, commandFor, worldOf, beats } from "./live.js";
import { createClipPlayer } from "./clipplayer.js";
import { createLiveRecorder, supported as recSupported } from "./liverec.js";
import { buildTimeline, fmtTime } from "./timeline.js";
import { storyBody, playable as storyPlayable, storyText, eventLine, castFromCards, cardsOf, idFor, parseCast } from "./story.js";
import { kindLabel, sessionLine, sessionTitle, inTheWay, stopFirst, segFromSession } from "./sessions.js";
import { warmText, warmLabel, podDownloadText } from "./warm.js";
import { prewarmBlock, prewarmKey, isBusyRefusal, bootPrewarm } from "./prewarm.js";
import { renderQueue, queueSummary, clearSummary, clearedIds, isActive as jobActive } from "./queue.js";
import { createLog, renderLog, filterEntries, toJsonl, SOURCES } from "./log.js";
import { clipPhase, warmPhase, podPhase, streamPhase, segmentPhase, storyPhase, createTracker, stepsFor, stepsHtml, phaseLine, transitionText, skippedStages, POD_STEPS, WARM_STEPS, STREAM_STEPS } from "./phases.js";
import { mount as mountLayout } from "./layout.js";
import { inplaceText, inplaceRecord } from "./inplace.js";

const $ = (id) => document.getElementById(id);
const FORM_KEY = "studio.form";
const INFO_KEY = "studio.info";
const BACKEND_KEY = "studio.backend";
const MODE_KEY = "studio.mode";
const STORY_KEY = "studio.story";
const BIBLE_KEY = "studio.story.bible";
const LIVE_MS = 2000;
const SESSIONS_MS = 8000;
const POD_MS = 10000;
const POLL_MS = 2000;
const HEALTH_MS = 15000;
const QUEUE_MS = 4000;     // while a job is queued or running
const QUEUE_ALL_KEY = "studio.queue.all";
const PREWARM_KEY = "studio.prewarm";
const LOG_LEVEL_KEY = "studio.log.level";
const LOG_VERBOSE_KEY = "studio.log.verbose";
const EXAMPLES = [
  ["Fox at dawn", "A red fox trots through fresh snow in a birch forest at dawn, its breath steaming, low golden sunlight, shallow depth of field; snow crunches softly under its paws and a distant woodpecker taps.", "nature"],
  ["Rain street", "Cinematic tracking shot along a rain-soaked Tokyo side street at night, neon signs doubled in the puddles, a woman in a yellow raincoat walking away from camera, anamorphic flares, 35 mm film grain.", "cinematic"],
  ["Watch macro", "Product shot: a matte-black mechanical watch rotating slowly on a dark slate surface, a single soft key light sweeping across the dial, dust motes in the beam, extreme macro detail.", "product"],
  ["Paper boat", "Hand-drawn 2D animation of a paper boat drifting down a rain gutter river, bold ink outlines, flat pastel colours, a cat watching from the kerb, gentle camera pan.", "animation"],
  ["Two at the bar", "A dimly lit jazz bar; a bartender slides a glass across the counter and says \"Last one, then I close\". The man in the grey coat answers \"One is all I need\" and smiles; brushed snare and a double bass in the background.", "dialogue"],
  ["Cliff waves", "Aerial drone shot sweeping along green sea cliffs as waves crash into white foam, overcast sky, cinematic, gulls circling.", "nature"],
];

const S = {
  cat: null, family: null, model: null, task: null,
  size: null, frames: null, values: {},
  inputs: {},            // name → [{file?, url?, name, mime, kind, thumb?}]
  items: loadSession(),  // "This session"
  queue: { jobs: [], timer: 0, busy: false, all: api.store(QUEUE_ALL_KEY) === "1" }, // the Queue panel
  current: null,         // the item shown in the Clip panel
  polling: null,         // the job id being polled
  pollTimer: 0, healthTimer: 0,
  locked: !api.getToken(),
  busy: false,
  backend: api.store(BACKEND_KEY) === "pod" ? "pod" : "serverless",
  pod: null,             // the last /api/pod summary
  warm: null,            // the model warm-up a start is waiting on (web/js/warm.js)
  prewarm: { on: api.store(PREWARM_KEY) !== "0", model: null, state: null, done: null, timer: 0 }, // warming the picked model ahead (web/js/prewarm.js)
  podTimer: 0, podBusy: false,
  podOptions: null,      // /api/pod/options: providers with a key, the RunPod GPU list, volume, defaults
  provider: "runpod",    // the provider tab for a new pod
  offers: [], picked: null, offersBusy: false,
  mode: ["live", "segments", "story"].includes(api.store(MODE_KEY)) ? api.store(MODE_KEY) : "clip",
  story: null,           // the story stream followed: {id, view, since, log: [], current, played}
  storyTimer: 0, storyBusy: false,
  bible: loadBible(),     // the story form's world: {title, premise, genre, tone, style, logline, synopsis, cards: [{id, kind, name, descriptor, notes}]}
  bibleUndo: null,        // the form before the last development, for Undo
  writers: null,          // GET /api/story/writers: {available, provider, model, why}
  developBusy: false,
  seg: null,             // the segment stream: {streamId, index, model, items: [...], current}
  segTimer: 0, segBusy: false,
  stream: null,          // the live stream object being followed
  streamTimer: 0, streamBusy: false, whepPlaying: false,
  recClips: [], recOf: null, // the live stream recorded in this tab, and its clips
  sessions: [], sessionsTimer: 0, sessionBusy: "", sessionsSeen: false, sessionsOld: false, // what is open on the pod (web/js/sessions.js)
  cardLimit: CARD_LIMIT, // 0 = every model of the family
};

// ---- the log and the phases (log.js, phases.js) --------------------------------------
// Everything that happens is one structured record: a request that changed or failed something, a
// job submitted, every phase an activity moves through (with how long the last one took), a pod or
// stream changing state. The Log view lists them; the header's chip and the status bar show the
// phase that is running now.
const log = createLog({ store: { get: (k) => api.store(k), set: (k, v) => api.store(k, v), defer: true } });
const T = createTracker();
const logUi = { level: ["debug", "info", "warn", "error"].includes(api.store(LOG_LEVEL_KEY)) ? api.store(LOG_LEVEL_KEY) : "info", source: "", text: "", open: new Set(), unseen: { warn: 0, error: 0 }, verbose: api.store(LOG_VERBOSE_KEY) === "1" };
let lastApiError = { text: "", at: 0 };
api.observe(({ method, path, status, ms, error, rid }) => {
  const route = path.split("?")[0];
  if (error) {
    lastApiError = { text: error, at: Date.now() };
    log.add(status >= 400 && status < 500 ? "warn" : "error", "api", "request.failed", `${method} ${route} → ${status || "unreachable"}: ${error}`, { method, path: route, status, ms, rid });
  } else if (method !== "GET" && !route.endsWith("/ack")) log.info("api", "request.ok", `${method} ${route} → ${status}`, { method, path: route, status, ms, rid });
  else if (logUi.verbose) log.debug("api", "request.ok", `${method} ${route} → ${status}`, { method, path: route, status, ms, rid });
});
const ID_FIELD = { clip: "job", warm: "model", pod: "pod", stream: "stream", segment: "segment", story: "story" };
// A phase (phases.js) is tracked; a change of phase is logged with the time the last one took.
function trackPhase(phase, extra) {
  const tr = T.update(phase);
  if (tr) {
    const level = tr.state === "failed" ? (tr.to === "cancelled" ? "warn" : "error") : "info";
    // The page sees a job through its polls: stages that came and went between two of them are named, not timed.
    const skipped = tr.activity === "clip" ? skippedStages(tr.from, tr.to) : [];
    log.add(level, tr.source, "phase.changed", transitionText(tr), { activity: tr.activity, [ID_FIELD[tr.activity] || "id"]: tr.id || undefined, from: tr.from, to: tr.to, ms: tr.ms, elapsed_ms: tr.elapsed_ms, detail: tr.detail || undefined, skipped: skipped.length ? skipped : undefined, ...(extra || {}) });
  }
  renderActivity();
}
// What a finished job's record carries beyond its phase.
function jobExtra(it) {
  const o = it?.output;
  if (!it || it.status !== "COMPLETED" || !o) return { model: it?.model, backend: it?.backend };
  return { model: it.model, backend: it.backend, timings: o.timings, width: o.width, height: o.height, frames: o.frames, seed: o.seed, gpu: o.worker?.gpu, image: o.worker?.image };
}
// A session item changes through here, so its phase is tracked with it.
function setItem(id, patch) {
  S.items = updateHistory(S.items, id, patch);
  const it = findItem(S.items, id);
  if (it) trackPhase(clipPhase(it), jobExtra(it));
}
// An error the page shows is logged once, unless it is the request failure the log already has.
const said = {};
function logShown(source, m) {
  if (m && said[source] !== m && !(lastApiError.text && m.includes(lastApiError.text) && Date.now() - lastApiError.at < 3000)) log.warn(source, "error.shown", m);
  said[source] = m || "";
}
function renderActivity() {
  const p = T.current(), line = phaseLine(p);
  $("activity-text").textContent = line; $("activity").classList.toggle("on", !!p);
  $("sb-phase").textContent = line; $("sb-phase").classList.toggle("on", !!p);
  renderPhasebar();
}
// Above the output: the pod coming up and a model warming, step by step, while either is under way.
function renderPhasebar() {
  const groups = [];
  if (S.backend === "pod") { const p = podPhase(S.pod); if (p.state === "active") groups.push(stepsHtml(stepsFor(POD_STEPS, p.key, { detail: p.detail }), "Pod")); }
  if (!S.warm && S.prewarm.state?.state === "loading" && S.prewarm.model) { const w = warmPhase(S.prewarm.model, S.prewarm.state); groups.push(stepsHtml(stepsFor(WARM_STEPS, w.key, { detail: w.detail }), `Warming ahead · ${S.prewarm.model}`)); }
  if (S.warm?.state === "loading" && S.warmModel) { const w = warmPhase(S.warmModel, S.warm); groups.push(stepsHtml(stepsFor(WARM_STEPS, w.key, { detail: w.detail }), `Warm-up · ${S.warmModel}`)); }
  $("phasebar").hidden = !groups.length;
  $("phasebar").innerHTML = groups.map((g) => `<div class="phases">${g}</div>`).join("");
}
// The steps of a list of segments: one chip a segment.
function segmentSteps(items, label) {
  return stepsHtml(items.slice(-14).map((it) => ({ key: String(it.id ?? it.index), label: `#${it.index}`, state: it.status === "succeeded" ? "done" : it.status === "failed" ? "failed" : "active", detail: it.status === "failed" ? String(it.error?.message || it.error || "failed") : String(it.status || "") })), label);
}
function renderLogNow() {
  const all = log.entries();
  const n = renderLog($("log"), all, { filter: logUi, open: logUi.open });
  const c = log.counts();
  $("log-sub").textContent = `${n === all.length ? `${all.length} event${all.length === 1 ? "" : "s"}` : `${n} of ${all.length} events`}${c.warn ? ` · ${c.warn} warning${c.warn === 1 ? "" : "s"}` : ""}${c.error ? ` · ${c.error} error${c.error === 1 ? "" : "s"}` : ""}`;
}
function renderLogChrome() {
  const u = logUi.unseen;
  layout?.badge("log", u.error + u.warn || "", u.error ? "bad" : "wait");
  const last = filterEntries(log.entries(), { level: "info" }).at(-1);
  $("sb-log").textContent = last ? last.msg : "";
  $("sb-log").className = last && (last.level === "warn" || last.level === "error") ? last.level : "";
}
let logTimer = 0;
function scheduleLog() { clearTimeout(logTimer); logTimer = setTimeout(() => { if (layout?.isVisible("log")) renderLogNow(); renderLogChrome(); }, 100); }
log.subscribe((e) => { if (e && (e.level === "warn" || e.level === "error") && !layout?.isVisible("log")) logUi.unseen[e.level] += 1; scheduleLog(); });

// ---- the shell (layout.js): sidebar, tabs, dock ---------------------------------------
let layout = null;
function onLayout() { if (!layout) return; if (layout.isVisible("log")) { logUi.unseen = { warn: 0, error: 0 }; renderLogNow(); } renderLogChrome(); }
layout = mountLayout({ store: api.store, onChange: onLayout });
onLayout();

// ---- values edited in place (inplace.js): Edit, then Save or Cancel ---------------------
const ipTitle = inplaceText($("clip-title"), {
  get: () => findItem(S.items, S.current)?.title || "", label: "clip's name", maxLength: 80, empty: "Untitled clip", placeholder: "Name this clip",
  set: (v) => { if (!S.current) return ""; S.items = updateHistory(S.items, S.current, { title: v }); saveSession(S.items); renderHistory($("history"), S.items, S.current); return ""; },
});
const ipLogline = inplaceText($("story-logline"), { get: () => S.bible.logline, set: (v) => { S.bible.logline = v; saveBible(); renderBibleOut(); return ""; }, label: "logline", maxLength: 300, empty: "No logline" });
const ipSynopsis = inplaceText($("story-synopsis"), { get: () => S.bible.synopsis, set: (v) => { S.bible.synopsis = v; saveBible(); renderBibleOut(); return ""; }, label: "synopsis", multiline: true, rows: 5, maxLength: 4000, empty: "No synopsis" });

// ---- status line --------------------------------------------------------------------
function setEngine(kind, text) { $("eng-dot").className = "dot " + kind; $("eng-text").textContent = text; }

function scheduleHealth(ms) { clearTimeout(S.healthTimer); S.healthTimer = setTimeout(refreshHealth, ms); }
async function refreshHealth() {
  clearTimeout(S.healthTimer);
  if (S.locked) { setEngine("", "Locked: enter the studio token"); return; }
  let h;
  try { h = await api.getHealth(); }
  catch (e) {
    if (e instanceof api.AuthError) { lock("That token was refused."); return; }
    setEngine("bad", `Endpoint unreachable: ${e.message}`); scheduleHealth(HEALTH_MS); return;
  }
  const w = h.workers || {}, j = h.jobs || {};
  const up = ["idle", "ready", "running", "initializing"].reduce((a, k) => a + (w[k] || 0), 0);
  const queue = j.inQueue || 0;
  const label = h.label ? `${h.label} · ` : "";
  if (h.pod) renderPod(h.pod);
  if (S.backend === "pod") {
    const p = S.pod || {};
    if (p.state === "running" && p.ready) setEngine("ok", `${label}pod ${p.id} ready: ${p.health?.busy ? "busy" : "idle"}, ${p.health?.queued || 0} queued, ${p.health?.jobs_done || 0} done`);
    else if (!p.state || ["none", "gone", "terminated"].includes(p.state)) setEngine("", `${label}no pod: start one below (the queue endpoint still answers)`);
    else setEngine("wait", `${label}pod ${p.id || ""} ${p.state}${p.state === "running" ? ", serve not ready yet" : ""}`);
  } else {
    setEngine("ok", `${label}ready: ${up} worker${up === 1 ? "" : "s"}${up ? "" : " (the first job starts one)"}, ${queue} in queue${w.throttled ? `, ${w.throttled} throttled` : ""}`);
  }
  updateGo();
  scheduleHealth(HEALTH_MS);
}

// ---- the queue (GET / DELETE /api/jobs) ------------------------------------------------
function scheduleQueue(ms) { clearTimeout(S.queue.timer); S.queue.timer = setTimeout(refreshQueue, ms); }
async function refreshQueue() {
  clearTimeout(S.queue.timer);
  if (S.locked) return;
  if (document.hidden) { scheduleQueue(HEALTH_MS); return; }
  let r;
  try { r = await api.listJobs(); }
  catch (e) {
    if (e instanceof api.AuthError) { lock("That token was refused."); return; }
    queueMsg(`The queue could not be read: ${e.message}`); scheduleQueue(HEALTH_MS); return;
  }
  S.queue.jobs = r.jobs || [];
  const errs = Object.entries(r.errors || {}).map(([k, v]) => `${k}: ${v}`);
  $("queue-sub").textContent = queueSummary(r) + (errs.length ? ` · ${errs.join(" · ")}` : "");
  const active = S.queue.jobs.filter(jobActive).length;
  $("sb-queue").textContent = queueSummary({ jobs: S.queue.jobs });
  layout.badge("queue", active || "", "wait");
  renderQueueNow();
  // Jobs this browser follows: a job that ended here is ended in the session too.
  let changed = false;
  for (const j of S.queue.jobs) {
    const it = findItem(S.items, j.id);
    if (it && !isTerminal(it.status) && ["CANCELLED", "EXPIRED"].includes(j.status)) { setItem(j.id, { status: j.status === "EXPIRED" ? "FAILED" : j.status, ...(j.status === "EXPIRED" ? { error: "RunPod no longer knows this job" } : {}) }); changed = true; if (S.polling === j.id) stopPolling(); }
  }
  if (changed) { saveSession(S.items); renderAll(); }
  scheduleQueue(S.queue.jobs.some(jobActive) ? QUEUE_MS : HEALTH_MS);
}
function renderQueueNow() {
  renderQueue($("queue"), S.queue.jobs, { showAll: S.queue.all, labelOf: (j) => modelById(S.cat, j.model, j.engine)?.label || j.model || j.op || "job" });
  const active = S.queue.jobs.filter(jobActive);
  $("queue-clear").disabled = S.queue.busy || !active.some((j) => j.status === "IN_QUEUE");
  $("queue-stop").disabled = S.queue.busy || !active.length;
}
function queueMsg(t) { $("queue-msg").textContent = t || ""; $("queue-msg").hidden = !t; }
function endInSession(ids) {
  let changed = false;
  for (const id of ids) {
    const it = findItem(S.items, id);
    if (it && !isTerminal(it.status)) { setItem(id, { status: "CANCELLED" }); changed = true; if (S.polling === id) stopPolling(); }
  }
  if (changed) { saveSession(S.items); renderAll(); }
}
async function cancelQueued(id, btn) {
  if (btn) btn.disabled = true;
  try { await api.cancelJob(id); log.info("queue", "job.cancel", `Cancelled ${id} from the queue`, { job: id }); endInSession([id]); queueMsg(""); }
  catch (e) { if (e instanceof api.AuthError) { lock("The studio token was refused."); return; } queueMsg(`Cancel failed: ${e.message}`); }
  refreshQueue();
}
async function clearQueue(running) {
  const q = S.queue.jobs.filter((j) => j.status === "IN_QUEUE").length, r = S.queue.jobs.filter((j) => j.status === "IN_PROGRESS").length;
  const what = running ? `Cancel every job: ${q} queued and ${r} running?` : `Clear the queue: cancel ${q} queued job${q === 1 ? "" : "s"}? Running jobs go on.`;
  if (!confirm(`${what}\n\nOn the serverless endpoint this also removes queued jobs that were not started from this studio.`)) return;
  S.queue.busy = true; renderQueueNow();
  try {
    const out = await api.clearQueue({ running });
    queueMsg(clearSummary(out));
    log.info("queue", "queue.cleared", `${running ? "Cancelled every job" : "Cleared the queue"}: ${clearSummary(out)}`, { running, serverless: out.serverless, pod: out.pod });
    endInSession(clearedIds(out));
    // Purged serverless jobs are gone from RunPod: every queued one this browser follows is ended.
    if (out.serverless && !out.serverless.error) endInSession(S.queue.jobs.filter((j) => j.backend === "serverless" && j.status === "IN_QUEUE").map((j) => j.id));
  } catch (e) { if (e instanceof api.AuthError) { lock("The studio token was refused."); return; } queueMsg(`Clearing failed: ${e.message}`); }
  finally { S.queue.busy = false; }
  refreshQueue();
}

// ---- the pod backend (docs/pod-mode.md) --------------------------------------------
function pickBackend(b) {
  S.backend = b === "pod" ? "pod" : "serverless";
  api.store(BACKEND_KEY, S.backend);
  for (const el of $("backends").querySelectorAll("[data-backend]")) el.setAttribute("aria-pressed", String(el.dataset.backend === S.backend));
  $("podbox").hidden = S.backend !== "pod";
  if (S.backend === "pod") refreshPod(); else clearTimeout(S.podTimer);
  renderMode();
  updateGo(); if (!S.locked) refreshHealth();
  foldSummaries(); renderPhasebar();
}
function podReady() { return S.backend !== "pod" || (S.pod?.state === "running" && !!S.pod?.ready); }

// Before a story, stream or segment session starts on a cold model, its weights are fetched onto the
// pod (and a fastvideo-rs model's fv-serve started) on the pod's warm thread, and the page shows
// each phase, downloading first, until the warm-up is ready: nothing says "starting" before that.
// Throws on a failed warm-up (its cause) or when the pod goes away.
const WARM_POLL_MS = 2000;

// Warming the picked model ahead of the first job (web/js/prewarm.js): asked when the pod turns
// ready and a moment after a model is picked, only while nothing is running or queued. The pod
// has the last word: it refuses (409) while it works on another model, which is taken quietly.
const PREWARM_DELAY_MS = 1500;
function prewarmState() {
  return {
    enabled: S.prewarm.on, locked: S.locked, backend: S.backend, podReady: podReady() && S.pod?.state === "running", podId: S.pod?.id,
    model: S.model, unfit: S.model ? !!modelUnfit(S.model) : false, busy: S.busy || S.segBusy || S.storyBusy || S.streamBusy, warming: !!S.warm,
    prewarming: S.prewarm.model, activeJobs: S.queue.jobs.filter(jobActive).length, done: S.prewarm.done,
    stream: (!!S.stream && !isLiveTerminal(S.stream)) || S.sessions.length > 0,
    segment: !!S.seg?.items.some((it) => !["succeeded", "failed"].includes(it.status)),
    story: !!S.story?.view && !["stopped", "ended"].includes(S.story.view.state),
  };
}
function schedulePrewarm(ms = PREWARM_DELAY_MS) {
  clearTimeout(S.prewarm.timer);
  if (prewarmBlock(prewarmState())) return;
  S.prewarm.timer = setTimeout(runPrewarm, ms);
}
async function runPrewarm() {
  if (prewarmBlock(prewarmState())) return;
  const modelId = S.model.id, podId = S.pod?.id;
  S.prewarm.model = modelId;
  try {
    let s = await api.warmModel(modelId);
    if (s.state === "loading") log.info("warm", "warm.ahead", `Warming ${modelId} ahead of the first job`, { model: modelId });
    while (s.state === "loading") {
      S.prewarm.state = s; renderPhasebar();
      await new Promise((r) => setTimeout(r, WARM_POLL_MS));
      if (S.locked || S.pod?.id !== podId) return;
      s = await api.getWarm(modelId);
    }
    if (s.state === "ready") {
      S.prewarm.done = prewarmKey(podId, modelId);
      if (s.load_s != null || s.stage_s != null) log.info("warm", "warm.ahead.ready", `${modelId} is warm${s.stage_s != null ? `: staged in ${s.stage_s} s` : ""}${s.load_s != null ? `, loaded in ${s.load_s} s` : ""}${s.warm_clip_s != null ? `, first clip ${s.warm_clip_s} s` : ""}`, { model: modelId, stage_s: s.stage_s, load_s: s.load_s, warm_clip_s: s.warm_clip_s, weights_only: s.weights_only });
    } else if (s.state === "failed") {
      // Not retried on its own: the start that needs the model reports the cause.
      S.prewarm.done = prewarmKey(podId, modelId);
      log.warn("warm", "warm.ahead.failed", `Warming ${modelId} ahead failed`, { model: modelId, error: typeof s.error === "string" ? s.error : undefined });
    }
  } catch (e) {
    if (e instanceof api.AuthError) return;
    if (isBusyRefusal(e)) log.debug("warm", "warm.ahead.busy", `The pod is busy: ${modelId} is not warmed ahead yet`, { model: modelId });
    else log.debug("warm", "warm.ahead.error", `Warming ${modelId} ahead: ${e.message}`, { model: modelId });
  } finally {
    S.prewarm.model = null; S.prewarm.state = null; renderPhasebar();
    // Another model was picked meanwhile.
    if (S.model?.id !== modelId) schedulePrewarm();
  }
}

async function warmModel(modelId, onState) {
  let s = await api.warmModel(modelId);
  S.warmModel = modelId;
  for (;;) {
    S.warm = s; trackPhase(warmPhase(modelId, s)); onState?.(s);
    if (s.state !== "loading") break;
    await new Promise((r) => setTimeout(r, WARM_POLL_MS));
    if (S.locked) break;
    s = await api.getWarm(modelId);
    if (s.state === "none") s = await api.warmModel(modelId); // the pod restarted: start it again
  }
  S.warm = null; renderPhasebar();
  if (s.state === "failed") throw new Error(s.error ? `${modelId} failed to load: ${typeof s.error === "string" ? s.error : JSON.stringify(s.error)}` : `${modelId} failed to load`);
  return s;
}

// ---- modes in the pod backend: clip jobs or a live stream --------------------------
function pickMode(m) {
  S.mode = ["live", "segments", "story"].includes(m) ? m : "clip";
  api.store(MODE_KEY, S.mode);
  // A model the mode cannot run gives way to the family's first that can (the H3 family opens on
  // FastH3 V2, text to video only: a story there picks h3-plug4); the cards say why the others cannot.
  const fits = S.model && modelUnfit(S.model) ? modelsForFamily(S.cat, S.family).find((x) => !modelUnfit(x)) : null;
  if (fits) pickModel(fits.id); else if (S.model) renderModels($("models"), S.cat, S.family, S.model.id, S.cardLimit, modelUnfit);
  renderMode();
  updateGo();
  foldSummaries();
}

// Why `m` cannot run in the current mode, or null (the rules: catalog.js `liveOk` / `segmentsOk`).
function modelUnfit(m) {
  if (!m || !(liveMode() || segMode() || storyMode())) return null;
  return unfitReason(m, liveMode() ? "live" : storyMode() ? "story" : "segments");
}
// The Start button when the picked model cannot run in this mode.
function unfitLabel() { return `Pick another model (${S.model.label}: ${modelUnfit(S.model)})`; }
function liveMode() { return S.backend === "pod" && S.mode === "live"; }
function segMode() { return S.backend === "pod" && S.mode === "segments"; }
function storyMode() { return S.backend === "pod" && S.mode === "story"; }
function renderMode() {
  const pod = S.backend === "pod";
  const special = liveMode() || segMode() || storyMode();
  $("modes").hidden = !pod;
  $("mode-hint").hidden = !liveMode();
  for (const el of $("modes").querySelectorAll("[data-mode]")) el.setAttribute("aria-pressed", String(el.dataset.mode === S.mode));
  $("live").hidden = !liveMode();
  $("segments").hidden = !segMode();
  $("story").hidden = !storyMode();
  $("out-h").closest("section").hidden = special;
  $("length").closest(".field").hidden = special;
  $("adv").hidden = special;
  $("steps-hint").hidden = special;
  if (liveMode()) renderLive();
  if (segMode()) renderSegments();
  if (storyMode()) { renderStory(); loadWriters(); if (!S.story) resumeStory(); }
}

// ---- segments: one stream, a prompt per segment, played back to back -----------
function segText() {
  const g = S.seg;
  if (!g) return "No stream yet. Pick a fastvideo-rs model, write the first segment's prompt and press Next segment: each one continues the last (a causal model as one rollout, a clip model chained on its last frame) and they play back to back.";
  const done = g.items.filter((i) => i.status === "succeeded").length, pending = g.items.filter((i) => !["succeeded", "failed"].includes(i.status)).length;
  return `Stream ${g.streamId} on ${g.model}: ${g.items.length} segment${g.items.length === 1 ? "" : "s"}, ${done} ready${pending ? `, ${pending} rendering` : ""}${g.restarted ? " · the session restarted (a cut)" : ""}.`;
}
function renderSegments() {
  const g = S.seg;
  $("seg-text").textContent = segText();
  $("seg-summary").textContent = g?.items.at(-1)?.load_s ? `fv-serve up in ${fmt(g.items.at(-1).load_s)}` : "";
  const other = g ? null : blocker();
  $("seg-next").disabled = S.segBusy || !podReady() || !!other || !(g ? true : segModelOk());
  $("seg-next").textContent = S.segBusy ? "Asking…" : other ? stopFirst(other) : g ? `Next segment (#${g.index})` : "First segment";
  $("seg-close").disabled = !g || S.segBusy;
  $("seg-phases").hidden = !g?.items.length;
  $("seg-phases").innerHTML = g?.items.length ? segmentSteps(g.items, "Segments") : "";
  $("seg-list").innerHTML = (g?.items || []).map((it) => `<div class="item${it.id === g.current ? " current" : ""}" data-seg="${esc(it.id)}"><span class="st ${it.status === "succeeded" ? "ok" : it.status === "failed" ? "bad" : "wait"}"></span><span class="t">#${it.index} · ${esc(it.status)}${it.duration_sec ? ` · ${fmt(it.duration_sec)}` : ""}${it.reset ? " · cut" : ""}</span><span class="p">${esc(it.error ? `${it.prompt.slice(0, 40)} — ${it.error}` : it.prompt.slice(0, 80))}</span></div>`).join("");
}
function showSegError(m) { $("seg-err").textContent = m || ""; $("seg-err").hidden = !m; logShown("segments", m); }
// fv-serve's errors are objects ({message, type, param}), not strings.
function errText(e) {
  if (e == null) return "";
  if (typeof e === "string") return e;
  if (typeof e !== "object") return String(e);
  const m = e.message || e.error || e.detail;
  return m ? `${m}${e.param ? ` (${e.param})` : ""}` : JSON.stringify(e);
}
async function nextSegment() {
  if (S.segBusy || !podReady() || (!S.seg && blocker())) return;
  const prompt = $("prompt").value.trim();
  if (!prompt) { showSegError("Write the segment's prompt first."); showError("Write the segment's prompt first."); layout.reveal("compose"); layout.openFold("prompt"); $("prompt").focus(); return; }
  if (!S.seg && !segModelOk()) { showSegError(`${unfitLabel()}: segments chain on the last frame of the one before.`); return; }
  showSegError(""); showError("");
  layout.reveal("output");
  const first = !S.seg;
  if (!S.seg) S.seg = { streamId: `str_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`, index: 0, model: S.model.id, items: [], current: null, restarted: false };
  const g = S.seg;
  const body = { stream_id: g.streamId, segment_index: g.index, model: g.model, prompt, duration_sec: Number($("seg-seconds").value) || 6 };
  if ($("seg-reset").value === "1") { body.reset = true; $("seg-reset").value = ""; }
  const seed = Number($("seed").value); if (Number.isFinite(seed) && $("seed").value !== "") body.seed = seed;
  if (S.size && g.index === 0) { body.resolution = `${Math.min(S.size[0], S.size[1])}p`; body.aspect_ratio = apiRatio(S.size[0], S.size[1]); }
  S.segBusy = true; renderSegments(); updateGo();
  try {
    if (g.index === 0) await warmModel(g.model, () => { showSegError(""); $("seg-summary").textContent = warmText(S.warm); updateGo(); });
    const r = await api.nextSegment(body);
    g.index += 1;
    g.items.push({ id: r.id, index: body.segment_index, status: r.status || "queued", prompt, reset: !!body.reset, load_s: r.load_s, video_url: null, duration_sec: r.planned_duration_sec || null });
    log.info("segments", "segment.requested", `Segment #${body.segment_index} asked of ${g.model}${body.reset ? " (a cut)" : ""}`, { stream: g.streamId, segment: r.id, index: body.segment_index, model: g.model, seconds: body.duration_sec, reset: !!body.reset });
    trackPhase(segmentPhase(g.items.at(-1)), { stream: g.streamId });
    scheduleSegPoll(200);
  } catch (e) {
    if (e instanceof api.AuthError) lock("The studio token was refused."); else showSegError(e.message);
    if (first) S.seg = null; // the pod has no such stream: the next try starts one
  }
  S.segBusy = false; renderSegments(); updateGo(); if (first) refreshSessions();
}
function scheduleSegPoll(ms) { clearTimeout(S.segTimer); S.segTimer = setTimeout(pollSegments, ms); }
async function pollSegments() {
  const g = S.seg; if (!g) return;
  const pending = g.items.filter((i) => !["succeeded", "failed"].includes(i.status));
  for (const it of pending) {
    try {
      const r = await api.getSegment(it.id);
      it.status = r.status || it.status;
      if (r.video_url) it.video_url = r.video_url;
      if (r.duration_sec) it.duration_sec = r.duration_sec;
      if (r.session?.restarted) g.restarted = true;
      if (r.status === "failed") it.error = errText(r.error) || "failed";
      if (r.mirror_error) it.error = errText(r.mirror_error);
      trackPhase(segmentPhase(it), { stream: g.streamId, seconds: it.duration_sec || undefined });
    } catch (e) {
      if (e instanceof api.AuthError) { lock("The studio token was refused."); return; }
      showSegError(`Segment ${it.index}: ${e.message}`);
    }
  }
  renderSegments();
  playNextSegment();
  if (g.items.some((i) => !["succeeded", "failed"].includes(i.status))) scheduleSegPoll(POLL_MS);
}
// The segments play in one player: continuously as they are ready, a scrubber over every one made so far
// (rewind to any), and Live for the newest (clipplayer.js, timeline.js).
function segPlayer() {
  if (!S.segPlayerCp) S.segPlayerCp = createClipPlayer($("seg-player"), { onClip: (c) => { if (S.seg) { S.seg.current = c.id; renderSegments(); } } });
  return S.segPlayerCp;
}
function playNextSegment() {
  const g = S.seg; if (!g) return;
  const ready = g.items.filter((i) => i.status === "succeeded" && i.video_url);
  segPlayer().setClips(ready.map((i) => ({ id: i.id, url: i.video_url, duration: i.duration_sec, index: i.index })), { live: true });
}
async function closeSegments() {
  const g = S.seg; if (!g || S.segBusy) return;
  S.segBusy = true; renderSegments();
  try { await api.closeSegmentStream(g.streamId); } catch (e) { if (e instanceof api.AuthError) lock("The studio token was refused."); else showSegError(e.message); }
  clearTimeout(S.segTimer);
  segPlayer().reset();
  log.info("segments", "stream.closed", `Segment stream ${g.streamId} closed after ${g.items.length} segment${g.items.length === 1 ? "" : "s"}`, { stream: g.streamId, segments: g.items.length });
  for (const it of g.items) T.forget("segment", it.id);
  S.seg = null; S.segBusy = false; renderSegments(); updateGo(); renderActivity(); refreshSessions();
}
// ---- story: a world bible, directions, segments planned ahead and chained (docs/story-streams.md) ----
// A story takes the models segments take (catalog.js `storyOk`).
function storyModelOk() { return storyOk(S.model); }
function showStoryError(m) { $("story-err").textContent = m || ""; $("story-err").hidden = !m; logShown("story", m); }
function renderStory() {
  const g = S.story, v = g?.view;
  $("story-text").textContent = !g && S.storyBusy && S.warm ? warmText(S.warm) : storyText(v);
  $("story-summary").textContent = v ? `${v.model} · ${v.generation?.continuity}` : "";
  $("story-form").hidden = !!g;
  $("story-live").hidden = !g;
  if (!g && podReady() && !S.locked) loadSnapshots();
  const live = !!v && !["stopped", "ended"].includes(v.state);
  const other = g ? null : blocker();
  $("story-start").disabled = S.storyBusy || !podReady() || !storyModelOk() || !!other;
  renderWriters();
  $("story-start").textContent = S.storyBusy ? warmLabel(S.warm) : !podReady() ? "Start the pod first" : other ? stopFirst(other) : !storyModelOk() ? unfitLabel() : "Start story";
  $("story-steer").disabled = !live || S.storyBusy;
  $("story-stop").disabled = !g || S.storyBusy;
  $("story-phases").hidden = !v?.segments?.length;
  $("story-phases").innerHTML = v?.segments?.length ? segmentSteps(v.segments, ["stopped", "ended"].includes(v.state) ? `Story · ${v.state}` : "Story") : "";
  $("story-list").innerHTML = (v?.segments || []).map((it) => `<div class="item${it.index === g.current ? " current" : ""}"><span class="st ${it.status === "succeeded" ? "ok" : it.status === "failed" ? "bad" : "wait"}"></span><span class="t">#${it.index} · ${esc(it.status)}${it.cut ? " · cut" : ""}${it.duration_sec ? ` · ${fmt(it.duration_sec)}` : ""}${it.expanded_by === "fallback" ? " · as written" : ""}</span><span class="p">${esc(it.error ? `${it.error}` : (it.summary || it.prompt || "").slice(0, 90))}</span></div>`).join("");
  $("story-log").innerHTML = (g?.log || []).slice(-60).reverse().map((e) => `<div class="item">${esc(eventLine(e))}</div>`).join("");
}
function storyFormState() {
  return {
    title: $("story-title").value, premise: $("story-premise").value, style: $("story-style").value, cast: S.bible.cards,
    model: S.model?.id, engine: S.model?.engine, seconds: $("story-seconds").value, lookahead: $("story-lookahead").value, buffer: $("story-buffer").value,
    upsample: !!$("story-upsample").value, script: $("story-script").value, onEnd: $("story-onend").value,
    resolution: $("story-res").value, aspect: $("story-aspect").value, seed: $("seed").value,
  };
}
// ---- the bible: the writers' room and the cards (docs/story-streams.md "Developing the bible") ----
// The form is kept in localStorage so a reload, or the next story, starts from the last world.
function loadBible() {
  let b = null;
  try { b = JSON.parse(api.store(BIBLE_KEY) || "null"); } catch { b = null; }
  const cards = Array.isArray(b?.cards) ? b.cards.filter((c) => c && typeof c === "object").map((c) => ({ id: String(c.id || ""), kind: ["character", "location", "prop"].includes(c.kind) ? c.kind : "character", name: String(c.name || ""), descriptor: String(c.descriptor || ""), notes: String(c.notes || "") })) : [];
  return { title: String(b?.title || ""), premise: String(b?.premise || ""), genre: String(b?.genre || ""), tone: String(b?.tone || ""), style: String(b?.style || ""), logline: String(b?.logline || ""), synopsis: String(b?.synopsis || ""), cards };
}
function saveBible() {
  const b = S.bible;
  b.title = $("story-title").value; b.premise = $("story-premise").value; b.genre = $("story-genre").value; b.tone = $("story-tone").value; b.style = $("story-style").value;
  api.store(BIBLE_KEY, JSON.stringify(b));
}
function fillBibleForm() {
  const b = S.bible;
  $("story-title").value = b.title; $("story-premise").value = b.premise; $("story-genre").value = b.genre; $("story-tone").value = b.tone; $("story-style").value = b.style;
  renderBibleOut();
  renderCards();
}
function renderBibleOut() {
  const b = S.bible;
  $("story-bible-out").hidden = !b.logline && !b.synopsis;
  ipLogline.render(); ipSynopsis.render();
  $("story-synopsis-add").hidden = !b.synopsis;
  $("story-synopsis-add").disabled = !!b.synopsis && $("story-premise").value.includes(b.synopsis.trim());
  $("story-undo").hidden = !S.bibleUndo;
}
const CARD_FIELDS = {
  character: { descriptor: "Descriptor: what the video model sees, word for word (age, build, face, hair, wardrobe, signature features)", notes: "Notes: who they are to the story (never reaches the video model)" },
  location: { descriptor: "Descriptor: architecture, materials, time of day, light", notes: "Notes: what the place means to the story" },
  prop: { descriptor: "Descriptor: what it looks like and its state", notes: "Notes: what it is for in the story" },
};
// One card, edited in place (inplace.js): it reads as text until Edit opens its fields where it
// stands; the card changes on Save and never before, and Cancel puts back what it said. A new card
// opens for editing and joins the bible when it is first saved.
function cardFields(c) {
  const others = () => S.bible.cards.filter((x) => x !== c).map((x) => x.id);
  return [
    { name: "name", label: "Name (as written in prompts)", tag: "input", maxLength: 80, onBlur: (draft, inputs) => { if (!draft.id.trim() && draft.name.trim()) { draft.id = idFor(draft.name, others()); inputs.id.value = draft.id; } } },
    { name: "id", label: "Id (a-z 0-9 _ -; the prompt model refers to it)", tag: "input", maxLength: 40, spellcheck: false },
    { name: "descriptor", label: CARD_FIELDS[c.kind].descriptor, tag: "textarea", maxLength: 600, wide: true },
    { name: "notes", label: CARD_FIELDS[c.kind].notes, tag: "textarea", maxLength: 600, wide: true },
  ];
}
function cardView(c) {
  const v = document.createElement("div"); v.className = "cview";
  const title = document.createElement("div"); title.className = "title";
  const name = document.createElement("span"); name.textContent = c.name || "Unnamed";
  const id = document.createElement("span"); id.className = "pill muted"; id.textContent = c.id || "no id"; id.style.textTransform = "none";
  title.append(name, id);
  const desc = document.createElement("p"); desc.className = `desc${c.descriptor ? "" : " none"}`; desc.textContent = c.descriptor || "No descriptor: the video model sees nothing of this card.";
  v.append(title, desc);
  if (c.notes) { const notes = document.createElement("p"); notes.className = "notes"; notes.textContent = c.notes; v.append(notes); }
  return v;
}
function cardEl(c, isNew = false) {
  const d = document.createElement("div");
  d.className = `ecard${isNew ? " new" : ""}`; d.dataset.kind = c.kind;
  const others = () => S.bible.cards.filter((x) => x !== c).map((x) => x.id);
  inplaceRecord(d, {
    value: c, fields: cardFields(c), view: cardView, startEditing: isNew,
    validate: (draft) => {
      if (!draft.name) return "A name is required.";
      if (draft.id && !/^[a-z0-9_-]{1,40}$/.test(draft.id)) return "The id is 1 to 40 of a-z 0-9 _ -.";
      if (draft.id && others().includes(draft.id)) return `The id ${draft.id} is another card's.`;
      if (!draft.descriptor) return "A descriptor is required: it is what the video model sees.";
      return "";
    },
    onSave: (draft) => {
      Object.assign(c, draft);
      if (!c.id) c.id = idFor(c.name, others());
      if (!S.bible.cards.includes(c)) S.bible.cards.push(c);
      d.classList.remove("new");
      saveBible();
    },
    onCancel: () => { if (!S.bible.cards.includes(c)) d.remove(); },
    actions: [{ label: "Remove", onClick: () => { const i = S.bible.cards.indexOf(c); if (i >= 0) S.bible.cards.splice(i, 1); saveBible(); d.remove(); } }],
  });
  return d;
}
function renderCards() {
  for (const kind of ["character", "location", "prop"]) $(`story-cards-${kind}`).replaceChildren(...S.bible.cards.filter((c) => c.kind === kind).map((c) => cardEl(c)));
}
// A new card opens in place for editing; one at a time a kind (asking again goes to the open one).
function addCard(kind) {
  const box = $(`story-cards-${kind}`);
  const open = box.querySelector(".ecard.new");
  if (open) { open.querySelector('[data-field="name"]')?.focus(); return; }
  box.append(cardEl({ id: "", kind, name: "", descriptor: "", notes: "" }, true));
}
// `id | kind | name | descriptor` lines become cards (ids made unique against the ones there).
function importCastText() {
  const r = parseCast($("story-cast").value);
  if (r.error) { $("story-cast-hint").textContent = r.error; return; }
  if (!r.entities.length) { $("story-cast-hint").textContent = "Nothing to add."; return; }
  for (const e of r.entities) S.bible.cards.push({ ...e, id: idFor(e.id, S.bible.cards.map((x) => x.id)), notes: "" });
  $("story-cast").value = ""; $("story-cast-hint").textContent = `${r.entities.length} card${r.entities.length === 1 ? "" : "s"} added.`;
  saveBible(); renderCards();
}
// Who writes, asked once the Story mode is open; the button follows it.
async function loadWriters() {
  if (S.writers || S.writersBusy || S.locked) return;
  S.writersBusy = true;
  try { S.writers = await api.getStoryWriters(); }
  catch (e) { S.writers = { available: false, why: e instanceof api.AuthError ? "the studio token was refused" : e.message, error: true }; }
  S.writersBusy = false;
  renderWriters();
}
function renderWriters() {
  const w = S.writers, premise = $("story-premise").value.trim();
  const b = $("story-develop");
  b.disabled = S.developBusy || !w?.available || !premise;
  b.textContent = S.developBusy ? "Developing…" : "Develop the bible";
  if (S.developBusy) $("story-writers-hint").textContent = `${w.provider === "anthropic" ? "Claude" : w.provider === "openai" ? "OpenAI" : "Groq"} (${w.model}) is developing the premise: title, logline, synopsis, style and the cards. Usually under a minute.`;
  else if (!w) $("story-writers-hint").textContent = S.writersBusy ? "Asking the studio who writes…" : "The writers' room turns the premise into a title, logline, synopsis, style line and the cards below. You can edit every card after.";
  else if (!w.available) $("story-writers-hint").textContent = w.error ? `The writers' room could not be reached: ${w.why}.` : `No writer on this studio: ${w.why}. Set ANTHROPIC_API_KEY (or OPENAI_API_KEY / GROQ_API_KEY) on the Worker, or write the cards yourself below.`;
  else if (!premise) $("story-writers-hint").textContent = `Write the premise, then develop it with ${w.model}: a title, logline, synopsis, style line and the cards below, all editable after.`;
  else if (!S.developedNote) $("story-writers-hint").textContent = `Develops the premise with ${w.model}: a title, logline, synopsis, style line and the cards below, all editable after.`;
  else $("story-writers-hint").textContent = S.developedNote;
}
async function developBible() {
  const premise = $("story-premise").value.trim();
  if (S.developBusy || !S.writers?.available || !premise) return;
  S.developBusy = true; S.developedNote = ""; showStoryError(""); renderWriters();
  try {
    const out = await api.developBible({ premise, genre: $("story-genre").value.trim() || undefined, tone: $("story-tone").value.trim() || undefined, style: $("story-style").value.trim() || undefined });
    const b = out.bible;
    S.bibleUndo = { ...S.bible, cards: S.bible.cards.map((c) => ({ ...c })), title: $("story-title").value, style: $("story-style").value };
    S.bible.cards = cardsOf(b);
    S.bible.logline = b.logline; S.bible.synopsis = b.synopsis;
    if (b.style) $("story-style").value = b.style;
    if (b.title && !$("story-title").value.trim()) $("story-title").value = b.title;
    saveBible(); renderBibleOut(); renderCards();
    const n = S.bible.cards.length, replaced = S.bibleUndo.cards.length;
    S.developedNote = `Developed by ${out.model}: ${b.cast.length} in the cast, ${b.locations.length} location${b.locations.length === 1 ? "" : "s"}, ${b.props.length} prop${b.props.length === 1 ? "" : "s"}${replaced ? ` (${replaced} card${replaced === 1 ? "" : "s"} replaced; Undo is under the synopsis)` : ""}. Edit any card, then start the story.`;
    if (!n) S.developedNote = "The writer returned no cards; try again or rephrase the premise.";
  } catch (e) {
    if (e instanceof api.AuthError) lock("The studio token was refused.");
    else showStoryError(`The writers' room failed: ${e.message}`);
  }
  S.developBusy = false; renderWriters();
}
function undoBible() {
  const u = S.bibleUndo; if (!u) return;
  S.bibleUndo = null; S.developedNote = "";
  S.bible = { ...S.bible, cards: u.cards, logline: u.logline, synopsis: u.synopsis };
  $("story-title").value = u.title; $("story-style").value = u.style;
  saveBible(); fillBibleForm(); renderWriters();
}
function addSynopsisToPremise() {
  const syn = S.bible.synopsis.trim(); if (!syn) return;
  const p = $("story-premise");
  if (!p.value.includes(syn)) p.value = `${p.value.trim()}\n\n${syn}`.slice(0, 50_000);
  saveBible(); renderBibleOut(); renderWriters();
}

// The stories the pod's bucket holds: a saved one can be resumed.
async function loadSnapshots() {
  if (S.snapsAt && Date.now() - S.snapsAt < 30_000) return;
  S.snapsAt = Date.now();
  try {
    const { snapshots } = await api.getStorySnapshots();
    const sel = $("story-resume"), keep = sel.value;
    sel.innerHTML = `<option value="">A new story</option>` + snapshots.map((x) => `<option value="${esc(x.id)}">${esc(x.title || x.id)} · ${esc(x.model)} · ${x.segments} segments · ${esc(new Date(x.saved_ms).toLocaleString())}</option>`).join("");
    sel.value = [...sel.options].some((o) => o.value === keep) ? keep : "";
    $("story-resume-row").hidden = !snapshots.length;
  } catch { /* the list is optional */ }
}
async function startStory() {
  if (S.storyBusy || !podReady() || !storyModelOk() || blocker()) return;
  const resume = $("story-resume").value;
  layout.reveal("output");
  if (!resume && document.querySelector("#story-bible .ecard.editing")) { showStoryError("A card is open for editing: save or cancel it first."); document.querySelector("#story-bible .ecard.editing").scrollIntoView({ block: "nearest" }); return; }
  const body = resume ? { resume } : storyBody(storyFormState());
  if (body.error) { showStoryError(body.error); return; }
  showStoryError("");
  S.storyBusy = true; renderStory(); updateGo();
  try {
    // The weights first: downloading is a state the panel shows and waits out before the story starts.
    const modelId = resume ? null : body.generation?.model;
    if (modelId) await warmModel(modelId, () => { renderStory(); updateGo(); });
    const v = await api.openStory(body);
    S.story = { id: v.id, view: v, since: 0, log: [], current: null, played: 0, followed: true };
    api.store(STORY_KEY, v.id);
    log.info("story", "story.started", `Story ${v.title || v.id} started on ${v.model}${resume ? " (resumed)" : ""}`, { story: v.id, model: v.model, mode: v.mode, resumed: !!resume });
    trackPhase(storyPhase(v));
    scheduleStoryPoll(1000);
  } catch (e) { if (e instanceof api.AuthError) lock("The studio token was refused."); else showStoryError(e.message); }
  S.storyBusy = false; renderStory(); updateGo(); refreshSessions();
}
// A page reload follows the story the pod still runs.
async function resumeStory() {
  const id = api.store(STORY_KEY); if (!id || S.story || S.locked || !podReady()) return;
  try {
    const v = await api.getStory(id);
    S.story = { id, view: v, since: 0, log: [], current: null, played: 0, followed: false };
    trackPhase(storyPhase(v));
    scheduleStoryPoll(0);
  } catch { api.store(STORY_KEY, ""); }
  renderStory();
}
function scheduleStoryPoll(ms) { clearTimeout(S.storyTimer); S.storyTimer = setTimeout(pollStory, ms); }
async function pollStory() {
  const g = S.story; if (!g || !storyMode()) return;
  try {
    g.view = await api.getStory(g.id);
    const ev = await api.getStoryEvents(g.id, g.since);
    g.since = ev.last; g.log.push(...ev.events);
    // The pod's story events are the log's too, under their own names (`segment.ready`, `direction.accepted`).
    if (g.followed) for (const e of ev.events) log.add(/failed|rejected/.test(e.type) ? "warn" : "info", "story", e.type, eventLine(e), { story: g.id, n: e.seq, ...(e.data || {}) });
    g.followed = true;
    trackPhase(storyPhase(g.view));
  } catch (e) {
    if (e instanceof api.AuthError) { lock("The studio token was refused."); return; }
    if (/answered 404/.test(e.message)) { showStoryError("The pod no longer has this story (it restarted, or it was stopped)."); api.store(STORY_KEY, ""); S.story = null; renderStory(); updateGo(); return; }
    showStoryError(e.message);
  }
  renderStory();
  playNextStory();
  if (S.story && !["stopped", "ended"].includes(g.view?.state)) scheduleStoryPoll(POLL_MS + 500);
}
// The story plays in the same player as the segments; what it has played is what the pod is told (`ack`).
function storyPlayer() {
  if (!S.storyPlayerCp) {
    S.storyPlayerCp = createClipPlayer($("story-player"), {
      onClip: (c) => { if (S.story) { S.story.current = c.index; renderStory(); } },
      onPlayed: (n) => { const g = S.story; if (!g) return; g.played = Math.max(g.played, n); api.ackStory(g.id, g.played).catch(() => {}); },
    });
  }
  return S.storyPlayerCp;
}
function playNextStory() {
  const g = S.story; if (!g) return;
  const ended = ["stopped", "ended"].includes(g.view?.state);
  storyPlayer().setClips(storyPlayable(g.view).map((s) => ({ id: `s${s.index}`, url: s.video_url, duration: s.duration_sec, index: s.index })), { live: !ended });
}
async function steerStory() {
  const g = S.story, text = $("story-direction").value.trim(); if (!g || !text) return;
  try { await api.steerStory(g.id, text); log.info("story", "direction.sent", `Direction sent: ${text.slice(0, 120)}`, { story: g.id }); $("story-direction").value = ""; showStoryError(""); scheduleStoryPoll(200); }
  catch (e) { if (e instanceof api.AuthError) lock("The studio token was refused."); else showStoryError(e.message); }
}
async function stopStory() {
  const g = S.story; if (!g || S.storyBusy) return;
  S.storyBusy = true; renderStory();
  try { await api.stopStory(g.id); } catch (e) { if (e instanceof api.AuthError) lock("The studio token was refused."); else showStoryError(e.message); }
  clearTimeout(S.storyTimer); api.store(STORY_KEY, "");
  storyPlayer().reset();
  log.info("story", "story.stopped", `Story ${g.view?.title || g.id} stopped`, { story: g.id, segments: g.view?.segments?.length || 0 });
  T.forget("story", g.id);
  S.story = null; S.storyBusy = false; renderStory(); updateGo(); renderActivity(); refreshSessions();
}
function liveModelOk() { return liveOk(S.model); }
// Segments: an h3-engine model chained on the last frame by the pod, or a fastvideo model fv-serve can chain
// (catalog.js `segmentsOk`).
function segModelOk() { return segmentsOk(S.model); }
function renderLive() {
  const s = S.stream;
  const live = !!s && !isLiveTerminal(s);
  $("live-text").textContent = s ? liveText(s) : "No stream. Pick a fastvideo-rs model, write the opening prompt and press Start stream.";
  $("live-summary").textContent = s ? `${s.studio_model || s.model || ""}${s.load_s ? ` · fv-serve up in ${fmt(s.load_s)}` : ""}` : "";
  const clip = s?.mode === "clip", director = s?.mode === "director";
  $("live-world").hidden = live;
  $("steer-label").textContent = director || !s ? "Direction: what happens next" : clip ? "Next clip prompt (queued behind the clips already generating)" : "New prompt (applied at the next block boundary)";
  $("steer-seconds-row").hidden = !clip;
  $("live-steer").textContent = director || !s ? "Go there now" : clip ? "Enqueue clip" : "Switch prompt";
  $("live-append").hidden = !director && !!s;
  for (const id of ["live-pause", "live-resume", "live-reset"]) $(id).hidden = director || !s;
  $("live-pause").textContent = clip ? "Pause (autoplay off)" : "Pause";
  $("live-resume").textContent = clip ? "Resume (autoplay on)" : "Resume";
  for (const id of ["live-steer", "live-append", "live-pause", "live-resume", "live-reset", "live-stop"]) $(id).disabled = !live || S.streamBusy;
  const written = beats(s);
  $("live-beats-box").hidden = !written.length;
  $("live-beats").innerHTML = written.slice().reverse().map((b) => `<div class="item"><span class="st ${b.fallback ? "wait" : "ok"}"></span><span class="t">${esc(b.title)}</span><span class="p" title="${esc(b.prompt)}">${esc(b.prompt.slice(0, 160))}${b.error ? `<br>The prompt model failed: ${esc(b.error.slice(0, 160))}` : ""}</span></div>`).join("");
  const ph = streamPhase(s);
  $("live-phases").hidden = !ph;
  if (ph) {
    const before = T.timeline("stream", s.id).map((x) => x.key).filter((k) => k !== "failed").at(-1) || "generating";
    $("live-phases").innerHTML = stepsHtml(stepsFor(STREAM_STEPS, ph.key, { at: before, detail: ph.detail }), "Stream");
  }
}
function showLiveError(m) { $("live-err").textContent = m || ""; $("live-err").hidden = !m; logShown("stream", m); }
// ---- the live player: the live picture and its recording in one (clipplayer.js) ----
// (liverec.js records the WHEP stream in short chunks; rewinding plays them.)
const recChunkS = () => Number(api.store("studio.recChunkS")) > 0 ? Number(api.store("studio.recChunkS")) : 6;
const livePlayer = createClipPlayer($("live-player"), { live: $("live-video") });
S.rec = createLiveRecorder({ chunkS: recChunkS(), onClips: (cl) => { S.recClips = cl; livePlayer.setClips(cl, { live: !!S.stream && !isLiveTerminal(S.stream) }); renderRec(); } });
async function startRecording(id) {
  if (!recSupported()) return;
  const v = $("live-video");
  for (let k = 0; k < 30 && !v.srcObject; k++) await new Promise((r) => setTimeout(r, 100));
  if (v.srcObject && S.whepPlaying) { S.rec.start(v.srcObject, { keep: S.recOf === id }); S.recOf = id; }
  renderRec();
}
function renderRec() {
  const n = S.recClips.length, live = !!S.stream && !isLiveTerminal(S.stream);
  $("live-rec-text").textContent = !live && !n ? "" : !recSupported() ? "This browser cannot record the stream, so it cannot be rewound." : `${n ? `${fmtTime(buildTimeline(S.recClips).total)} recorded in this tab: drag the bar to rewind.` : "Rewinding works once the first seconds are recorded."} Reloading the page keeps the stream but not its recording.`;
}
// The player goes on air with a new stream, and keeps what it recorded when the stream ends.
function goOnAir() {
  if (S.recOf !== S.stream?.id) { S.rec.clear(); S.recOf = null; }
  livePlayer.setLiveOn(true); renderRec();
}
async function goOffAir() {
  S.rec.stop();
  await stopPlayer($("live-video")); S.whepPlaying = false;
  livePlayer.setLiveOn(false); renderRec();
}

// ---- what is open on the pod (sessions.js): one session at a time, listed, picked up again after a
// reload, and stopped from here whoever started it ----
function podUp() { return S.backend === "pod" && S.pod?.state === "running" && !!S.pod?.ready && !S.locked; }
const ownSession = () => (liveMode() ? S.stream?.id : segMode() ? S.seg?.streamId : storyMode() ? S.story?.id : undefined);
const blocker = () => inTheWay(S.sessions, ownSession());
function scheduleSessions(ms = SESSIONS_MS) { clearTimeout(S.sessionsTimer); S.sessionsTimer = setTimeout(refreshSessions, ms); }
async function refreshSessions() {
  clearTimeout(S.sessionsTimer);
  if (!podUp()) { S.sessions = []; renderSessions(); return; }
  if (document.hidden) { scheduleSessions(); return; }
  try {
    S.sessions = (await api.getSessions()).sessions || [];
    S.sessionsOld = false;
    // The first look after a load: what the pod is running is what this page was showing.
    if (!S.sessionsSeen && !S.streamBusy && !S.segBusy && !S.storyBusy) {
      S.sessionsSeen = true;
      if (S.sessions.length && !S.stream && !S.seg) followSession(S.sessions[0].id);
    }
  } catch (e) {
    if (e instanceof api.AuthError) { lock("The studio token was refused."); return; }
    if (e.status === 404) { S.sessions = []; S.sessionsOld = true; } // a pod image from before it listed them
  }
  renderSessions(); updateGo();
  if (!S.sessionsOld) scheduleSessions();
}
function renderSessions() {
  const box = $("pod-sessions"), up = podUp();
  box.hidden = !up;
  if (!up) return;
  const own = ownSession();
  $("session-list").innerHTML = S.sessionsOld ? `<p class="hint">This pod's image is too old to list its sessions. Start a new pod to manage them here.</p>`
    : !S.sessions.length ? `<p class="hint">Nothing is open. One live stream, segment stream or story runs at a time.</p>`
      : S.sessions.map((x) => `<div class="item sess" data-session="${esc(x.id)}"><span class="st wait"></span><span class="t">${esc(kindLabel(x))}${x.id === own ? " · shown here" : ""}</span><span class="p" title="${esc(sessionTitle(x))}">${esc(sessionTitle(x).slice(0, 120))}<br>${esc(sessionLine(x, { label: (id) => modelById(S.cat, id)?.label || id }))}</span><span class="controls">${x.id === own ? "" : `<button type="button" class="ghost small" data-do="open">Open</button>`}<button type="button" class="ghost small" data-do="stop"${S.sessionBusy === x.id ? " disabled" : ""}>${S.sessionBusy === x.id ? "Stopping…" : "Stop"}</button></span></div>`).join("");
}
// Show a session the pod is running: its mode, its model, and the page following it.
function followSession(id) {
  const x = S.sessions.find((s) => s.id === id); if (!x) return;
  const m = modelById(S.cat, x.model);
  if (x.kind === "story" && S.story?.id !== x.id) { S.story = null; storyPlayer().reset(); api.store(STORY_KEY, x.id); }
  if (x.kind === "segments" && S.seg?.streamId !== x.id) { if (S.seg) segPlayer().reset(); S.seg = segFromSession(x); }
  if (x.kind === "live" && S.stream?.id !== x.id) S.stream = { id: x.id, studio_model: x.model, status: {} };
  pickMode(x.kind);
  if (m && S.model?.id !== m.id) pickFamily(m.family, m.id);
  layout.reveal("output");
  log.info(x.kind === "live" ? "stream" : x.kind, "session.followed", `Following the ${kindLabel(x).toLowerCase()} the pod is running (${x.id})`, { session: x.id, model: x.model });
  if (x.kind === "live") { goOnAir(); followStream(); }
  if (x.kind === "segments") scheduleSegPoll(0);
  renderMode(); renderSessions(); updateGo();
}
async function stopSession(id) {
  const x = S.sessions.find((s) => s.id === id); if (!x || S.sessionBusy) return;
  S.sessionBusy = id; renderSessions();
  // One this page follows is stopped the way its own Stop does, so its panel is put away too.
  if (S.stream?.id === id && !isLiveTerminal(S.stream)) await stopLive();
  else if (S.seg?.streamId === id) await closeSegments();
  else if (S.story?.id === id) await stopStory();
  else {
    try { await api.stopSession(id); log.info("pod", "session.stopped", `Stopped the ${kindLabel(x).toLowerCase()} ${id}`, { session: id }); }
    catch (e) { if (e instanceof api.AuthError) lock("The studio token was refused."); else if (e.status !== 404) showError(`The session did not stop: ${e.message}`); }
  }
  S.sessionBusy = "";
  await refreshSessions();
}
async function startStream() {
  if (S.streamBusy || !podReady() || !liveModelOk() || blocker()) return;
  const prompt = $("prompt").value.trim();
  if (!prompt) { showError("Write the opening prompt first."); layout.openFold("prompt"); $("prompt").focus(); return; }
  showError(""); showLiveError("");
  layout.reveal("output");
  S.streamBusy = true; updateGo();
  const world = worldOf({ writer: $("live-writer").value === "1", style: $("live-style").value, cast: $("live-cast").checked, cards: S.bible.cards }, castFromCards);
  if (world.error) { S.streamBusy = false; updateGo(); showLiveError(world.error); return; }
  const body = { model: S.model.id, prompt, ...world };
  const seed = Number($("seed").value); if (Number.isFinite(seed) && $("seed").value !== "") body.seed = seed;
  // A stream takes the canvas itself; a segment takes resolution + ratio.
  if (S.size) { body.width = S.size[0]; body.height = S.size[1]; }
  try {
    await warmModel(body.model, () => { $("live-text").textContent = warmText(S.warm); updateGo(); });
    S.stream = await api.openStream(body);
    goOnAir();
    log.info("stream", "stream.opened", `Stream ${S.stream.id} opened on ${body.model} (${S.stream.mode || "?"})`, { stream: S.stream.id, model: body.model, mode: S.stream.mode, width: body.width, height: body.height, seed: body.seed });
    trackPhase(streamPhase(S.stream), { model: body.model });
    S.whepPlaying = false;
    $("steer").value = "";
    followStream();
  } catch (e) {
    if (e instanceof api.AuthError) lock("The studio token was refused.");
    else showError(e.message);
  }
  S.streamBusy = false; updateGo(); renderLive(); refreshSessions();
}
function followStream() {
  clearTimeout(S.streamTimer);
  pollStream();
}
async function pollStream() {
  const id = S.stream?.id; if (!id) return;
  // What only the opening answer says stays with the stream.
  const kept = { studio_model: S.stream.studio_model, load_s: S.stream.load_s, writer_error: S.stream.writer_error, note: S.stream.note };
  try { S.stream = { ...kept, ...(await api.getStream(id)) }; }
  catch (e) {
    if (e instanceof api.AuthError) { lock("The studio token was refused."); return; }
    if (e.status === 404) { S.stream = { ...S.stream, status: { ...(S.stream.status || {}), state: "closed" } }; }
    else showLiveError(`Stream status: ${e.message}`);
  }
  if (S.stream?.id !== id) return; // stopped, or another stream opened, while this one was asked about
  if (liveDead(S.stream) && !isLiveTerminal(S.stream)) {
    const why = clipFailure(S.stream);
    log.info("stream", "stream.no_picture", `Stream ${id}: ${why}`, { stream: id });
    try { await api.stopStream(id); } catch {} // the pod ends it anyway; this frees the GPU now
    S.stream = { ...S.stream, status: { ...(S.stream.status || {}), state: "closed", output_state: "failed", output_error: why } };
    showLiveError(`The stream could not start: ${why}`);
  }
  trackPhase(streamPhase(S.stream));
  renderLive();
  const s = S.stream;
  const whep = s?.playback?.whep_url;
  if (!S.whepPlaying && whep && s?.status?.output_state === "publishing") {
    S.whepPlaying = true;
    try {
      await playWhep($("live-video"), whep); showLiveError(""); startRecording(id);
      watchWhep((why) => { log.warn("stream", "stream.reconnect", `The live picture stopped (${why}): connecting again`, { stream: id }); S.whepPlaying = false; });
    } catch (e) { S.whepPlaying = false; showLiveError(`WHEP playback: ${e.message}`); }
  }
  if (isLiveTerminal(s)) { await goOffAir(); renderLive(); updateGo(); refreshSessions(); return; }
  S.streamTimer = setTimeout(pollStream, LIVE_MS);
}
async function liveCommand(action) {
  const s = S.stream; if (!s || S.streamBusy) return;
  const data = { prompt: $("steer").value.trim(), seconds: Number($("steer-seconds").value) };
  if ((action === "steer" || action === "append") && !data.prompt) { showLiveError("Write the next prompt first."); return; }
  S.streamBusy = true; renderLive();
  try { const r = await api.streamCommand(s.id, commandFor(s.mode, action, data)); log.info("stream", "stream.command", `Stream ${s.id}: ${action}`, { stream: s.id, action, seconds: data.seconds || undefined }); showLiveError(""); $("live-text").textContent = `${action}: ${JSON.stringify(r.reply ?? r).slice(0, 160)}`; }
  catch (e) { if (e instanceof api.AuthError) lock("The studio token was refused."); else showLiveError(e.message); }
  S.streamBusy = false; renderLive();
}
async function stopLive() {
  const s = S.stream; if (!s || S.streamBusy) return;
  S.streamBusy = true; renderLive();
  try { await api.stopStream(s.id); } catch (e) { if (e instanceof api.AuthError) lock("The studio token was refused."); else showLiveError(e.message); }
  clearTimeout(S.streamTimer);
  await goOffAir();
  S.stream = { ...s, status: { ...(s.status || {}), state: "closed", output_state: "ended" } };
  trackPhase(streamPhase(S.stream));
  S.streamBusy = false; renderLive(); updateGo(); refreshSessions();
}
function podLive(p) { return !!p?.state && !["none", "gone", "terminated"].includes(p.state); }
const providerName = (p) => (p === "vast" ? "Vast.ai" : "RunPod");
const money = (x) => `$${(+x).toFixed(2)}`;
function renderPod(p) {
  S.pod = p;
  trackPhase(podPhase(p), { provider: p?.provider, gpu: p?.gpu });
  const live = podLive(p);
  $("pod-start").hidden = live; $("pod-stop").hidden = !live;
  $("newpod").hidden = live;
  if (!live && !S.podOptions && !S.podBusy) loadPodOptions();
  const h = p.health || {};
  const who = `${providerName(p.provider)} pod ${p.id || ""}`.trim();
  const spec = [p.gpu || "GPU", p.dc, p.where, p.cost ? `${money(p.cost)}/h` : ""].filter(Boolean).join(", ");
  let text;
  if (!live && p.id) text = `${who} is ${p.state}.`;
  else if (!live) text = "No pod. Pick a provider and a GPU below, then start one to run every engine warm: about a minute to boot, then the first job of a model stages its weights once.";
  else if (p.state === "running" && p.ready) text = `${who} (${spec}) is ready: ${h.busy ? "running a job" : h.download && !h.download.done ? "downloading weights" : "idle"}, ${h.queued || 0} queued, ${h.jobs_done || 0} done, up ${fmt(h.uptime_s || 0)}; it stops itself after ${p.hours || h.pod_hours || "?"} h.${podDownloadText(h)}`;
  else if (p.state === "running" && !p.url_known) text = `${who} (${spec}) is running; waiting for its tunnel to announce itself${p.status_msg ? ` (${p.status_msg.slice(0, 80)})` : ""}.`;
  else if (p.state === "running") text = `${who} (${spec}) is running; its serve is not answering yet${p.health_error ? ` (${p.health_error})` : ""}.`;
  else text = `${who} is ${p.state}${p.status_msg ? ` (${p.status_msg.slice(0, 80)})` : p.error ? ` (${p.error})` : ""}…`;
  $("pod-text").textContent = text;
  updateGo();
  if (!live) S.prewarm.done = null;
  schedulePrewarm();
  // A pod that turned ready, or another one: look at what it has open.
  const up = podUp() ? p.id : "";
  if (up !== S.sessionsPod) { S.sessionsPod = up; S.sessionsOld = false; refreshSessions(); }
  if (storyMode() && !S.story) resumeStory();
}

// ---- choosing a new pod: provider tab, GPU offer, volume, cap -----------------------
async function loadPodOptions() {
  if (S.podOptions || S.offersBusy) return;
  try { S.podOptions = await api.getPodOptions(); }
  catch (e) { $("offers").replaceChildren(hintEl(`Pod options failed: ${e.message}`)); return; }
  const o = S.podOptions;
  for (const b of $("prov-tabs").children) {
    const has = !!o.providers[b.dataset.p];
    b.disabled = !has;
    b.title = has ? "" : `No ${providerName(b.dataset.p)} key on the Worker`;
    if (b.dataset.p === "vast" && has && !o.vast?.r2_secrets) { b.disabled = true; b.title = "The Worker has no R2 keys to hand a Vast box (see docs/pod-mode.md)"; }
  }
  if (!o.providers[S.provider] || (S.provider === "vast" && !o.vast?.r2_secrets)) S.provider = o.providers.runpod ? "runpod" : "vast";
  for (const b of $("prov-tabs").children) b.setAttribute("aria-selected", b.dataset.p === S.provider);
  const hours = $("pod-hours");
  hours.replaceChildren(...[1, 2, 4, 8, 12, 24].filter((h) => h <= (o.defaults.max_hours || 24)).map((h) => Object.assign(document.createElement("option"), { value: h, textContent: `${h} h` })));
  hours.value = String(o.defaults.hours || 4);
  $("pod-volume-box").hidden = !o.volume?.id;
  syncProvider();
  loadOffers();
}
function hintEl(text) { const p = document.createElement("p"); p.className = "hint"; p.textContent = text; return p; }
function syncProvider() {
  $("pod-volume-box").hidden = S.provider !== "runpod" || !S.podOptions?.volume?.id;
  syncPick();
}
async function loadOffers() {
  if (S.offersBusy) return;
  S.offersBusy = true; S.offers = []; S.picked = null;
  const box = $("offers");
  box.replaceChildren(hintEl(`Asking ${providerName(S.provider)} for offers…`));
  try {
    const { offers } = await api.getOffers(S.provider);
    S.offers = offers;
    if (!offers.length) box.replaceChildren(hintEl("No offer fits right now."));
    else {
      box.replaceChildren(...offers.map(offerButton));
      // Preselect the default GPU on RunPod, the cheapest offer on Vast.
      const def = S.provider === "runpod" ? offers.find((o) => o.gpu === S.podOptions?.defaults?.gpu && offerUsable(o)) : offers.find(offerUsable);
      if (def) pick(def);
    }
  } catch (e) { box.replaceChildren(hintEl(`Offers failed: ${e.message}`)); }
  S.offersBusy = false;
  syncPick();
}
function offerUsable(o) {
  if (o.fits === false) return false;
  if (S.provider !== "runpod") return true;
  const vol = !$("pod-volume-box").hidden && $("pod-volume").checked;
  return !!(vol ? o.volume_stock : o.stock);
}
function offerButton(o) {
  const b = document.createElement("button"); b.type = "button"; b.className = "offer";
  const name = document.createElement("span"); name.textContent = `${o.label}${o.measured ? " · measured" : ""}`;
  const price = document.createElement("span"); price.className = "p"; price.textContent = o.price_per_hour != null ? `${money(o.price_per_hour)}/h` : "–";
  const sub = document.createElement("span"); sub.className = "s";
  const vol = S.provider === "runpod" && !$("pod-volume-box").hidden && $("pod-volume").checked;
  const stock = vol ? o.volume_stock : o.stock;
  sub.textContent = S.provider === "runpod"
    ? `${o.vram_gb} GB · ${stock ? `stock ${String(stock).toLowerCase()}` : vol ? `none in ${o.volume_dc}` : "no stock"}${o.fits ? "" : " · below the catalog's VRAM floor"}`
    : `${o.vram_gb} GB · ${o.where || "?"} · ${o.ram_gb} GB RAM · ${o.vcpu ?? "?"} vCPU · driver ${o.driver || "?"} · ${Math.round((o.reliability || 0) * 1000) / 10} % reliable`;
  b.append(name, price, sub);
  b.disabled = !offerUsable(o);
  b.dataset.key = o.offer_id ?? o.gpu;
  b.setAttribute("aria-pressed", String(!!S.picked && offerKey(S.picked) === offerKey(o)));
  b.onclick = () => pick(o);
  return b;
}
const offerKey = (o) => o.offer_id ?? o.gpu;
function pick(o) {
  S.picked = o;
  for (const x of $("offers").children) x.setAttribute("aria-pressed", String(x.dataset.key === offerKey(o)));
  syncPick();
}
function syncPick() {
  const o = S.picked, hours = +$("pod-hours").value || 0;
  $("pod-start").disabled = S.podBusy || (!!S.podOptions && !o);
  if (!S.podOptions) { $("pod-pick").textContent = ""; return; }
  if (!o) { $("pod-pick").textContent = `Pick a GPU${S.provider === "runpod" ? " with stock" : ""}.`; return; }
  const vol = S.provider === "runpod" && !$("pod-volume-box").hidden && $("pod-volume").checked;
  const rate = o.price_per_hour != null ? `${money(o.price_per_hour)}/h, at most ${money(o.price_per_hour * hours)} for the ${hours} h cap` : `no price listed, ${hours} h cap`;
  $("pod-pick").textContent = `${providerName(S.provider)}: ${o.label} at ${rate}. ${vol ? `The EU weights volume is mounted (${S.podOptions.volume.dc}); the first job of a model copies its weights from it.` : "No volume: the first job of a model fetches its weights from R2 onto the box's disk."}${S.provider === "vast" ? " The box opens a tunnel to the studio; its first minute shows as waiting for the tunnel." : ""}`;
}
function podCreateBody() {
  const o = S.picked;
  const body = { provider: S.provider, hours: +$("pod-hours").value || undefined, label: $("pod-label").value.trim() || undefined };
  // The pod warms the picked model while it boots (STUDIO_PREWARM).
  const pre = bootPrewarm(S.model, S.prewarm.on);
  if (pre.length) body.prewarm = pre;
  if (!o) return body;
  if (S.provider === "runpod") Object.assign(body, { gpu: o.gpu, volume: !$("pod-volume-box").hidden && $("pod-volume").checked });
  else Object.assign(body, { offer_id: o.offer_id, gpu: o.label, price_per_hour: o.price_per_hour });
  return body;
}
async function refreshPod() {
  clearTimeout(S.podTimer);
  if (S.locked || S.backend !== "pod") return;
  try { renderPod(await api.getPod()); }
  catch (e) { if (e instanceof api.AuthError) { lock("The studio token was refused."); return; } $("pod-text").textContent = `Pod status failed: ${e.message}`; }
  const p = S.pod || {};
  const settling = podLive(p) && !(p.state === "running" && p.ready);
  S.podTimer = setTimeout(refreshPod, settling ? POD_MS : HEALTH_MS * 4);
}
async function startPod() {
  if (S.podBusy) return;
  S.podBusy = true; $("pod-start").disabled = true; $("pod-text").textContent = `Asking ${providerName(S.provider)} for a pod…`;
  try { const made = podCreateBody(); log.info("pod", "pod.requested", `Asked ${providerName(S.provider)} for a pod${made.gpu ? ` (${made.gpu})` : ""}`, { provider: made.provider, gpu: made.gpu, hours: made.hours, volume: made.volume }); renderPod(await api.startPod(made)); clearTimeout(S.podTimer); S.podTimer = setTimeout(refreshPod, POD_MS); }
  catch (e) { if (e instanceof api.AuthError) lock("The studio token was refused."); else $("pod-text").textContent = `Start failed: ${e.message}`; }
  S.podBusy = false; $("pod-start").disabled = false;
  syncPick();
}
async function stopPod() {
  if (S.podBusy || !confirm("Stop the pod? Its resident engines and any running job are lost.")) return;
  S.podBusy = true; $("pod-stop").disabled = true; $("pod-text").textContent = "Terminating the pod…";
  try { await api.stopPod(); renderPod({ state: "terminated", id: S.pod?.id }); }
  catch (e) { if (e instanceof api.AuthError) lock("The studio token was refused."); else $("pod-text").textContent = `Stop failed: ${e.message}`; }
  S.podBusy = false; $("pod-stop").disabled = false;
  if (!S.locked) refreshHealth();
}

// ---- lock / unlock ------------------------------------------------------------------
function lock(message) {
  if (message && !S.locked) log.warn("ui", "studio.locked", message);
  S.locked = true;
  layout.reveal("compose");
  $("unlock").hidden = false;
  $("unlock-err").textContent = message || ""; $("unlock-err").hidden = !message;
  setEngine("", "Locked: enter the studio token");
  updateGo();
}
async function unlock() {
  const t = $("token").value.trim();
  if (!t) { lock("Enter the token."); return; }
  api.setToken(t);
  S.locked = false; $("unlock-err").hidden = true;
  setEngine("wait", "Checking the endpoint…");
  try { await api.getHealth(); }
  catch (e) {
    if (e instanceof api.AuthError) { api.setToken(null); lock("That token was refused."); return; }
    setEngine("bad", `Endpoint unreachable: ${e.message}`);
  }
  $("unlock").hidden = true; $("token").value = "";
  log.info("ui", "studio.unlocked", "The studio is unlocked");
  refreshHealth();
  refreshQueue();
  resumePolling();
  if (S.backend === "pod") refreshPod();
}

// ---- the form ------------------------------------------------------------------------
function loadForm() { try { return JSON.parse(api.store(FORM_KEY) || "{}") || {}; } catch { return {}; } }
function saveForm() {
  const f = loadForm();
  f.family = S.family; f.model = S.model?.id; f.prompt = $("prompt").value; f.negative = $("negative").value;
  f.byModel = f.byModel || {};
  if (S.model) f.byModel[S.model.id] = { task: S.task, size: S.size, frames: S.frames, values: S.values, seed: $("seed").value };
  api.store(FORM_KEY, JSON.stringify(f));
}

function pickFamily(id, keepModel) {
  S.family = familyById(S.cat, id) ? id : families(S.cat)[0].id;
  renderFamilies($("families"), S.cat, S.family);
  S.cardLimit = CARD_LIMIT;
  const saved = loadForm();
  const want = keepModel || (saved.family === S.family ? saved.model : null);
  pickModel(modelById(S.cat, want) && modelById(S.cat, want).family === S.family ? want : defaultModel(S.cat, S.family).id);
}

function pickModel(id) {
  const m = modelById(S.cat, id); if (!m) return;
  S.model = m;
  schedulePrewarm();
  renderModels($("models"), S.cat, S.family, m.id, S.cardLimit, modelUnfit);
  const saved = loadForm().byModel?.[m.id] || {};
  S.values = { ...knobDefaults(S.cat, m), ...(saved.values || {}) };
  for (const k of Object.keys(S.values)) if (!(m.knobs || []).includes(k)) delete S.values[k];
  S.size = saved.size && m.sizes.some(([w, h]) => w === saved.size[0] && h === saved.size[1]) ? saved.size : m.default_size || m.sizes[0];
  S.frames = saved.frames && (m.frames.choices || []).includes(saved.frames) ? saved.frames : m.frames.default;
  if (saved.seed != null) $("seed").value = saved.seed;
  pickTask(m.tasks.includes(saved.task) ? saved.task : m.tasks[0], true);
  renderSizes($("size"), m, S.size);
  renderLengths($("length"), m, S.frames);
  renderKnobs($("knobs"), S.cat, m, S.values);
  $("adv-sub").textContent = `· ${(m.knobs || []).length} knob${(m.knobs || []).length === 1 ? "" : "s"}`;
  $("neg-row").hidden = !m.negative_prompt;
  $("steps-hint").textContent = hintFor(m);
  renderExamples();
  refreshForm();
}

function pickTask(t, silent) {
  S.task = t;
  renderTasks($("tasks"), S.cat, S.model, t);
  for (const name of Object.keys(S.inputs)) if (!(taskSpec(S.cat, t).inputs || []).includes(name)) dropInput(name);
  refreshInputs();
  if (!silent) refreshForm();
}

function refreshForm() {
  updateCommand();
  updateGo();
  saveForm();
  foldSummaries();
}
// What each fold of the form holds, in a line: read when the fold is closed.
const MODE_LABEL = { clip: "Clip", live: "Live stream", segments: "Segments", story: "Story" };
function foldSummaries() {
  if (!S.cat) return;
  $("fs-run").textContent = S.backend === "pod" ? `Pod · ${MODE_LABEL[S.mode]}` : "Serverless queue";
  $("fs-model").textContent = S.model?.label || "";
  const p = $("prompt").value.trim();
  $("fs-prompt").textContent = [S.task ? taskLabel(S.cat, S.task) : "", p.length > 48 ? `${p.slice(0, 47)}…` : p].filter(Boolean).join(" · ");
  $("fs-shape").textContent = [S.size ? `${S.size[0]}×${S.size[1]}` : "", S.frames && !$("length").closest(".field").hidden ? $("length").selectedOptions[0]?.textContent || `${S.frames} frames` : "", $("seed").value !== "" ? `seed ${$("seed").value}` : "random seed"].filter(Boolean).join(" · ");
}

function updateGo() {
  const other = blocker();
  if (storyMode()) {
    renderStory();
    const ok = !S.locked && !S.storyBusy && !S.story && podReady() && storyModelOk() && !other;
    $("go").disabled = !ok;
    $("go").textContent = S.story ? "Story running" : S.storyBusy ? warmLabel(S.warm) : !podReady() ? "Start the pod first" : other ? stopFirst(other) : !storyModelOk() ? unfitLabel() : "Start story";
    return;
  }
  if (segMode()) {
    const ok = !S.locked && !S.segBusy && podReady() && (S.seg ? true : segModelOk() && !other);
    $("go").disabled = !ok;
    $("go").textContent = S.segBusy ? (S.warm ? warmLabel(S.warm) : "Asking…") : !podReady() ? "Start the pod first" : !S.seg && other ? stopFirst(other) : !S.seg && !segModelOk() ? unfitLabel() : S.seg ? `Next segment (#${S.seg.index})` : "First segment";
    return;
  }
  if (liveMode()) {
    const live = !!S.stream && !isLiveTerminal(S.stream);
    const ok = liveModelOk() && !S.locked && !S.streamBusy && podReady() && !live && !other;
    $("go").disabled = !ok;
    $("go").textContent = S.streamBusy ? warmLabel(S.warm) : live ? "Stream running" : !podReady() ? "Start the pod first" : other ? stopFirst(other) : !liveModelOk() ? unfitLabel() : "Start stream";
    return;
  }
  const ok = !!S.model && !S.locked && !S.busy && podReady();
  $("go").disabled = !ok;
  $("go").textContent = S.busy ? "Submitting…" : S.backend === "pod" ? (podReady() ? "Generate clip on the pod" : "Start the pod first") : "Generate clip";
}

function currentState() {
  return {
    task: S.task, prompt: $("prompt").value, negativePrompt: $("negative").value,
    size: S.size, frames: S.frames, seed: $("seed").value,
    inputs: S.inputs, values: S.values,
  };
}

function updateCommand() {
  if (!S.model) return;
  const st = currentState();
  st.prompt = st.prompt.trim() || "…";
  const req = buildRequest(S.cat, S.model, st);
  $("cmd").textContent = cliLine(S.cat, S.model, req, st);
}

function renderExamples() {
  const audio = !!S.model?.audio;
  const list = EXAMPLES.filter(([, , kind]) => audio || kind !== "dialogue").slice(0, 5);
  $("examples").innerHTML = list.map(([l, p]) => `<button type="button" class="chip" data-prompt="${p.replace(/"/g, "&quot;")}" aria-pressed="${$("prompt").value.trim() === p}" title="${p.replace(/"/g, "&quot;")}">${l}</button>`).join("");
}
function markChip() {
  const cur = $("prompt").value.trim();
  document.querySelectorAll("#examples .chip").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.prompt === cur)));
}

// ---- knobs ----------------------------------------------------------------------------
function onKnobInput(e) {
  const el = e.target.closest("[data-knob]"); if (!el) return;
  const key = el.dataset.knob, def = knobDef(S.cat, key);
  S.values[key] = readKnob(def, el);
  if (el.type === "range") el.parentElement.querySelector("output").textContent = el.value;
  updateKnobVisibility($("knobs"), S.cat, S.model, S.values);
  refreshForm();
}
function resetKnobs() {
  S.values = knobDefaults(S.cat, S.model);
  renderKnobs($("knobs"), S.cat, S.model, S.values);
  refreshForm();
}

// ---- inputs ---------------------------------------------------------------------------
function refreshInputs() {
  renderInputs($("inputs"), S.cat, S.model, S.task, S.inputs, playableClips(S.items));
}
function addFiles(name, files) {
  const multi = name === "references";
  const list = multi ? (S.inputs[name] || []) : [];
  if (!multi) dropInput(name);
  for (const f of files) {
    const kind = (f.type || "").split("/")[0] || "image";
    list.push({ file: f, name: f.name, mime: f.type, kind, thumb: kind === "image" ? URL.createObjectURL(f) : null });
  }
  S.inputs[name] = list;
  refreshInputs(); refreshForm();
}
function useSessionClip(name, id) {
  const it = findItem(S.items, id); if (!it?.output?.video_url) return;
  dropInput(name);
  S.inputs[name] = [{ url: it.output.video_url, name: `session clip ${it.prompt.slice(0, 32)}${it.prompt.length > 32 ? "…" : ""}`, mime: "video/mp4", kind: "video", thumb: it.output.thumbnail_url || null, session: true }];
  refreshInputs(); refreshForm();
}
function removeInput(name, index) {
  const list = S.inputs[name] || [];
  const [m] = list.splice(index, 1);
  if (m?.thumb && !m.session) URL.revokeObjectURL(m.thumb);
  if (!list.length) delete S.inputs[name];
  refreshInputs(); refreshForm();
}
function dropInput(name) {
  for (const m of S.inputs[name] || []) if (m.thumb && !m.session) URL.revokeObjectURL(m.thumb);
  delete S.inputs[name];
}
// Picked files → jobs.md <media>: inline images, R2 for the rest.
async function resolveInputs() {
  const out = {};
  const limit = inlineLimit(S.cat);
  for (const [name, list] of Object.entries(S.inputs)) {
    out[name] = [];
    for (const m of list) {
      if (m.url) { out[name].push({ url: m.url, name: m.name, mime: m.mime, kind: m.kind }); continue; }
      $("go").textContent = `Uploading ${m.name}…`;
      const media = await api.mediaFor(m.file, limit);
      out[name].push({ ...media, name: m.name, mime: m.mime, kind: m.kind });
    }
  }
  return out;
}
// Strips the media payloads before an input list goes to the request or the session.
function bareMedia(inputs) {
  const out = {};
  for (const [name, list] of Object.entries(inputs)) out[name] = list.map(({ name: n, mime, kind, url, b64, r2 }) => (url ? { url } : b64 ? { b64, mime } : { r2 })).map((m, i) => ({ ...m, name: list[i].name, mime: list[i].mime, kind: list[i].kind }));
  return out;
}
function cleanRequest(req) {
  const inputs = {};
  for (const [name, v] of Object.entries(req.inputs || {})) {
    const strip = (m) => ({ name: m.name, mime: m.mime, kind: m.kind, ...(m.url ? { url: m.url } : {}), ...(m.r2 ? { r2: m.r2 } : {}) });
    inputs[name] = Array.isArray(v) ? v.map(strip) : strip(v);
  }
  return { ...req, inputs };
}
function wireMedia(req) {
  // The job carries plain <media> objects; the names stay in the session copy only.
  const inputs = {};
  for (const [name, v] of Object.entries(req.inputs || {})) {
    const plain = (m) => (m.url ? { url: m.url } : m.b64 ? { b64: m.b64, mime: m.mime } : { r2: m.r2 });
    inputs[name] = Array.isArray(v) ? v.map(plain) : plain(v);
  }
  return { ...req, inputs };
}

// ---- generation -------------------------------------------------------------------------
async function generate(e) {
  e?.preventDefault();
  if (liveMode()) return startStream();
  if (segMode()) return nextSegment();
  if (storyMode()) return startStory();
  if (!S.model || S.locked || S.busy) return;
  showError("");
  const st = currentState();
  if (!st.prompt.trim()) { showError("Write a prompt first."); layout.openFold("prompt"); $("prompt").focus(); return; }
  const missing = missingInputs(S.cat, S.task, S.inputs);
  if (missing.length) { showError(`This task needs: ${missing.map((n) => n.replace("_", " ")).join(", ")}.`); layout.openFold("prompt"); return; }
  S.busy = true; updateGo();
  const localId = `s${Date.now().toString(36)}`;
  try {
    st.inputs = bareMedia(await resolveInputs());
    const req = buildRequest(S.cat, S.model, st, { studio: "fastvideo-studio", job: localId });
    const v = await api.submitJob({ ...wireMedia(req), backend: S.backend });
    const item = {
      id: v.id, at: new Date().toISOString(), status: v.status || "IN_QUEUE", backend: v.backend || S.backend,
      request: cleanRequest(req), prompt: req.prompt, model: S.model.id, modelLabel: S.model.label, engine: S.model.engine,
      task: S.task, taskLabel: taskLabel(S.cat, S.task), upscale: req.upscale, progress: null, output: null, error: null, track: { seen: {} },
    };
    S.items = addHistory(S.items, item); saveSession(S.items);
    log.info("job", "job.submitted", `Submitted ${item.modelLabel} · ${item.taskLabel} to the ${item.backend === "pod" ? "pod" : "serverless queue"}`, { job: item.id, backend: item.backend, engine: item.engine, model: item.model, task: item.task, width: req.width, height: req.height, frames: req.frames, seed: req.seed, upscale: req.upscale || undefined });
    trackPhase(clipPhase(item), jobExtra(item));
    layout.reveal("output");
    openItem(item.id);
    startPolling(item.id);
    refreshQueue();
  } catch (err) {
    if (err instanceof api.AuthError) lock("The studio token was refused: unlock again.");
    else showError(err.message);
  } finally {
    S.busy = false; updateGo();
  }
}
function showError(m) { $("err").textContent = m; $("err").hidden = !m; logShown("ui", m); }

// ---- polling ------------------------------------------------------------------------------
function startPolling(id) {
  clearTimeout(S.pollTimer);
  S.polling = id;
  pollJob();
}
function stopPolling() { clearTimeout(S.pollTimer); S.polling = null; }
async function pollJob() {
  const id = S.polling; if (!id) return;
  let s;
  try { s = await api.getJob(id); }
  catch (e) {
    if (e instanceof api.AuthError) { stopPolling(); lock("The studio token was refused: unlock again to keep following the job."); return; }
    if (e.status === 404) { setItem(id, { status: "FAILED", error: "The endpoint no longer knows this job." }); saveSession(S.items); stopPolling(); renderAll(); return; }
    setEngine("bad", `Polling failed: ${e.message}`);
    S.pollTimer = setTimeout(pollJob, POLL_MS * 2); return;
  }
  if (S.polling !== id) return;
  const it = findItem(S.items, id) || {};
  const patch = { status: s.status, delayTime: s.delayTime ?? it.delayTime, executionTime: s.executionTime ?? it.executionTime };
  if (s.progress) { patch.progress = s.progress; patch.track = noteStage(it.track, s.progress); }
  if (s.output) patch.output = s.output;
  if (s.error) patch.error = s.error;
  setItem(id, patch); saveSession(S.items);
  renderAll();
  if (isTerminal(s.status)) { stopPolling(); refreshHealth(); refreshQueue(); return; }
  S.pollTimer = setTimeout(pollJob, POLL_MS);
}
// After a reload, keep following the newest job that has not finished.
function resumePolling() {
  if (S.locked || S.polling) return;
  const open = S.items.find((it) => !isTerminal(it.status));
  if (open) { openItem(open.id); startPolling(open.id); }
}
async function cancel() {
  const id = S.current; if (!id) return;
  $("cancel").disabled = true;
  try { await api.cancelJob(id); setItem(id, { status: "CANCELLED" }); saveSession(S.items); if (S.polling === id) stopPolling(); renderAll(); refreshQueue(); }
  catch (e) { if (e instanceof api.AuthError) lock("The studio token was refused."); else showJobError(e.message); }
  $("cancel").disabled = false;
}

// ---- the clip panel -----------------------------------------------------------------------
function openItem(id) {
  if (S.current !== id) ipTitle.cancel();
  S.current = id;
  renderAll();
}
async function reopen(id) {
  const it = findItem(S.items, id); if (!it) return;
  restoreForm(it);
  openItem(id);
  layout.reveal("output");
  if (!isTerminal(it.status) && !S.locked) startPolling(id);
  else if (!S.locked && it.status === "COMPLETED" && !it.output) startPolling(id);
}
function restoreForm(it) {
  const r = it.request; if (!r) return;
  const m = modelById(S.cat, r.model, r.engine); if (!m) return;
  if (m.family !== S.family) { S.family = m.family; renderFamilies($("families"), S.cat, S.family); }
  pickModel(m.id);
  if (m.tasks.includes(r.task)) pickTask(r.task, true);
  $("prompt").value = r.prompt || ""; $("negative").value = r.negative_prompt || "";
  $("seed").value = r.seed ?? "";
  if (m.sizes.some(([w, h]) => w === r.width && h === r.height)) { S.size = [r.width, r.height]; renderSizes($("size"), m, S.size); }
  if ((m.frames.choices || []).includes(r.frames)) { S.frames = r.frames; renderLengths($("length"), m, S.frames); }
  for (const key of m.knobs || []) {
    const short = key.slice(key.indexOf(".") + 1);
    if (isUpscaleKnob(key)) S.values[key] = String(r.upscale || 0);
    else if (r.options && short in r.options) S.values[key] = r.options[short];
  }
  renderKnobs($("knobs"), S.cat, m, S.values);
  markChip();
  refreshForm();
}
function renderAll() {
  renderHistory($("history"), S.items, S.current);
  $("hist-sub").textContent = S.items.length ? `${S.items.length} of the last 24 jobs, kept in this browser` : "";
  refreshInputs();
  renderClip(findItem(S.items, S.current));
}
function renderClip(it) {
  const o = it?.output;
  const expired = it ? isExpired(it) : false;
  const w = o?.width || it?.request?.width, h = o?.height || it?.request?.height;
  showClip($("screen"), $("video"), $("empty"), expired ? null : o, aspectOf(w, h));
  if (!it) $("empty").textContent = "Your clip plays here when the endpoint has uploaded it.";
  else if (expired) $("empty").textContent = "This clip's links expired (24 h). Generate it again from the form.";
  else if (!o) $("empty").textContent = it.status === "IN_QUEUE" ? "Waiting for a worker…" : isTerminal(it.status) ? (it.error || "No clip.") : `${it.progress?.stage || "starting"}${it.progress?.detail ? " · " + it.progress.detail : ""}`;
  $("summary").textContent = it ? summaryText(it) : "";
  $("clip-title").hidden = !it; ipTitle.render();
  const ph = clipPhase(it);
  $("fs-stages").textContent = ph ? [ph.label, ph.state === "failed" ? "" : ph.detail].filter(Boolean).join(" · ") : "";
  renderStages($("stages"), it ? { status: it.status, progress: it.progress, output: o, error: it.error, delayTime: it.delayTime, track: it.track, upscale: it.upscale ?? it.request?.upscale } : null);
  $("cancel").hidden = !it || isTerminal(it.status);
  const links = [];
  if (o?.video_url && !expired) {
    links.push(`<a href="${o.video_url}" download="${slug(it)}.mp4">Download MP4</a>`);
    if (o.audio_url) links.push(`<a href="${o.audio_url}" download="${slug(it)}.wav">Download WAV</a>`);
    links.push(`<a href="${o.video_url}" target="_blank" rel="noopener">Open in new tab</a>`);
  }
  $("links").innerHTML = links.join("");
  const hint = [];
  if (it?.delayTime != null && it.status !== "IN_QUEUE") hint.push(`queue ${fmt(it.delayTime / 1000)}`);
  if (it?.status === "IN_PROGRESS" && it.progress?.elapsed_s != null) hint.push(`${fmt(it.progress.elapsed_s)} elapsed`);
  if (o?.expires_at && !expired) hint.push(`links expire ${new Date(o.expires_at).toLocaleString()}`);
  $("clip-hint").textContent = hint.join(" · ");
  showJobError(it && isTerminal(it.status) && it.status !== "COMPLETED" ? (it.error || `Job ${it.status.toLowerCase().replace("_", " ")}.`) : "");
  $("job-cmd-row").hidden = !o?.command;
  $("job-cmd").textContent = o?.command || "";
}
function showJobError(m) { $("job-err").textContent = m; $("job-err").hidden = !m; }
function slug(it) { return (it?.title || it?.prompt || "clip").toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 40).replace(/-+$/, "") || "clip"; }

// ---- endpoint info -------------------------------------------------------------------------
const INFO_LABELS = { gpu: "GPU", driver: "Driver", image: "Image", catalog_version: "Catalog", versions: "Binaries", sidecars: "Resident sidecars", resident: "Resident sidecars", trees: "Trees", staged: "Staged", volume: "On the volume", vram_gib: "VRAM (GB)", free_vram_gib: "Free VRAM (GB)" };
function renderInfo(info, note) {
  const kv = $("info-kv");
  if (!info) { kv.innerHTML = ""; $("info-sub").textContent = note || ""; return; }
  const rows = [];
  for (const [k, v] of Object.entries(info)) {
    if (v == null || v === "") continue;
    let text;
    if (Array.isArray(v)) text = v.length ? v.map((x) => (typeof x === "object" ? JSON.stringify(x) : String(x))).join(", ") : "none";
    else if (typeof v === "object") text = Object.entries(v).map(([a, b]) => `${a}: ${typeof b === "object" ? JSON.stringify(b) : b}`).join(" · ");
    else text = String(v);
    rows.push(`<dt>${esc(INFO_LABELS[k] || k.replace(/_/g, " "))}</dt><dd>${esc(text)}</dd>`);
  }
  kv.innerHTML = rows.join("");
  $("info-sub").textContent = note || "";
}
async function refreshInfo() {
  if (S.locked) { lock(); return; }
  $("info-go").disabled = true; $("info-sub").textContent = "· asking a worker…";
  try {
    const info = await api.getInfo();
    api.store(INFO_KEY, JSON.stringify({ at: new Date().toISOString(), info }));
    renderInfo(info, `· ${new Date().toLocaleTimeString()}`);
  } catch (e) {
    if (e instanceof api.AuthError) lock("The studio token was refused.");
    else renderInfo(savedInfo()?.info, `· failed: ${e.message}`);
  }
  $("info-go").disabled = false;
}
function savedInfo() { try { return JSON.parse(api.store(INFO_KEY) || "null"); } catch { return null; } }

const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

async function copyText(text, button) {
  try { await navigator.clipboard.writeText(text); button.textContent = "Copied"; }
  catch { button.textContent = "Select and copy"; }
  setTimeout(() => { button.textContent = "Copy"; }, 1500);
}

// ---- boot -------------------------------------------------------------------------------------
async function boot() {
  try { S.cat = await api.getCatalog(); }
  catch (e) { setEngine("bad", `The catalog did not load: ${e.message}`); return; }
  const saved = loadForm();
  if (saved.prompt) $("prompt").value = saved.prompt; else $("prompt").value = EXAMPLES[0][1];
  if (saved.negative) $("negative").value = saved.negative;
  pickFamily(saved.family || families(S.cat)[0].id);
  renderHistory($("history"), S.items, S.current);
  renderInfo(savedInfo()?.info, savedInfo() ? `· ${new Date(savedInfo().at).toLocaleString()}` : "· not asked yet");
  renderStages($("stages"), null);
  for (const el of $("backends").querySelectorAll("[data-backend]")) el.setAttribute("aria-pressed", String(el.dataset.backend === S.backend));
  $("podbox").hidden = S.backend !== "pod";
  renderMode();
  $("queue-all").checked = S.queue.all;
  // Jobs the session already holds are known to the tracker before anything polls, so a reload announces nothing old.
  for (const it of S.items) T.update(clipPhase(it));
  renderActivity(); foldSummaries();
  if (S.locked) lock(); else { setEngine("wait", "Checking the endpoint…"); refreshHealth(); refreshQueue(); resumePolling(); if (S.backend === "pod") refreshPod(); }
  if (S.items[0]) openItem(S.items[0].id);
}

$("backends").onclick = (e) => { const b = e.target.closest("[data-backend]")?.dataset.backend; if (b && b !== S.backend) pickBackend(b); };
$("modes").onclick = (e) => { const m = e.target.closest("[data-mode]")?.dataset.mode; if (m && m !== S.mode) pickMode(m); };
$("live-steer").onclick = () => liveCommand("steer");
$("live-append").onclick = () => liveCommand("append");
$("live-pause").onclick = () => liveCommand("pause");
$("live-resume").onclick = () => liveCommand("resume");
$("live-reset").onclick = () => liveCommand("reset");
$("live-stop").onclick = stopLive;
$("story-start").onclick = startStory;
$("story-develop").onclick = developBible;
$("story-undo").onclick = undoBible;
$("story-synopsis-add").onclick = addSynopsisToPremise;
$("story-cast-import").onclick = importCastText;
$("story-bible").onclick = (e) => { const k = e.target.closest("[data-add]")?.dataset.add; if (k) addCard(k); };
for (const id of ["story-title", "story-premise", "story-genre", "story-tone", "story-style"]) $(id).addEventListener("input", () => { saveBible(); if (id === "story-premise") { renderBibleOut(); renderWriters(); } });
fillBibleForm();
$("story-steer").onclick = steerStory;
$("story-stop").onclick = stopStory;
$("story-direction").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); steerStory(); } });
$("seg-next").onclick = nextSegment;
$("seg-close").onclick = closeSegments;
$("pod-start").onclick = startPod;
$("pod-stop").onclick = stopPod;
$("pod-prewarm").checked = S.prewarm.on;
$("pod-prewarm").onchange = (e) => { S.prewarm.on = e.target.checked; api.store(PREWARM_KEY, S.prewarm.on ? "1" : "0"); schedulePrewarm(); };
$("session-list").onclick = (e) => { const b = e.target.closest("[data-do]"), id = e.target.closest("[data-session]")?.dataset.session; if (b && id) (b.dataset.do === "stop" ? stopSession : followSession)(id); };
$("pod-refresh").onclick = () => { refreshPod(); refreshSessions(); if (!podLive(S.pod) && S.podOptions) loadOffers(); };
for (const b of $("prov-tabs").children) b.onclick = () => {
  if (b.disabled || S.provider === b.dataset.p) return;
  S.provider = b.dataset.p;
  for (const x of $("prov-tabs").children) x.setAttribute("aria-selected", String(x === b));
  syncProvider(); loadOffers();
};
$("pod-volume").onchange = () => { if (S.offers.length) { $("offers").replaceChildren(...S.offers.map(offerButton)); if (S.picked && !offerUsable(S.picked)) S.picked = null; } syncPick(); };
$("pod-hours").onchange = syncPick;

$("families").onclick = (e) => { const f = e.target.closest("[data-family]")?.dataset.family; if (f) pickFamily(f); };
$("models").onclick = (e) => {
  const more = e.target.closest("[data-more]");
  if (more) { S.cardLimit = more.dataset.more === "all" ? 0 : CARD_LIMIT; renderModels($("models"), S.cat, S.family, S.model?.id, S.cardLimit, modelUnfit); return; }
  const m = e.target.closest("[data-model]")?.dataset.model; if (m && m !== S.model?.id) pickModel(m);
};
$("tasks").onclick = (e) => { const t = e.target.closest("[data-task]")?.dataset.task; if (t) pickTask(t); };
$("examples").onclick = (e) => { const p = e.target.closest("[data-prompt]")?.dataset.prompt; if (p) { $("prompt").value = p; markChip(); refreshForm(); $("prompt").focus(); } };
$("prompt").addEventListener("input", () => { markChip(); refreshForm(); });
$("negative").addEventListener("input", refreshForm);
$("prompt").addEventListener("keydown", (e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) generate(e); });
$("size").onchange = () => { S.size = $("size").value.split("x").map(Number); refreshForm(); };
$("length").onchange = () => { S.frames = Number($("length").value); refreshForm(); };
$("seed").oninput = refreshForm;
$("dice").onclick = () => { $("seed").value = Math.floor(Math.random() * 1e9); refreshForm(); };
$("knobs").addEventListener("input", onKnobInput);
$("knobs").addEventListener("change", onKnobInput);
$("reset").onclick = resetKnobs;
$("form").addEventListener("submit", generate);
$("copy").onclick = () => copyText($("cmd").textContent, $("copy"));
$("job-copy").onclick = () => copyText($("job-cmd").textContent, $("job-copy"));
$("cancel").onclick = cancel;
$("queue-refresh").onclick = () => { queueMsg(""); refreshQueue(); };
$("queue-clear").onclick = () => clearQueue(false);
$("queue-stop").onclick = () => clearQueue(true);
$("queue-all").onchange = (e) => { S.queue.all = e.target.checked; api.store(QUEUE_ALL_KEY, S.queue.all ? "1" : null); renderQueueNow(); };
$("queue").onclick = (e) => {
  const c = e.target.closest("[data-cancel]");
  if (c) { cancelQueued(c.dataset.cancel, c); return; }
  const row = e.target.closest("[data-job]");
  if (row && findItem(S.items, row.dataset.job)) reopen(row.dataset.job);
};
document.addEventListener("visibilitychange", () => { if (!document.hidden && !S.locked) refreshQueue(); });
$("unlock-go").onclick = unlock;
$("token").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); unlock(); } });
$("history").onclick = (e) => { const id = e.target.closest("[data-id]")?.dataset.id; if (id) reopen(id); };
$("info-go").onclick = refreshInfo;
$("inputs").addEventListener("click", (e) => {
  const rm = e.target.closest("[data-remove]");
  if (rm) { e.preventDefault(); removeInput(rm.dataset.remove, Number(rm.dataset.index)); return; }
  if (e.target.closest("select, input")) return;
  const zone = e.target.closest("[data-input]"); if (!zone) return;
  zone.querySelector("input[type=file]").click();
});
$("inputs").addEventListener("keydown", (e) => { if ((e.key === "Enter" || e.key === " ") && e.target.matches("[data-input]")) { e.preventDefault(); e.target.querySelector("input[type=file]").click(); } });
$("inputs").addEventListener("change", (e) => {
  const file = e.target.closest("[data-file-for]");
  if (file && file.files?.length) { addFiles(file.dataset.fileFor, [...file.files]); return; }
  const clip = e.target.closest("[data-clip-for]");
  if (clip && clip.value) useSessionClip(clip.dataset.clipFor, clip.value);
});
for (const ev of ["dragenter", "dragover"]) $("inputs").addEventListener(ev, (e) => { const z = e.target.closest("[data-input]"); if (z) { e.preventDefault(); z.classList.add("over"); } });
$("inputs").addEventListener("dragleave", (e) => { e.target.closest("[data-input]")?.classList.remove("over"); });
$("inputs").addEventListener("drop", (e) => { const z = e.target.closest("[data-input]"); if (!z) return; e.preventDefault(); z.classList.remove("over"); if (e.dataTransfer?.files?.length) addFiles(z.dataset.input, [...e.dataTransfer.files]); });
window.addEventListener("storage", (e) => { if (e.key === api.TOKEN_KEY && !e.newValue) lock(); });

// The header's chip and the status bar open what they name.
$("activity").onclick = () => layout.reveal("output");
$("sb-phase").onclick = () => layout.reveal("output");
$("sb-log").onclick = () => layout.reveal("log");
// The Log view's tools.
$("log-source").append(...SOURCES.map((x) => Object.assign(document.createElement("option"), { value: x, textContent: x })));
$("log-level").value = logUi.level; $("log-verbose").checked = logUi.verbose;
$("log-level").onchange = (e) => { logUi.level = e.target.value; api.store(LOG_LEVEL_KEY, logUi.level); renderLogNow(); };
$("log-source").onchange = (e) => { logUi.source = e.target.value; renderLogNow(); };
$("log-text").addEventListener("input", (e) => { logUi.text = e.target.value; renderLogNow(); });
$("log-verbose").onchange = (e) => { logUi.verbose = e.target.checked; api.store(LOG_VERBOSE_KEY, logUi.verbose ? "1" : null); if (logUi.verbose && logUi.level !== "debug") { logUi.level = "debug"; $("log-level").value = "debug"; api.store(LOG_LEVEL_KEY, "debug"); renderLogNow(); } };
$("log-copy").onclick = async () => { const b = $("log-copy"); try { await navigator.clipboard.writeText(toJsonl(filterEntries(log.entries(), logUi))); b.textContent = "Copied"; } catch { b.textContent = "Copy failed"; } setTimeout(() => { b.textContent = "Copy JSON lines"; }, 1500); };
$("log-save").onclick = () => {
  const url = URL.createObjectURL(new Blob([toJsonl(filterEntries(log.entries(), logUi)) + "\n"], { type: "application/x-ndjson" }));
  const a = Object.assign(document.createElement("a"), { href: url, download: `fastvideo-studio-log-${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl` });
  document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
};
$("log-clear").onclick = () => { log.clear(); logUi.open.clear(); logUi.unseen = { warn: 0, error: 0 }; renderLogNow(); renderLogChrome(); };
// A row left open stays open across the next render.
$("log").addEventListener("toggle", (e) => { const seq = Number(e.target.dataset?.seq); if (!seq) return; if (e.target.open) logUi.open.add(seq); else logUi.open.delete(seq); }, true);
window.addEventListener("pagehide", () => log.flush());
window.addEventListener("error", (e) => log.error("ui", "page.error", e.message || "script error", { file: e.filename, line: e.lineno }));
window.addEventListener("unhandledrejection", (e) => log.error("ui", "page.rejection", String(e.reason?.message || e.reason || "unhandled rejection")));

boot();
