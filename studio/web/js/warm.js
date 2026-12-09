// A model's warm-up on the pod (POST /api/pod/warm, then GET /api/pod/warm/<model>): the weights
// are fetched from R2 (`phase: downloading`, with the fetch's progress), staged onto the pod's disk
// (`staging`) and, for a fastvideo-rs model, loaded into fv-serve (`loading`). Downloading is a
// state the page shows and waits out: nothing says "starting" until the warm-up is ready.

const gb = (b, total) => `${(b / 1e9).toFixed(total >= 1e11 ? 0 : 1)} GB`;

// One line for the panel: "Downloading weights for h3-base: 12 of 130 GB, 0.81 GB/s, about 3 min left."
export function warmText(s) {
  if (!s || s.state !== "loading") return "";
  const d = s.download;
  if (s.phase === "downloading" && d) {
    const parts = [`${gb(d.bytes_done || 0, d.bytes)} of ${gb(d.bytes || 0, d.bytes)}`];
    if (d.files) parts.push(`${d.files_done || 0} of ${d.files} files`);
    if (d.rate_bps) parts.push(`${(d.rate_bps / 1e9).toFixed(2)} GB/s`);
    if (d.eta_s != null && d.eta_s > 0) parts.push(`about ${Math.max(1, Math.round(d.eta_s / 60))} min left`);
    return `Downloading weights${d.tree ? ` for ${d.tree}` : ""}: ${parts.join(", ")}.`;
  }
  if (s.phase === "downloading") return "Downloading weights from R2…";
  const detail = s.progress?.detail ? ` (${String(s.progress.detail).slice(0, 80)})` : "";
  if (s.phase === "staging") return `Staging weights onto the pod${detail}…`;
  return `Loading the model${detail}…`;
}

// The button's word for the phase.
export function warmLabel(s) {
  if (!s || s.state !== "loading") return "Starting…";
  if (s.phase === "downloading") return "Downloading weights…";
  if (s.phase === "staging") return "Staging weights…";
  return "Loading the model…";
}

// The pod summary's `health.download` (any R2 fetch the pod is running, warm-up or job).
export function podDownloadText(h) {
  const d = h?.download;
  if (!d || d.done) return "";
  const rate = d.rate_bps ? `, ${(d.rate_bps / 1e9).toFixed(2)} GB/s` : "";
  const eta = d.eta_s != null && d.eta_s > 0 ? `, about ${Math.max(1, Math.round(d.eta_s / 60))} min left` : "";
  return ` Downloading weights${d.tree ? ` for ${d.tree}` : ""}: ${gb(d.bytes_done || 0, d.bytes)} of ${gb(d.bytes || 0, d.bytes)}${rate}${eta}.`;
}
