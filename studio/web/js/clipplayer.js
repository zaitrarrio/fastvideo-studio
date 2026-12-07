// The player for streams that are still being made (segments, stories, the recorded live stream):
// the clips play back to back as one continuous video as they arrive, the scrubber spans every clip
// made so far (drag back to rewind to any of them), and "Live" jumps to the newest. The rules are
// timeline.js's; this file draws them and drives two <video> elements (the next clip loads into the
// hidden one, so a clip boundary does not stall).
import { buildTimeline, initial, reduce, timeOf, locate, liveBadge, fmtTime, STEP_S } from "./timeline.js";

const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

// root: an empty element. opts.onClip(clip, index) when the clip on screen changes; opts.onPlayed(count)
// when a clip has played to its end (the pod's `ack`); opts.muted: start muted (a live recording).
export function createClipPlayer(root, opts = {}) {
  root.classList.add("cp");
  root.tabIndex = 0;
  root.innerHTML = `
    <div class="cp-screen">
      <video class="cp-a" playsinline ${opts.muted ? "muted" : ""}></video>
      <video class="cp-b" playsinline ${opts.muted ? "muted" : ""} hidden></video>
      <div class="cp-over" hidden></div>
    </div>
    <div class="cp-bar">
      <button type="button" class="cp-prev" title="Previous clip (Shift+←)" aria-label="Previous clip">⏮</button>
      <button type="button" class="cp-play" title="Play / pause (Space)" aria-label="Play">▶</button>
      <button type="button" class="cp-next" title="Next clip (Shift+→)" aria-label="Next clip">⏭</button>
      <div class="cp-track"><input class="cp-seek" type="range" min="0" max="0" step="0.05" value="0" aria-label="Position in everything made so far"><div class="cp-ticks" aria-hidden="true"></div></div>
      <span class="cp-time" aria-live="off">0:00 / 0:00</span>
      <button type="button" class="cp-live" title="Jump to the newest clip (End)">LIVE</button>
      <button type="button" class="cp-fs" title="Full screen" aria-label="Full screen">⛶</button>
    </div>`;
  const q = (s) => root.querySelector(s);
  const vids = [q(".cp-a"), q(".cp-b")];
  const [bPlay, bPrev, bNext, bLive, bFs] = [q(".cp-play"), q(".cp-prev"), q(".cp-next"), q(".cp-live"), q(".cp-fs")];
  const seek = q(".cp-seek"), ticks = q(".cp-ticks"), timeEl = q(".cp-time"), over = q(".cp-over");

  let clips = [], measured = {}, tl = buildTimeline([]), st = initial();
  let wantPlay = true, dragging = false, shown = vids[0], destroyed = false, lastClipId = null, fixing = false;
  const hiddenVideo = () => (shown === vids[0] ? vids[1] : vids[0]);
  const clipOf = (v) => tl.clips.findIndex((c) => c.id === v.dataset.id);

  function message(text) { over.hidden = !text; over.textContent = text || ""; }

  function draw() {
    const t = st.i >= 0 ? timeOf(tl, st.i, st.offset) : 0;
    seek.max = String(tl.total);
    if (!dragging) seek.value = String(t);
    timeEl.textContent = `${fmtTime(dragging ? Number(seek.value) : t)} / ${fmtTime(tl.total)}`;
    bPlay.textContent = wantPlay && !shown.paused ? "⏸" : "▶";
    bPlay.setAttribute("aria-label", wantPlay && !shown.paused ? "Pause" : "Play");
    bPrev.disabled = st.i <= 0;
    bNext.disabled = st.i < 0 || st.i >= tl.clips.length - 1;
    const b = liveBadge(st, tl);
    bLive.hidden = b.kind === "none";
    bLive.className = `cp-live ${b.kind}`;
    bLive.textContent = b.kind === "live" ? "● LIVE" : b.kind === "end" ? "End" : `⏩ ${b.label} · go live`;
    // With a host that owns the live picture (opts.onGoLive), "go live" is always available: it leaves the recording.
    bLive.disabled = !opts.onGoLive && (b.kind === "live" || b.kind === "end");
    if (opts.onGoLive && st.live) bLive.textContent = "● go live";
    // Clip boundaries on the scrubber.
    const marks = tl.clips.slice(1).map((c) => `<i style="left:${(100 * c.start) / (tl.total || 1)}%"></i>`).join("");
    if (ticks.dataset.marks !== marks) { ticks.innerHTML = marks; ticks.dataset.marks = marks; }
    message(st.waiting && st.live ? "Waiting for the next clip…" : "");
  }

  function load(v, i) {
    const c = tl.clips[i];
    if (!c) return false;
    if (v.dataset.id !== c.id) { v.dataset.id = c.id; v.src = c.url; v.preload = "auto"; v.load?.(); }
    return true;
  }

  // A webm a MediaRecorder wrote has no length (duration Infinity) and cannot be seeked until it is known: seek
  // far past the end once, which makes the browser read it through; then it is a normal file.
  function ensureSeekable(v) {
    if (Number.isFinite(v.duration) || v.readyState < 1) return Promise.resolve();
    fixing = true;
    return new Promise((res) => {
      const done = () => { clearTimeout(t); v.removeEventListener("durationchange", onDur); setTimeout(() => { fixing = false; }, 50); res(); };
      const onDur = () => { if (Number.isFinite(v.duration)) { try { v.currentTime = 0; } catch { /* ignore */ } done(); } };
      const t = setTimeout(done, 2500);
      v.addEventListener("durationchange", onDur);
      try { v.currentTime = 1e7; } catch { done(); }
    });
  }

  function startClip(i, offset) {
    const c = tl.clips[i];
    if (!c) return;
    const other = hiddenVideo();
    let v = shown;
    if (other.dataset.id === c.id && other.readyState >= 2) { v = other; } // loaded ahead: no stall
    else if (shown.dataset.id !== c.id) load(shown, i);
    if (v !== shown) { v.hidden = false; shown.hidden = true; shown.pause?.(); shown = v; }
    const target = shown;
    const go = async () => {
      await ensureSeekable(target);
      if (target !== shown) return; // another clip was asked for meanwhile
      try { target.currentTime = offset || 0; } catch { /* not seekable yet */ }
      if (wantPlay) target.play?.().catch(() => message("Press play"));
    };
    if (shown.readyState >= 1) go(); else shown.addEventListener("loadedmetadata", go, { once: true });
    if (c.id !== lastClipId) { lastClipId = c.id; opts.onClip?.(c, i); }
  }

  function apply(r) {
    st = r.state;
    if (r.play) startClip(r.play.i, r.play.offset);
    if (r.preload !== undefined) load(hiddenVideo(), r.preload);
    draw();
    // The viewer caught up with the newest clip made: a recording hands over to the live picture.
    if (st.waiting && st.live && opts.onCaughtUp) opts.onCaughtUp();
  }
  const send = (ev) => apply(reduce(st, ev, tl));

  function rebuild() {
    tl = buildTimeline(clips, measured);
    send({ type: "clips" });
  }

  for (const v of vids) {
    v.addEventListener("ended", () => {
      if (v !== shown || fixing) return; // the seek past the end that makes a recording seekable ends it, too
      const i = clipOf(v);
      opts.onPlayed?.(i + 1);
      send({ type: "ended", i });
    });
    v.addEventListener("timeupdate", () => {
      if (v !== shown) return;
      const i = clipOf(v);
      if (i >= 0 && i === st.i) { st = { ...st, offset: v.currentTime }; draw(); }
    });
    v.addEventListener("loadedmetadata", () => {
      // The file's own length is the truth (a pod's `duration_sec` is a plan): refine the timeline.
      const c = tl.clips[clipOf(v)], d = v.duration;
      if (c && Number.isFinite(d) && d > 0 && Math.abs(measured[c.id] ?? c.duration) > 0 && Math.abs((measured[c.id] ?? c.duration) - d) > 0.05) {
        measured[c.id] = d;
        rebuild();
      } else if (c && Number.isFinite(d) && d > 0 && measured[c.id] == null) {
        measured[c.id] = d;
      }
    });
    v.addEventListener("play", draw);
    v.addEventListener("pause", draw);
  }

  seek.addEventListener("input", () => { dragging = true; draw(); });
  seek.addEventListener("change", () => { dragging = false; send({ type: "seek", t: Number(seek.value) }); });
  bPlay.onclick = () => {
    if (st.waiting && !st.live && st.i >= 0) { wantPlay = true; return send({ type: "clip", i: st.i }); }
    wantPlay = shown.paused;
    if (wantPlay) shown.play?.().catch(() => message("Press play")); else shown.pause?.();
    message(""); draw();
  };
  bPrev.onclick = () => send({ type: "clip", i: st.offset > 2 ? st.i : st.i - 1 });
  bNext.onclick = () => send({ type: "clip", i: st.i + 1 });
  bLive.onclick = () => { wantPlay = true; if (opts.onGoLive) opts.onGoLive(); else send({ type: "live" }); };
  bFs.onclick = () => (document.fullscreenElement ? document.exitFullscreen() : root.requestFullscreen?.());
  root.addEventListener("keydown", (e) => {
    if (e.target === seek && (e.key === "ArrowLeft" || e.key === "ArrowRight")) return; // the slider moves itself
    const now = st.i >= 0 ? timeOf(tl, st.i, st.offset) : 0;
    if (e.key === " ") { e.preventDefault(); bPlay.click(); }
    else if (e.key === "ArrowLeft") { e.preventDefault(); e.shiftKey ? bPrev.click() : send({ type: "seek", t: now - STEP_S }); }
    else if (e.key === "ArrowRight") { e.preventDefault(); e.shiftKey ? bNext.click() : send({ type: "seek", t: now + STEP_S }); }
    else if (e.key === "End" || e.key === "l") { e.preventDefault(); bLive.click(); }
    else if (e.key === "Home") { e.preventDefault(); send({ type: "seek", t: 0 }); }
  });
  over.onclick = () => { wantPlay = true; message(""); shown.play?.().catch(() => message("Press play")); };

  draw();
  return {
    // The clips made so far, in order: [{id, url, duration?}]. Call it again whenever a clip is added.
    setClips(next, { live = true } = {}) {
      clips = next.map((c) => ({ id: String(c.id), url: c.url, duration: c.duration, index: c.index }));
      st = { ...st, live };
      rebuild();
    },
    setLive(live) { send({ type: "live-flag", live }); },
    state: () => ({ ...st, total: tl.total, clips: tl.clips.length, paused: shown.paused }),
    timeline: () => tl,
    seekTo: (t) => send({ type: "seek", t }),
    goLive: () => send({ type: "live" }),
    // Drop everything (the stream ended and was closed).
    reset() {
      clips = []; measured = {}; tl = buildTimeline([]); st = initial(); lastClipId = null;
      for (const v of vids) { v.pause?.(); v.removeAttribute("src"); delete v.dataset.id; v.load?.(); }
      draw();
    },
    destroy() { destroyed = true; this.reset(); root.innerHTML = ""; root.classList.remove("cp"); },
    get destroyed() { return destroyed; },
    locate: (t) => locate(tl, t),
    esc,
  };
}
