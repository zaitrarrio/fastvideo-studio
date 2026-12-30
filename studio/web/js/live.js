// Live streams in the pod mode (docs/pod-mode.md phase 2): WHEP playback of
// the pod's Cloudflare Stream output, and the stream's state line.

export const LIVE_TERMINAL = new Set(["closed", "ended", "failed", "stopped"]);

let pc = null, resource = null;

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

export async function stopPlayer(video) {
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

// One line for the stream's state.
export function liveText(s) {
  if (!s) return "";
  const st = s.status || {}, ses = s.session || {};
  const parts = [`stream ${s.id}`, `${s.mode || "?"}`, st.state || "?", `output ${st.output_state || "?"}`];
  if (st.output_error) parts.push(`(${st.output_error})`);
  if (s.mode === "clip") parts.push(`${ses.playing ? "playing" : "idle"}, ${ses.generation_queued ?? "?"} generating, ${ses.playout_queued ?? "?"} queued, autoplay ${ses.autoplay ?? "?"}`);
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
export function commandFor(mode, action, data) {
  if (action === "steer") return mode === "clip" ? { type: "enqueue", data: data.seconds > 0 ? { prompt: data.prompt, seconds: data.seconds } : { prompt: data.prompt } } : { type: "set_prompt", data: { prompt: data.prompt } };
  if (action === "pause") return mode === "clip" ? { type: "set_autoplay", data: false } : { type: "set_paused", data: { paused: true } };
  if (action === "resume") return mode === "clip" ? { type: "set_autoplay", data: true } : { type: "set_paused", data: { paused: false } };
  if (action === "reset") return { type: "reset" };
  throw new Error(`no command ${action}`);
}
