// The queue panel: every job the studio started (GET /api/jobs: serverless from the Worker's index,
// the pod's from its serve), each with a Cancel while it is not finished, and Clear queue
// (DELETE /api/jobs; ?running=1 cancels the running jobs too).

export const ACTIVE = new Set(["IN_QUEUE", "IN_PROGRESS"]);
export const isActive = (j) => ACTIVE.has(j?.status);

export function jobStatusText(j) {
  switch (j.status) {
    case "IN_QUEUE": return j.position ? `queued #${j.position}` : "queued";
    case "IN_PROGRESS": return j.stage || "running";
    case "COMPLETED": return "done";
    case "FAILED": return "failed";
    case "CANCELLED": return "cancelled";
    case "TIMED_OUT": return "timed out";
    case "EXPIRED": return "expired";
    default: return String(j.status || "").toLowerCase();
  }
}

export function jobKind(j) {
  if (j.status === "COMPLETED") return "ok";
  if (isActive(j)) return "wait";
  return j.status === "EXPIRED" ? "" : "bad";
}

// "12 s", "4 min", "3 h", "2 d" ago.
export function ago(ms, now = Date.now()) {
  if (!ms) return "";
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.round(s / 60)} min`;
  if (s < 86400) return `${Math.round(s / 3600)} h`;
  return `${Math.round(s / 86400)} d`;
}

// The line under the heading: what is waiting where, and what RunPod counts beyond the studio's own.
export function queueSummary(r) {
  const jobs = r?.jobs || [];
  const queued = jobs.filter((j) => j.status === "IN_QUEUE").length;
  const running = jobs.filter((j) => j.status === "IN_PROGRESS").length;
  let t = `${queued} queued, ${running} running`;
  const ep = r?.endpoint;
  const mine = jobs.filter((j) => j.backend === "serverless" && j.status === "IN_QUEUE").length;
  if (ep && (ep.inQueue || 0) > mine) t += ` · the endpoint counts ${ep.inQueue} queued (${ep.inQueue - mine} not started here)`;
  return t;
}

// What a clear did, in a sentence.
export function clearSummary(r) {
  const parts = [];
  const s = r?.serverless, p = r?.pod;
  if (s?.error) parts.push(`serverless: ${s.error}`);
  else if (s) parts.push(`serverless: ${s.removed ?? 0} removed from the queue${s.stopped?.length ? `, ${s.stopped.length} running cancelled` : ""}`);
  if (p?.error) parts.push(`pod: ${p.error}`);
  else if (p) parts.push(`pod: ${p.cancelled?.length || 0} cancelled${p.stopped?.length ? `, ${p.stopped.length} running stopped` : ""}`);
  return parts.length ? parts.join(" · ") : "nothing to clear";
}

// Every id a clear ended, for the session list.
export const clearedIds = (r) => [...(r?.serverless?.stopped || []), ...(r?.pod?.cancelled || []), ...(r?.pod?.stopped || [])];

const esc = (t) => String(t ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

export function renderQueue(root, jobs, { showAll = false, now = Date.now(), labelOf = (j) => j.model || j.op || "job" } = {}) {
  const list = showAll ? jobs : jobs.filter(isActive);
  if (!list.length) {
    root.innerHTML = `<p class="hint">${jobs.length ? "Nothing queued or running." : "No jobs yet."}${!showAll && jobs.length ? " Tick <b>Show finished</b> for the last ones." : ""}</p>`;
    return;
  }
  root.innerHTML = list.map((j) => {
    const k = jobKind(j);
    return `<div class="item" data-job="${esc(j.id)}">
      <span class="dot ${k}"></span>
      <span class="st ${k}">${esc(jobStatusText(j))}</span>
      <span class="what"><span class="model">${esc(labelOf(j))}</span> <span class="tag">${esc(j.backend)}</span><span class="prompt" title="${esc(j.prompt)}">${esc(j.prompt || "—")}</span></span>
      <span class="age" title="${j.submitted ? esc(new Date(j.submitted).toLocaleString()) : ""}">${esc(ago(j.submitted, now))}</span>
      ${isActive(j) ? `<button type="button" class="ghost small" data-cancel="${esc(j.id)}">Cancel</button>` : `<span></span>`}
    </div>`;
  }).join("");
}
