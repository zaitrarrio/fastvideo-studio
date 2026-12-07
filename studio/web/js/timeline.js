// The timeline of a stream that is still being made: clips arrive one after another and play back to
// back as one continuous video; the viewer can rewind to any clip already made and jump forward to the
// newest. No DOM here (clipplayer.js draws it), so tests/timeline.test.mjs holds the rules.
//
// A clip is {id, url, duration?}. Its length is the one the <video> measured (`measured[id]`) once the clip has
// loaded, else the `duration` the pod gave, else DEFAULT_CLIP_S.

export const DEFAULT_CLIP_S = 5;
// Within this many seconds of the newest clip's end the viewer is "at the live edge".
export const LIVE_SLACK_S = 1.5;
// A seek (arrow keys) moves this far.
export const STEP_S = 5;

// The clips laid end to end: [{...clip, start, duration, end}], and the total length.
export function buildTimeline(clips, measured = {}) {
  let t = 0;
  const out = [];
  for (const c of clips || []) {
    const d = measured[c.id] > 0 ? measured[c.id] : c.duration > 0 ? c.duration : DEFAULT_CLIP_S;
    out.push({ ...c, start: t, duration: d, end: t + d });
    t += d;
  }
  return { clips: out, total: t };
}

export const lastIndex = (tl) => tl.clips.length - 1;

// The clip and the offset inside it at time `t` (clamped to the timeline).
export function locate(tl, t) {
  const n = tl.clips.length;
  if (!n) return { i: -1, offset: 0 };
  const x = Math.min(Math.max(t, 0), tl.total);
  for (let i = 0; i < n; i++) {
    if (x < tl.clips[i].end || i === n - 1) return { i, offset: Math.min(Math.max(x - tl.clips[i].start, 0), tl.clips[i].duration) };
  }
  return { i: n - 1, offset: tl.clips[n - 1].duration };
}

export function timeOf(tl, i, offset = 0) {
  const c = tl.clips[i];
  return c ? c.start + Math.min(Math.max(offset, 0), c.duration) : 0;
}

// How many clips are newer than clip `i`.
export const behind = (tl, i) => Math.max(lastIndex(tl) - i, 0);

export function fmtTime(s) {
  const x = Math.max(Math.floor(s || 0), 0);
  return `${Math.floor(x / 60)}:${String(x % 60).padStart(2, "0")}`;
}

// ---- the player's state machine -----------------------------------------------------
// state: {i, offset, following, waiting, live}
//   i, offset   the clip playing (or paused on) and the seconds into it; i = -1 before the first clip;
//   following   the viewer is watching the newest material: when a newer clip appears it plays on its own;
//   waiting     the clip that was last has ended and no newer one exists yet;
//   live        more clips may still come (the stream has not ended).
// An event returns {state, play?: {i, offset}, preload?: i}: what the component must do.

export const initial = () => ({ i: -1, offset: 0, following: true, waiting: false, live: true });

export function reduce(state, ev, tl) {
  const s = { ...state };
  const last = lastIndex(tl);
  switch (ev.type) {
    // New clips (or new lengths) were added: the timeline `tl` is the new one.
    case "clips": {
      if (last < 0) return { state: { ...s, i: -1, offset: 0, waiting: false } };
      if (s.i < 0) return { state: { ...s, i: 0, offset: 0, waiting: false }, play: { i: 0, offset: 0 }, preload: last >= 1 ? 1 : undefined };
      if (s.i > last) return { state: { ...s, i: last, offset: 0 }, play: { i: last, offset: 0 } };
      // The clip that ended last and was waited on: its successor plays now.
      if (s.waiting && s.i < last) return { state: { ...s, i: s.i + 1, offset: 0, waiting: false }, play: { i: s.i + 1, offset: 0 }, preload: s.i + 2 <= last ? s.i + 2 : undefined };
      return { state: s, preload: s.i < last ? s.i + 1 : undefined };
    }
    // The clip `i` finished playing by itself.
    case "ended": {
      if (ev.i !== s.i) return { state: s };
      if (s.i < last) return { state: { ...s, i: s.i + 1, offset: 0, waiting: false }, play: { i: s.i + 1, offset: 0 }, preload: s.i + 2 <= last ? s.i + 2 : undefined };
      return { state: { ...s, offset: tl.clips[s.i]?.duration ?? 0, waiting: true } };
    }
    // The viewer moved to time `t` (the scrubber, an arrow key).
    case "seek": {
      const at = locate(tl, ev.t);
      if (at.i < 0) return { state: s };
      // Seeking to the newest clip is going back to the live edge: it follows from there.
      const following = at.i === last;
      return { state: { ...s, i: at.i, offset: at.offset, following, waiting: false }, play: at, preload: at.i < last ? at.i + 1 : undefined };
    }
    // To the start of clip `ev.i` (previous / next clip, a click on the list).
    case "clip": {
      const i = Math.min(Math.max(ev.i, 0), last);
      if (i < 0) return { state: s };
      return { state: { ...s, i, offset: 0, following: i === last, waiting: false }, play: { i, offset: 0 }, preload: i < last ? i + 1 : undefined };
    }
    // "Jump to live": the newest clip, from its start, and follow from there.
    case "live": {
      if (last < 0) return { state: s };
      return { state: { ...s, i: last, offset: 0, following: true, waiting: false }, play: { i: last, offset: 0 } };
    }
    // The playhead moved inside the clip (timeupdate).
    case "tick":
      return { state: { ...s, offset: ev.offset } };
    // The stream ended (or restarted): no more clips are expected.
    case "live-flag":
      return { state: { ...s, live: !!ev.live } };
    default:
      return { state: s };
  }
}

// Seconds the viewer is behind the end of the newest clip, and the badge to show.
export function liveBadge(state, tl) {
  if (!tl.clips.length) return { kind: "none", behind: 0, label: "" };
  const n = behind(tl, state.i);
  if (state.following && n === 0) return { kind: state.live ? "live" : "end", behind: 0, label: state.live ? "LIVE" : "End" };
  return { kind: "behind", behind: n, label: n === 1 ? "1 clip behind" : `${n} clips behind` };
}
