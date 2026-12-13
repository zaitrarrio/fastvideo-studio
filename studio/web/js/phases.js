// Phase updates: what each running thing is doing now, as one record, and the transition between
// two phases as another. A phase:
//
//   { activity, id, source, key, label, detail, state }
//
//   activity  clip | warm | pod | stream | segment | story
//   key       the phase's name within the activity (a clip job's are the worker's stages)
//   state     active | done | failed | idle
//
// `createTracker` keeps the last phase of every activity and answers a transition when its key
// changes ({from, to, ms: how long `from` took}); the page logs each one (`phase.changed`, log.js)
// and shows the newest active phase in the header and the status bar. No DOM above `renderSteps`.
import { STAGE_LABEL, activeDetail, fmt } from "./player.js";
import { warmText } from "./warm.js";

const ACTIVITY = { clip: "Clip", warm: "Warm-up", pod: "Pod", stream: "Stream", segment: "Segment", story: "Story" };

// The steps of the activities that are not a clip job (its grid is player.js `stageList`).
export const WARM_STEPS = [["downloading", "Download weights"], ["staging", "Stage weights"], ["loading", "Load model"], ["ready", "Ready"]];
export const POD_STEPS = [["booting", "Boot"], ["tunnel", "Tunnel"], ["serve", "Serve"], ["ready", "Ready"]];
export const STREAM_STEPS = [["opening", "Open"], ["generating", "First frames"], ["publishing", "Live"], ["ended", "Ended"]];

function errText(e) {
  if (e == null) return "";
  if (typeof e === "string") return e;
  if (typeof e !== "object") return String(e);
  return String(e.message || e.error || e.detail || JSON.stringify(e));
}

// A clip job (a session item: {id, status, progress, output, error}).
export function clipPhase(it) {
  if (!it) return null;
  const base = { activity: "clip", id: it.id, source: "job" };
  const p = it.progress || {};
  switch (it.status) {
    case "IN_QUEUE": return { ...base, key: "queued", label: "Queue", detail: "waiting for a worker", state: "active" };
    case "IN_PROGRESS": {
      const key = p.stage in STAGE_LABEL ? p.stage : "staging";
      return { ...base, key, label: STAGE_LABEL[key], detail: activeDetail(key, p), state: "active" };
    }
    case "COMPLETED": return { ...base, key: "completed", label: "Done", detail: it.output?.timings?.total_s != null ? `${fmt(it.output.timings.total_s)} total` : "", state: "done" };
    case "FAILED": return { ...base, key: "failed", label: "Failed", detail: errText(it.error), state: "failed" };
    case "CANCELLED": return { ...base, key: "cancelled", label: "Cancelled", detail: "", state: "failed" };
    case "TIMED_OUT": return { ...base, key: "timed_out", label: "Timed out", detail: "", state: "failed" };
    default: return null;
  }
}

// A model's warm-up on the pod (GET /api/pod/warm/<model>).
export function warmPhase(model, s) {
  if (!s) return null;
  const base = { activity: "warm", id: model, source: "warm" };
  if (s.state === "ready") return { ...base, key: "ready", label: "Ready", detail: s.load_s ? `loaded in ${fmt(s.load_s)}` : "", state: "done" };
  if (s.state === "failed") return { ...base, key: "failed", label: "Failed", detail: errText(s.error), state: "failed" };
  if (s.state !== "loading") return null;
  const key = s.phase === "downloading" ? "downloading" : s.phase === "staging" ? "staging" : "loading";
  return { ...base, key, label: Object.fromEntries(WARM_STEPS)[key], detail: warmText(s), state: "active" };
}

// The pod (GET /api/pod's summary).
export function podPhase(p) {
  const base = { activity: "pod", id: p?.id || "", source: "pod" };
  if (!p || !p.state || p.state === "none") return { ...base, key: "none", label: "No pod", detail: "", state: "idle" };
  if (["gone", "terminated"].includes(p.state)) return { ...base, key: "stopped", label: "Stopped", detail: "", state: "done" };
  if (p.state === "running" && p.ready) return { ...base, key: "ready", label: "Ready", detail: p.health?.busy ? "running a job" : "idle", state: "done" };
  if (p.state === "running" && !p.url_known) return { ...base, key: "tunnel", label: "Tunnel", detail: p.status_msg ? String(p.status_msg).slice(0, 80) : "waiting for the tunnel", state: "active" };
  if (p.state === "running") return { ...base, key: "serve", label: "Serve", detail: p.health_error ? String(p.health_error).slice(0, 80) : "serve not answering yet", state: "active" };
  return { ...base, key: "booting", label: "Boot", detail: String(p.status_msg || p.error || p.state).slice(0, 80), state: "active" };
}

// A live stream (GET /api/streams/<id>).
export function streamPhase(s) {
  if (!s) return null;
  const st = s.status || {};
  const base = { activity: "stream", id: s.id, source: "stream" };
  if (st.output_state === "failed" || st.state === "failed") return { ...base, key: "failed", label: "Failed", detail: String(st.output_error || st.end_reason || ""), state: "failed" };
  if (["closed", "ended", "stopped"].includes(st.state) || st.output_state === "ended") return { ...base, key: "ended", label: "Ended", detail: String(st.end_reason || ""), state: "done" };
  if (st.output_state === "publishing") return { ...base, key: "publishing", label: "Live", detail: s.mode === "clip" ? "clip queue" : "", state: "active" };
  return { ...base, key: "generating", label: "First frames", detail: String(st.state || "starting"), state: "active" };
}

// One segment of a segment stream.
export function segmentPhase(it) {
  if (!it) return null;
  const state = it.status === "succeeded" ? "done" : it.status === "failed" ? "failed" : "active";
  return { activity: "segment", id: it.id, source: "segments", key: String(it.status || "queued"), label: `Segment #${it.index}`, detail: state === "failed" ? errText(it.error) : String(it.status || "queued"), state };
}

// A story (GET /api/story/<id>).
export function storyPhase(v) {
  if (!v) return null;
  const n = v.segments?.length || 0, ready = v.ready ?? (v.segments || []).filter((s) => s.status === "succeeded").length;
  const over = ["stopped", "ended"].includes(v.state);
  return { activity: "story", id: v.id, source: "story", key: String(v.state || "running"), label: over ? (v.state === "ended" ? "Ended" : "Stopped") : v.state === "paused" ? "Paused" : "Running", detail: `${n} segment${n === 1 ? "" : "s"}, ${ready} ready`, state: over ? "done" : "active" };
}

// The worker's stages strictly between two a clip job was seen in (`queued` → `denoising`: staging,
// loading, encoding, preparing): they happened between two polls. A finished job skipped the rest.
export function skippedStages(from, to) {
  const order = Object.keys(STAGE_LABEL);
  const i = order.indexOf(from), j = to === "completed" ? order.length : order.indexOf(to);
  return i < 0 || j < 0 || j - i < 2 ? [] : order.slice(i + 1, j);
}

const keyOf = (activity, id) => `${activity}:${id ?? ""}`;

export function createTracker(now = Date.now) {
  const acts = new Map(); // key → { phase, since, started, touched, timeline: [{key, label, at, ms?}] }
  return {
    // The transition `phase` makes, or null when the activity is still in the phase it was in.
    // An activity first seen already over (a finished job after a reload) is remembered, not announced.
    update(phase) {
      if (!phase) return null;
      const k = keyOf(phase.activity, phase.id), t = now(), a = acts.get(k);
      if (!a) {
        acts.set(k, { phase, since: t, started: t, touched: t, timeline: [{ key: phase.key, label: phase.label, at: t }] });
        if (phase.state !== "active") return null;
        return { activity: phase.activity, id: phase.id, source: phase.source, from: null, to: phase.key, label: phase.label, detail: phase.detail, state: phase.state, ms: 0, elapsed_ms: 0 };
      }
      const prev = a.phase;
      a.phase = phase;
      if (prev.key === phase.key) { if (prev.detail !== phase.detail) a.touched = t; return null; }
      const ms = t - a.since;
      a.timeline.at(-1).ms = ms;
      a.timeline.push({ key: phase.key, label: phase.label, at: t });
      a.since = t; a.touched = t;
      return { activity: phase.activity, id: phase.id, source: phase.source, from: prev.key, fromLabel: prev.label, to: phase.key, label: phase.label, detail: phase.detail, state: phase.state, ms, elapsed_ms: t - a.started };
    },
    // The active phase that changed last (the header's chip), or null when nothing is running.
    current() {
      let best = null;
      for (const a of acts.values()) if (a.phase.state === "active" && (!best || a.touched >= best.touched)) best = a;
      return best ? best.phase : null;
    },
    phase: (activity, id) => acts.get(keyOf(activity, id))?.phase || null,
    timeline: (activity, id) => (acts.get(keyOf(activity, id))?.timeline || []).map((x) => ({ ...x })),
    forget: (activity, id) => { acts.delete(keyOf(activity, id)); },
  };
}

const short = (t, n = 70) => { t = String(t || ""); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

// "Clip · Denoise · 3 / 8": the header's chip and the status bar.
export function phaseLine(p) {
  if (!p) return "Idle";
  return [ACTIVITY[p.activity] || p.activity, p.label, short(p.detail)].filter(Boolean).join(" · ");
}

// A transition as a sentence, for the log: "Clip j1: Queue → Stage weights after 2.00 s · h3-base".
export function transitionText(tr) {
  const who = `${ACTIVITY[tr.activity] || tr.activity}${tr.id ? ` ${tr.id}` : ""}`;
  const move = tr.from == null ? tr.label : `${tr.fromLabel || tr.from} → ${tr.label} after ${fmt(tr.ms / 1000)}`;
  return `${who}: ${move}${tr.detail ? ` · ${short(tr.detail, 120)}` : ""}`;
}

// A step list marked against the phase `key`: [{key, label, state: done | active | failed | todo, detail}].
// A key that is the list's last step marks every step done; a key not in the list (failed) marks
// the step `at` failed.
export function stepsFor(list, key, { at = null, detail = "" } = {}) {
  const idx = list.findIndex(([k]) => k === key);
  const failAt = idx < 0 && at != null ? list.findIndex(([k]) => k === at) : -1;
  const last = idx === list.length - 1;
  return list.map(([k, label], i) => {
    let state = "todo";
    if (idx >= 0) state = i < idx || last ? "done" : i === idx ? "active" : "todo";
    else if (failAt >= 0) state = i < failAt ? "done" : i === failAt ? "failed" : "todo";
    return { key: k, label, state, detail: (i === idx || i === failAt) ? detail : "" };
  });
}

const esc = (t) => String(t ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

// The steps as a row of chips (studio.css `.steps`), with a label before them.
export function stepsHtml(steps, title = "") {
  return `${title ? `<span class="label">${esc(title)}</span>` : ""}<ol class="steps">${steps.map((s) => `<li class="step ${s.state}"${s.detail ? ` title="${esc(s.detail)}"` : ""}><b>${esc(s.label)}</b>${s.state === "active" && s.detail ? `<span>${esc(short(s.detail, 48))}</span>` : ""}</li>`).join("")}</ol>`;
}
export function renderSteps(root, steps, title = "") { root.innerHTML = stepsHtml(steps, title); }
