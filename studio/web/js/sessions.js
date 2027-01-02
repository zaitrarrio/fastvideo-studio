// The pod's open sessions (GET /api/sessions): a live stream, a segment stream or a story. A pod runs
// one at a time; the page lists it, picks it up again after a reload, and stops it. No DOM here
// (tests/sessions.test.mjs).

export const KIND_LABEL = { live: "Live stream", segments: "Segments", story: "Story" };
export const kindLabel = (s) => KIND_LABEL[s?.kind] || "Session";

function age(started, now) {
  const m = Math.max(Math.floor((now / 1000 - started) / 60), 0);
  return m < 1 ? "just started" : m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

// "ltx25 · 3 segments · 12 min" for a session's row; `label` names a model id.
export function sessionLine(s, { now = Date.now(), label = (id) => id } = {}) {
  const n = s.segment_count;
  return [label(s.model), n != null ? `${n} segment${n === 1 ? "" : "s"}` : "", s.started_at ? age(s.started_at, now) : ""].filter(Boolean).join(" · ");
}
export const sessionTitle = (s) => String(s.title || s.prompt || s.id);

// The open session that keeps a new one out: any but the one this mode is already showing.
export const inTheWay = (sessions, ownId) => (sessions || []).find((s) => s.id !== ownId) || null;
export const stopFirst = (s) => `Stop the open ${kindLabel(s).toLowerCase().replace(/^segments$/, "segment stream")} first`;

// A segment stream as the page keeps it, from what the pod remembers of it; each segment is asked for again.
export function segFromSession(s) {
  const items = (s.segments || []).map((g) => ({
    id: g.id, index: g.index, status: "queued", prompt: g.prompt || "", reset: !!g.reset, video_url: null, duration_sec: g.planned_duration_sec ?? null,
  }));
  return { streamId: s.id, index: items.reduce((n, i) => Math.max(n, i.index + 1), 0), model: s.model, items, current: null, restarted: false };
}
