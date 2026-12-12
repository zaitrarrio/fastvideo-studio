// The catalog (catalog/catalog.json through GET /api/catalog) and the small
// lookups the form needs. Pure: no DOM.

export const FAMILY_ORDER = ["h3", "fastwan", "longlive", "ltx-rs", "ltx", "wan", "fv-h3"];

export function families(cat) {
  const list = [...cat.families];
  list.sort((a, b) => FAMILY_ORDER.indexOf(a.id) - FAMILY_ORDER.indexOf(b.id));
  return list;
}

export function familyById(cat, id) {
  return cat.families.find((f) => f.id === id) || null;
}

// The family's models in catalog order, hidden ones left out, the
// recommended one first.
export function modelsForFamily(cat, familyId) {
  const list = cat.models.filter((m) => m.family === familyId && !m.hidden);
  return [...list.filter((m) => m.recommended), ...list.filter((m) => !m.recommended)];
}

export function modelById(cat, id, engine) {
  return cat.models.find((m) => m.id === id && (!engine || m.engine === engine)) || null;
}

export function defaultModel(cat, familyId) {
  const fam = familyById(cat, familyId);
  const list = modelsForFamily(cat, familyId);
  return (fam && list.find((m) => m.id === fam.default_model)) || list[0] || null;
}

// Which pod modes a model can run. A live stream runs on fastvideo-rs's fv-serve (every
// fastvideo model streams: causal ones as a rollout, the others as clips). Segments and a story
// chain: an h3-engine model through the pod's H3 chain (text to video, then first-frame to video on
// the last frame), a fastvideo model through fv-serve's segment session, which takes only a causal
// model or a clip model that does image to video (fastvideo-rs `SegPath::of`; any other model gets
// 400 "can neither stream causally nor build image-anchored clips"). `causal` marks the catalog's
// SF-Wan rollouts, the only causal recipe there.
export function liveOk(m) {
  return !!m && m.engine === "fastvideo";
}

export function segmentsOk(m) {
  if (!m || m.hidden || m.cli_only) return false;
  const t = m.tasks || [];
  if (m.engine === "h3") return t.includes("t2v") && t.includes("fl2v");
  if (m.engine === "fastvideo") return t.includes("t2v") && (!!m.causal || t.includes("i2v"));
  return false;
}

// A story renders its segments the same way, so it takes the same models.
export const storyOk = segmentsOk;

// Why `m` cannot run in `mode` ("live" | "segments" | "story"), or null.
export function unfitReason(m, mode) {
  if (!m) return null;
  if (mode === "live") return liveOk(m) ? null : "streams run on fastvideo-rs";
  if (segmentsOk(m)) return null;
  if (m.hidden || m.cli_only) return "command line only";
  if (m.engine === "fastvideo") return (m.tasks || []).includes("t2v") ? "not causal and no image-to-video task" : "no text-to-video task";
  if (m.engine !== "h3") return "fastvideo-rs or H3 models only";
  return "no first-frame task";
}

export function taskLabel(cat, task) {
  return cat.tasks[task]?.label || task;
}

export function taskSpec(cat, task) {
  return cat.tasks[task] || { label: task, inputs: [] };
}

export function knobDef(cat, key) {
  return cat.knobs[key] || null;
}

// A knob's short name as the job's `options` carries it: "h3.weights" → "weights".
export function knobName(key) {
  const i = key.indexOf(".");
  return i < 0 ? key : key.slice(i + 1);
}

export function engineLabel(cat, engine) {
  return cat.engines[engine]?.label || engine;
}

export function inlineLimit(cat) {
  return cat.upload_limits?.inline_b64_bytes ?? 6 * 1024 * 1024;
}

export function uploadLimit(cat) {
  return cat.upload_limits?.r2_upload_bytes ?? 512 * 1024 * 1024;
}
