// The page's event log: structured records in a ring, kept across a reload, with the Log view's
// rendering. One record per thing that happened:
//
//   { seq, ts, level, source, event, msg, ...fields }
//
//   level   debug | info | warn | error
//   source  api | job | pod | warm | stream | segments | story | queue | ui
//   event   a dotted name (`job.submitted`, `phase.changed`, `request.failed`)
//   msg     the same thing as a sentence
//
// No DOM above `renderLog`, so tests/log.test.mjs holds the store, the filters and the formats. The
// Worker's request log (studio/log.js) uses `redact` from here: one rule for what never gets written.

export const LEVELS = ["debug", "info", "warn", "error"];
export const SOURCES = ["api", "job", "pod", "warm", "stream", "segments", "story", "queue", "ui"];
const RANK = Object.fromEntries(LEVELS.map((l, i) => [l, i]));
const OWN = new Set(["seq", "ts", "level", "source", "event", "msg"]);
const SECRET = /token|secret|password|authorization|api[_-]?key|^key$|signature|cookie/i;
const MAX_TEXT = 400;

// A copy safe to write down: secret-looking keys are masked, long strings cut, undefined dropped.
export function redact(fields, depth = 0) {
  const out = {};
  for (const [k, v] of Object.entries(fields || {})) {
    if (v === undefined) continue;
    if (SECRET.test(k)) { out[k] = "[redacted]"; continue; }
    if (typeof v === "string") out[k] = v.length > MAX_TEXT ? `${v.slice(0, MAX_TEXT)}…` : v;
    else if (v && typeof v === "object" && !Array.isArray(v)) out[k] = depth < 3 ? redact(v, depth + 1) : "[object]";
    else if (Array.isArray(v)) out[k] = v.slice(0, 20).map((x) => (x && typeof x === "object" ? (depth < 3 ? redact(x, depth + 1) : "[object]") : typeof x === "string" && x.length > MAX_TEXT ? `${x.slice(0, MAX_TEXT)}…` : x));
    else out[k] = v;
  }
  return out;
}

// `store`: { get(key) → string | null, set(key, string) }, e.g. localStorage behind try / catch.
export function createLog({ max = 400, now = Date.now, store = null, key = "studio.log" } = {}) {
  let entries = [], seq = 0;
  const subs = new Set();
  if (store) {
    try {
      const saved = JSON.parse(store.get(key) || "[]");
      if (Array.isArray(saved)) entries = saved.filter((e) => e && typeof e === "object" && Number.isFinite(e.seq) && e.level in RANK).slice(-max);
      seq = entries.reduce((a, e) => Math.max(a, e.seq), 0);
    } catch { entries = []; }
  }
  let saveTimer = 0;
  const save = () => { if (store) { try { store.set(key, JSON.stringify(entries)); } catch { /* a full store loses the log, not the page */ } } };
  // Writes are batched off the hot path where there is a timer; tests (no store, or a sync one) see them at once.
  const scheduleSave = () => {
    if (!store) return;
    if (store.defer && typeof setTimeout === "function") { clearTimeout(saveTimer); saveTimer = setTimeout(save, 400); }
    else save();
  };
  function add(level, source, event, msg, fields) {
    const e = { seq: ++seq, ts: new Date(now()).toISOString(), level: level in RANK ? level : "info", source: String(source), event: String(event), msg: String(msg ?? "") };
    for (const [k, v] of Object.entries(redact(fields))) if (!OWN.has(k)) e[k] = v;
    entries.push(e);
    if (entries.length > max) entries = entries.slice(-max);
    scheduleSave();
    for (const fn of subs) { try { fn(e); } catch { /* a view's error is not the log's */ } }
    return e;
  }
  return {
    add,
    debug: (s, ev, m, f) => add("debug", s, ev, m, f),
    info: (s, ev, m, f) => add("info", s, ev, m, f),
    warn: (s, ev, m, f) => add("warn", s, ev, m, f),
    error: (s, ev, m, f) => add("error", s, ev, m, f),
    entries: () => entries.slice(),
    last: () => entries.at(-1) || null,
    counts: () => entries.reduce((a, e) => { a[e.level] += 1; return a; }, { debug: 0, info: 0, warn: 0, error: 0 }),
    clear: () => { entries = []; save(); for (const fn of subs) { try { fn(null); } catch { /* as above */ } } },
    subscribe: (fn) => { subs.add(fn); return () => subs.delete(fn); },
    flush: save,
  };
}

// `level` is a floor (warn shows warn and error); `text` is words, each found somewhere in the record.
export function filterEntries(entries, { level = "debug", source = "", text = "" } = {}) {
  const floor = RANK[level] ?? 0;
  const words = String(text || "").toLowerCase().split(/\s+/).filter(Boolean);
  return entries.filter((e) => {
    if ((RANK[e.level] ?? 0) < floor) return false;
    if (source && e.source !== source) return false;
    if (!words.length) return true;
    const hay = JSON.stringify(e).toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

// `HH:MM:SS.mmm` of a record: UTC unless `local`.
export function timeOf(e, local = false) {
  if (!local) return String(e.ts).slice(11, 23);
  const d = new Date(e.ts);
  const p = (n, w = 2) => String(n).padStart(w, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

// One fixed-width line: "10:00:00.250 info  job    phase.changed  Denoise 3 / 8".
export function formatLine(e, { local = false } = {}) {
  return `${timeOf(e, local)} ${e.level.padEnd(5)} ${e.source.padEnd(6)} ${e.event}  ${e.msg}`;
}

export const toJsonl = (entries) => entries.map((e) => JSON.stringify(e)).join("\n");

// The fields of a record beyond its own keys, for the expanded row.
export function extraFields(e) {
  const out = {};
  for (const [k, v] of Object.entries(e)) if (!OWN.has(k)) out[k] = v;
  return out;
}

const esc = (t) => String(t ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

// The Log view's rows, newest first: a row opens to its fields. `open` is the set of sequence
// numbers left open, so a re-render keeps them.
export function renderLog(root, entries, { filter = {}, limit = 250, open = new Set() } = {}) {
  const list = filterEntries(entries, filter);
  if (!list.length) {
    root.innerHTML = `<p class="hint">${entries.length ? "Nothing matches these filters." : "Nothing logged yet. Requests, job phases, pod and stream changes land here as they happen."}</p>`;
    return 0;
  }
  root.innerHTML = list.slice(-limit).reverse().map((e) => {
    const extra = extraFields(e);
    const has = Object.keys(extra).length > 0;
    const head = `<span class="t" title="${esc(e.ts)}">${esc(timeOf(e, true))}</span><span class="lv ${e.level}">${e.level}</span><span class="src">${esc(e.source)}</span><span class="ev">${esc(e.event)}</span><span class="m">${esc(e.msg)}</span>`;
    if (!has) return `<div class="logrow lv-${e.level}" data-seq="${e.seq}">${head}</div>`;
    return `<details class="logrow lv-${e.level}" data-seq="${e.seq}"${open.has(e.seq) ? " open" : ""}><summary>${head}</summary><pre class="cmd">${esc(JSON.stringify(extra, null, 2))}</pre></details>`;
  }).join("");
  return list.length;
}
