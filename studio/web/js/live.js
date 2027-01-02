// Live streams in the pod mode (docs/pod-mode.md phase 2): WHEP playback of
// the pod's Cloudflare Stream output, and the stream's state line.

export const LIVE_TERMINAL = new Set(["closed", "ended", "failed", "stopped"]);

let pc = null, resource = null, watch = 0;

// Play a WHEP URL into `video`: offer recvonly video + audio, POST the SDP,
// set the answer; the Location header is the resource to DELETE on stop.
export async function playWhep(video, url) {
  await stopPlayer(video);
  pc = new RTCPeerConnection({ iceServers: [{ urls: "stun:stun.cloudflare.com:3478" }] });
  pc.addTransceiver("video", { direction: "recvonly" });
  pc.addTransceiver("audio", { direction: "recvonly" });
  pc.ontrack = (ev) => { video.srcObject = ev.streams[0]; video.play?.().catch(() => {}); };
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  await new Promise((res) => {
    if (pc.iceGatheringState === "complete") return res();
    const t = setTimeout(res, 2000);
    pc.onicegatheringstatechange = () => { if (pc.iceGatheringState === "complete") { clearTimeout(t); res(); } };
  });
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/sdp" }, body: pc.localDescription.sdp });
  if (!r.ok) throw new Error(`WHEP answered ${r.status}`);
  const loc = r.headers.get("location");
  resource = loc ? new URL(loc, url).href : null;
  await pc.setRemoteDescription({ type: "answer", sdp: await r.text() });
}

// Whether a WHEP connection has died: `seen` is what the last look kept ({bytes, at}), `now` ms. A
// connection that carries no video for STALL_MS is dead, one that never carried any too: Cloudflare can
// accept a viewer before the broadcast's first frame and then send nothing.
export const STALL_MS = 12_000;
export function whepStalled(seen, bytes, now) {
  if (bytes > seen.bytes) { seen.bytes = bytes; seen.at = now; }
  return now - seen.at >= STALL_MS;
}

// Calls `onLost(why)` once when the connection being played fails or goes silent.
export function watchWhep(onLost) {
  clearInterval(watch);
  const mine = pc, seen = { bytes: 0, at: Date.now() };
  if (!mine?.getStats) return;
  const lost = (why) => { clearInterval(watch); if (pc === mine) onLost(why); };
  watch = setInterval(async () => {
    if (pc !== mine) return clearInterval(watch);
    if (["failed", "closed"].includes(mine.connectionState)) return lost("the connection failed");
    let bytes = 0;
    try { (await mine.getStats()).forEach((r) => { if (r.type === "inbound-rtp" && r.kind === "video") bytes += r.bytesReceived || 0; }); } catch { return; }
    if (pc === mine && whepStalled(seen, bytes, Date.now())) lost("no video is arriving");
  }, 2000);
}

export async function stopPlayer(video) {
  clearInterval(watch);
  if (resource) { try { await fetch(resource, { method: "DELETE" }); } catch {} resource = null; }
  if (pc) { pc.close(); pc = null; }
  if (video) video.srcObject = null;
}

export function playing() { return !!pc; }

// Why the engine refused or failed the stream's newest clip, "" when it did not. fv-serve reports it
// only among the stream's events: the stream itself stays "starting".
export function clipFailure(s) {
  const evs = (s?.events || []).filter((e) => e.type === "clip_failed" || e.type === "clip_generated");
  const last = evs[evs.length - 1];
  return last?.type === "clip_failed" ? String(last.data?.reason || "the clip failed") : "";
}

// A clip stream that will never show a picture: its clips failed before the first frame and none is
// left to build or play. fv-serve would wait out its first-frame timeout (300 s) in silence.
export function liveDead(s) {
  const st = s?.status || {}, ses = s?.session;
  return s?.mode === "clip" && !!ses && !!clipFailure(s) && st.first_frame_ms == null && st.output_state !== "publishing"
    && !ses.playing && !ses.clips_played && !ses.generation_queued && !ses.playout_queued;
}

// The world a live stream starts from: {upsample, style?, entities?} or {error}. `cards` are the
// Story bible's, used when `cast` is on; without the writer nothing would read them.
export function worldOf({ writer, style, cast, cards }, castFrom) {
  if (!writer) return { upsample: false };
  const out = { upsample: true };
  if (String(style || "").trim()) out.style = String(style).trim();
  if (cast) {
    const r = castFrom(cards);
    if (r.error) return { error: r.error };
    if (r.entities.length) out.entities = r.entities.slice(0, 4);
  }
  return out;
}

// The segments as the writer wrote them, oldest first: {key, title, prompt, fallback}.
export function beats(s) {
  return (s?.segments || []).map((g, i) => ({
    key: `${g.segment_index ?? "f"}-${g.chunk_index ?? g.first_block ?? i}`,
    title: `${g.segment_index != null ? `#${g.segment_index} ` : ""}${g.summary || (g.fallback ? "as you wrote it" : "")}`.trim(),
    prompt: String(g.prompt || ""),
    fallback: !!g.fallback,
    error: g.error ? String(g.error) : "",
  }));
}

// One line for the stream's state.
export function liveText(s) {
  if (!s) return "";
  const st = s.status || {}, ses = s.session || {};
  const parts = [`stream ${s.id}`, `${s.mode || "?"}`, st.state || "?", `output ${st.output_state || "?"}`];
  if (st.output_error) parts.push(`(${st.output_error})`);
  if (s.mode === "director") {
    if (s.chunk?.chunk_index != null) parts.push(`chunk ${s.chunk.chunk_index}`);
    if (s.writer) parts.push(s.writer === "hosted" ? "written by Claude" : "written on the pod");
    if (s.writer_error) parts.push(`the prompt writer did not start, your prompts are used as written: ${s.writer_error}`);
    if (s.note) parts.push(s.note);
  } else if (s.mode === "clip") parts.push(`${ses.playing ? "playing" : "idle"}, ${ses.generation_queued ?? "?"} generating, ${ses.playout_queued ?? "?"} queued, autoplay ${ses.autoplay ?? "?"}`);
  else if (ses.prompt) parts.push(`prompt: ${String(ses.prompt).slice(0, 60)}`);
  const why = clipFailure(s);
  if (why && !st.output_error) parts.push(`last clip failed: ${why}`);
  if (st.end_reason) parts.push(st.end_reason);
  return parts.join(" · ");
}

export function isLiveTerminal(s) {
  const st = s?.status || {};
  return LIVE_TERMINAL.has(st.state) || st.output_state === "failed" || st.output_state === "ended";
}

// The commands by mode: clip streams enqueue clips and toggle autoplay,
// causal ones switch the prompt at the next block and pause the rollout.
// A director stream (the writer, docs/pod-mode.md) goes there now or appends the beat; it does not pause.
export function commandFor(mode, action, data) {
  if (mode === "director") {
    if (action === "steer") return { type: "set_prompt", data: { prompt: data.prompt } };
    if (action === "append") return { type: "append", data: { prompt: data.prompt } };
    throw new Error(`no command ${action}`);
  }
  if (action === "steer") return mode === "clip" ? { type: "enqueue", data: data.seconds > 0 ? { prompt: data.prompt, seconds: data.seconds } : { prompt: data.prompt } } : { type: "set_prompt", data: { prompt: data.prompt } };
  if (action === "pause") return mode === "clip" ? { type: "set_autoplay", data: false } : { type: "set_paused", data: { paused: true } };
  if (action === "resume") return mode === "clip" ? { type: "set_autoplay", data: true } : { type: "set_paused", data: { paused: false } };
  if (action === "reset") return { type: "reset" };
  throw new Error(`no command ${action}`);
}
