// Warming the picked model ahead of the first job. A pod keeps one engine resident; loading it
// takes minutes the first time (staging the weights, then the engine's load), and that used to
// start only when the first clip, segment or story was asked for. The page now asks the pod to
// warm the picked model as soon as the pod is ready and whenever another model is picked, but
// never while anything is running: a warm-up replaces the resident engine.

// The engines a pod can warm (worker.js `warmable`).
export const WARM_ENGINES = ["fastvideo", "h3", "fastwan", "longlive", "ltx"];

// Why the page must not start a warm-up now, or "" when it may. `st`:
//   enabled, locked, backend, podReady, podId, model {id, engine, hidden?}, unfit,
//   busy (a clip is being submitted or followed), warming (a start is waiting on a warm-up),
//   prewarming (the model a background warm-up is on), activeJobs, stream, segment, story,
//   done (the "pod:model" last warmed this way).
export function prewarmBlock(st) {
  if (!st.enabled) return "off";
  if (st.locked) return "locked";
  if (st.backend !== "pod") return "not on a pod";
  if (!st.podReady) return "the pod is not ready";
  const m = st.model;
  if (!m || m.hidden || !WARM_ENGINES.includes(m.engine)) return "nothing to warm";
  if (st.unfit) return "the model does not fit this pod";
  if (st.done === prewarmKey(st.podId, m.id)) return "already warmed";
  if (st.prewarming) return "a warm-up is running";
  if (st.busy || st.warming) return "a start is under way";
  if (st.activeJobs > 0) return "jobs are queued or running";
  if (st.stream) return "a stream is live";
  if (st.segment) return "a segment is rendering";
  if (st.story) return "a story is running";
  return "";
}

export const prewarmKey = (podId, modelId) => `${podId || "pod"}:${modelId}`;

// A pod's refusal that means "busy, not now" (409: another model is working or warming), which
// the page takes quietly and tries again after.
export const isBusyRefusal = (err) => err?.status === 409;

// The models a new pod warms at boot (STUDIO_PREWARM): the picked one, when it can be warmed.
export function bootPrewarm(model, enabled = true) {
  return enabled && model && !model.hidden && WARM_ENGINES.includes(model.engine) ? [model.id] : [];
}
