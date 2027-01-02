// A live WebRTC stream cannot be rewound: Cloudflare keeps no window of it for a WHEP viewer. This
// records the stream the page is playing in short, self-contained chunks (a MediaRecorder restarted every
// `chunkS` seconds, so each chunk is a whole file) and hands them to the clip player as clips, so a viewer can
// rewind into what has aired, and jump back to the live picture. Chunks stay in this tab's memory only (the
// newest `maxClips`; the oldest are dropped and their object URLs revoked).

const MIMES = ["video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus", "video/webm", "video/mp4"];

export function supported() {
  return typeof MediaRecorder !== "undefined" && MIMES.some((m) => MediaRecorder.isTypeSupported?.(m));
}

export function createLiveRecorder({ chunkS = 6, maxClips = 60, onClips } = {}) {
  let stream = null, rec = null, timer = 0, clips = [], n = 0, running = false;
  const mime = () => MIMES.find((m) => MediaRecorder.isTypeSupported?.(m)) || "";

  const emit = () => onClips?.(clips.slice());
  function add(parts, seconds, type) {
    if (!parts.length || seconds < 0.4) return;
    const blob = new Blob(parts, { type });
    n += 1;
    clips.push({ id: `r${n}`, url: URL.createObjectURL(blob), duration: seconds, index: n - 1, bytes: blob.size, recorded: true });
    while (clips.length > maxClips) URL.revokeObjectURL(clips.shift().url);
    emit();
  }

  function begin() {
    if (!running || !stream) return;
    const parts = [], t0 = performance.now(), type = mime();
    let r;
    try { r = new MediaRecorder(stream, type ? { mimeType: type } : undefined); }
    catch { running = false; return; }
    rec = r;
    r.ondataavailable = (e) => { if (e.data?.size) parts.push(e.data); };
    r.onstop = () => { add(parts, (performance.now() - t0) / 1000, r.mimeType || type || "video/webm"); if (running) begin(); };
    r.onerror = () => { running = false; };
    r.start();
    timer = setTimeout(() => { if (r.state === "recording") r.stop(); }, chunkS * 1000);
  }

  return {
    // Start recording `mediaStream` (the WHEP video's srcObject). `keep`: the same stream, connected
    // again, goes on with its recording; otherwise the old one is dropped.
    start(mediaStream, { keep = false } = {}) {
      if (keep) this.stop(); else this.clear();
      if (!supported() || !mediaStream) return false;
      stream = mediaStream; running = true; begin();
      return true;
    },
    // Stop; the chunk being recorded is kept. The clips stay for review.
    stop() {
      running = false; clearTimeout(timer);
      if (rec && rec.state === "recording") rec.stop();
      rec = null; stream = null;
    },
    clear() {
      this.stop();
      for (const c of clips) URL.revokeObjectURL(c.url);
      clips = []; emit();
    },
    clips: () => clips.slice(),
    get recording() { return running; },
  };
}
