// The player for streams that are still being made (segments, stories, the recorded live stream):
// the clips play back to back as one continuous video as they arrive, the scrubber spans every clip
// made so far (drag back to rewind to any of them), and "Live" jumps to the newest. The rules are
// timeline.js's; this file draws them and drives two <video> elements (the next clip loads into the
// hidden one, so a clip boundary does not stall).
import { ICONS } from "./icons.js";
import { buildTimeline, initial, reduce, timeOf, locate, liveBadge, fmtTime, STEP_S } from "./timeline.js";

const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

// root: an empty element. opts.onClip(clip, index) when the clip on screen changes; opts.onPlayed(count)
// when a clip has played to its end (the pod's `ack`); opts.live: a <video> with a live picture (WHEP), which
// this player then shows and controls too: on air it plays, a rewind plays the clips recorded of it, and
// "Go live" (or catching up) puts it back on. setLiveOn says whether there is a live picture to go back to.
export function createClipPlayer(root, opts = {}) {
  root.classList.add("cp");
  root.tabIndex = 0;
  root.innerHTML = `
    <div class="cp-screen">
      <video class="cp-a" playsinline ></video>
      <video class="cp-b" playsinline hidden></video>
      <div class="cp-over" hidden></div>
    </div>
    <div class="cp-bar">
      <button type="button" class="cp-prev" title="Previous clip (Shift+←)" aria-label="Previous clip">${ICONS.prev}</button>
      <button type="button" class="cp-play" title="Play / pause (Space)" aria-label="Play">${ICONS.play}</button>
      <button type="button" class="cp-next" title="Next clip (Shift+→)" aria-label="Next clip">${ICONS.next}</button>
      <div class="cp-track"><input class="cp-seek" type="range" min="0" max="0" step="0.05" value="0" aria-label="Position in everything made so far"><div class="cp-ticks" aria-hidden="true"></div></div>
      <span class="cp-time" aria-live="off">0:00 / 0:00</span>
      <button type="button" class="cp-live" title="Jump to the newest clip (End)">LIVE</button>
      <button type="button" class="cp-mute" title="Mute / unmute (M)" aria-label="Mute">${ICONS.sound}</button>
      <button type="button" class="cp-fs" title="Full screen" aria-label="Full screen">${ICONS.full}</button>
    </div>`;
  const q = (s) => root.querySelector(s);
  const vids = [q(".cp-a"), q(".cp-b")];
  const [bPlay, bPrev, bNext, bLive, bMute, bFs] = [q(".cp-play"), q(".cp-prev"), q(".cp-next"), q(".cp-live"), q(".cp-mute"), q(".cp-fs")];
  const seek = q(".cp-seek"), ticks = q(".cp-ticks"), timeEl = q(".cp-time"), over = q(".cp-over");

  let clips = [], measured = {}, tl = buildTimeline([]), st = initial();
  let wantPlay = true, dragging = false, shown = vids[0], destroyed = false, lastClipId = null, fixing = false;
  // On air: the live picture shows, not a clip. A browser only starts it by itself muted.
  const live = opts.live || null;
  let liveOn = false, air = false, note = "", muted = !!live;
  if (live) { live.hidden = true; q(".cp-screen").prepend(live); }
  const hiddenVideo = () => (shown === vids[0] ? vids[1] : vids[0]);
  const clipOf = (v) => tl.clips.findIndex((c) => c.id === v.dataset.id);

  function message(text) { over.hidden = !text; over.textContent = text || ""; }
  const icon = (b, name, label) => { if (b.dataset.icon !== name) { b.dataset.icon = name; b.innerHTML = ICONS[name]; b.setAttribute("aria-label", label); } };

  function drawAir() {
    const t = dragging ? Number(seek.value) : tl.total;
    seek.max = String(tl.total);
    if (!dragging) seek.value = String(tl.total);
    timeEl.textContent = `${fmtTime(t)} / ${fmtTime(tl.total)}`;
    icon(bPlay, live.paused ? "play" : "pause", live.paused ? "Play" : "Pause");
    bPrev.disabled = !tl.clips.length;
    bNext.disabled = true;
    bLive.hidden = false; bLive.disabled = true; bLive.className = "cp-live live"; bLive.textContent = "LIVE";
    message(live.readyState < 2 ? "Waiting for the picture…" : "");
  }

  function draw() {
    for (const v of vids) v.muted = muted;
    if (live) live.muted = muted || !air;
    icon(bMute, muted ? "muted" : "sound", muted ? "Unmute" : "Mute");
    seek.disabled = !tl.clips.length;
    bPlay.disabled = !air && !tl.clips.length;
    if (air) drawAir(); else drawClips();
    // Clip boundaries on the scrubber.
    const marks = tl.clips.slice(1).map((c) => `<i style="left:${(100 * c.start) / (tl.total || 1)}%"></i>`).join("");
    if (ticks.dataset.marks !== marks) { ticks.innerHTML = marks; ticks.dataset.marks = marks; }
  }

  function drawClips() {
    const t = st.i >= 0 ? timeOf(tl, st.i, st.offset) : 0;
    seek.max = String(tl.total);
    if (!dragging) seek.value = String(t);
    timeEl.textContent = `${fmtTime(dragging ? Number(seek.value) : t)} / ${fmtTime(tl.total)}`;
    const playing = wantPlay && !shown.paused;
    icon(bPlay, playing ? "pause" : "play", playing ? "Pause" : "Play");
    bPrev.disabled = st.i <= 0;
    bNext.disabled = st.i < 0 || st.i >= tl.clips.length - 1;
    const b = liveBadge(st, tl);
    bLive.hidden = b.kind === "none";
    bLive.className = `cp-live ${b.kind}`;
    bLive.textContent = b.kind === "live" ? "LIVE" : b.kind === "end" ? "End" : `${b.label} · go live`;
    bLive.disabled = b.kind === "live" || b.kind === "end";
    // In a recording there is always the live picture to go back to, while the stream runs.
    if (liveOn) { bLive.disabled = false; bLive.className = "cp-live behind"; bLive.textContent = "Go live"; }
    message(note || (st.waiting && st.live ? "Waiting for the next clip…" : ""));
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
    if (st.waiting && liveOn) setAir(true);
  }
  // Anything that moves the playhead leaves the live picture for its recording.
  function send(ev) {
    if (air) setAir(false);
    note = "";
    apply(reduce(st, ev, tl));
  }
  function setAir(on) {
    if (!live || on === air) return;
    air = on;
    live.hidden = !on; shown.hidden = on;
    if (on) { for (const v of vids) v.pause?.(); st = { ...initial(), live: st.live }; lastClipId = null; live.play?.().catch(() => {}); }
    else wantPlay = true;
    draw();
  }

  function rebuild() {
    tl = buildTimeline(clips, measured);
    // The oldest clips of a long recording are dropped: the clip on screen keeps its place.
    const at = tl.clips.findIndex((c) => c.id === lastClipId);
    if (at >= 0) st = { ...st, i: at };
    if (air || !clips.length) draw(); else apply(reduce(st, { type: "clips" }, tl));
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

  if (live) for (const ev of ["loadeddata", "playing", "pause", "emptied"]) live.addEventListener(ev, draw);

  seek.addEventListener("input", () => { dragging = true; draw(); });
  seek.addEventListener("change", () => { dragging = false; send({ type: "seek", t: Number(seek.value) }); });
  bPlay.onclick = () => {
    if (air) { if (live.paused) live.play?.().catch(() => {}); else live.pause(); return; }
    note = "";
    if (st.waiting && !st.live && st.i >= 0) { wantPlay = true; return send({ type: "clip", i: st.i }); }
    wantPlay = shown.paused;
    if (wantPlay) shown.play?.().catch(() => message("Press play")); else shown.pause?.();
    message(""); draw();
  };
  bPrev.onclick = () => send({ type: "clip", i: air ? tl.clips.length - 1 : st.offset > 2 ? st.i : st.i - 1 });
  bNext.onclick = () => send({ type: "clip", i: st.i + 1 });
  bLive.onclick = () => { wantPlay = true; if (liveOn) setAir(true); else send({ type: "live" }); };
  bMute.onclick = () => { muted = !muted; draw(); };
  bFs.onclick = () => (document.fullscreenElement ? document.exitFullscreen() : root.requestFullscreen?.());
  root.addEventListener("keydown", (e) => {
    if (e.target === seek && (e.key === "ArrowLeft" || e.key === "ArrowRight")) return; // the slider moves itself
    const now = air ? tl.total : st.i >= 0 ? timeOf(tl, st.i, st.offset) : 0;
    if (e.key === " ") { e.preventDefault(); bPlay.click(); }
    else if (e.key === "ArrowLeft") { e.preventDefault(); e.shiftKey ? bPrev.click() : send({ type: "seek", t: now - STEP_S }); }
    else if (e.key === "ArrowRight") { e.preventDefault(); e.shiftKey ? bNext.click() : send({ type: "seek", t: now + STEP_S }); }
    else if (e.key === "End" || e.key === "l") { e.preventDefault(); bLive.click(); }
    else if (e.key === "m") { e.preventDefault(); bMute.click(); }
    else if (e.key === "Home") { e.preventDefault(); send({ type: "seek", t: 0 }); }
  });
  over.onclick = () => { if (air) { live.play?.().catch(() => {}); return; } wantPlay = true; note = ""; message(""); shown.play?.().catch(() => message("Press play")); };

  draw();
  return {
    // The clips made so far, in order: [{id, url, duration?}]. Call it again whenever a clip is added.
    setClips(next, { live = true } = {}) {
      clips = next.map((c) => ({ id: String(c.id), url: c.url, duration: c.duration, index: c.index }));
      st = { ...st, live };
      rebuild();
    },
    setLive(on) { st = { ...st, live: on }; draw(); },
    // There is a live picture (shown at once), or there is none any more: then its recording is what is left, paused at its start.
    setLiveOn(on) {
      liveOn = on; st = { ...st, live: on };
      if (on) return setAir(true);
      if (!air) return draw();
      setAir(false);
      wantPlay = false;
      if (tl.clips.length) apply(reduce(st, { type: "clip", i: 0 }, tl));
      note = tl.clips.length ? "The stream has ended. Press play to watch the recording." : "The stream has ended.";
      draw();
    },
    state: () => ({ ...st, air, total: tl.total, clips: tl.clips.length, paused: shown.paused }),
    timeline: () => tl,
    seekTo: (t) => send({ type: "seek", t }),
    goLive: () => send({ type: "live" }),
    // Drop everything (the stream ended and was closed).
    reset() {
      clips = []; measured = {}; tl = buildTimeline([]); st = initial(); lastClipId = null; note = ""; wantPlay = true;
      for (const v of vids) { v.pause?.(); v.removeAttribute("src"); delete v.dataset.id; v.load?.(); }
      draw();
    },
    destroy() { destroyed = true; this.reset(); root.innerHTML = ""; root.classList.remove("cp"); },
    get destroyed() { return destroyed; },
    locate: (t) => locate(tl, t),
    esc,
  };
}
