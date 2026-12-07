import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { buildTimeline, locate, timeOf, behind, fmtTime, initial, reduce, liveBadge, DEFAULT_CLIP_S } from "../web/js/timeline.js";

const clips = (n, d = 5) => Array.from({ length: n }, (_, k) => ({ id: `c${k}`, url: `u${k}`, duration: d }));
const run = (events, n0 = 0) => {
  let st = initial(), tl = buildTimeline(clips(n0)), cmds = [];
  for (const ev of events) {
    if (ev.clips !== undefined) tl = buildTimeline(clips(ev.clips, ev.d || 5), ev.measured);
    const r = reduce(st, ev.clips !== undefined ? { type: "clips" } : ev, tl);
    st = r.state; cmds.push(r);
  }
  return { st, tl, cmds };
};

describe("the timeline", () => {
  test("clips laid end to end; a clip's length: measured, else the pod's, else the default", () => {
    const tl = buildTimeline([{ id: "a", duration: 5.2 }, { id: "b" }, { id: "c" }], { b: 4, c: 0 });
    assert.deepEqual(tl.clips.map((c) => [c.start, c.duration]), [[0, 5.2], [5.2, 4], [9.2, DEFAULT_CLIP_S]]);
    assert.equal(Math.round(tl.total * 10) / 10, 14.2);
    assert.equal(buildTimeline([]).total, 0);
    assert.equal(buildTimeline([{ id: "a", duration: 5.2 }], { a: 5.17 }).clips[0].duration, 5.17, "the file's own length wins over a plan");
  });

  test("locate: a time in a clip, the boundaries, outside the timeline", () => {
    const tl = buildTimeline(clips(3));
    assert.deepEqual(locate(tl, 0), { i: 0, offset: 0 });
    assert.deepEqual(locate(tl, 7.5), { i: 1, offset: 2.5 });
    assert.deepEqual(locate(tl, 5), { i: 1, offset: 0 }, "a boundary belongs to the clip that starts there");
    assert.deepEqual(locate(tl, 15), { i: 2, offset: 5 });
    assert.deepEqual(locate(tl, 99), { i: 2, offset: 5 });
    assert.deepEqual(locate(tl, -3), { i: 0, offset: 0 });
    assert.deepEqual(locate(buildTimeline([]), 3), { i: -1, offset: 0 });
    assert.equal(timeOf(tl, 2, 1.5), 11.5);
    assert.equal(behind(tl, 0), 2);
    assert.equal(fmtTime(75.9), "1:15");
  });
});

describe("playing as clips arrive", () => {
  test("the first clip starts at once, the next one is preloaded, each ending plays the next", () => {
    const { st, cmds } = run([{ clips: 1 }, { clips: 3 }, { type: "ended", i: 0 }, { type: "ended", i: 1 }]);
    assert.deepEqual(cmds[0].play, { i: 0, offset: 0 });
    assert.equal(cmds[1].preload, 1, "the next clip loads while the first plays");
    assert.deepEqual(cmds[2].play, { i: 1, offset: 0 });
    assert.deepEqual(cmds[3].play, { i: 2, offset: 0 });
    assert.deepEqual([st.i, st.following, st.waiting], [2, true, false]);
  });

  test("when the newest clip ends it waits, and plays the next the moment it arrives", () => {
    const { st, cmds } = run([{ clips: 2 }, { type: "ended", i: 0 }, { type: "ended", i: 1 }, { clips: 3 }]);
    assert.equal(cmds[2].play, undefined);
    assert.equal(cmds[2].state.waiting, true);
    assert.deepEqual(cmds[3].play, { i: 2, offset: 0 });
    assert.deepEqual([st.i, st.waiting, st.following], [2, false, true]);
  });

  test("a stale ended event (a clip already left) changes nothing", () => {
    const { st } = run([{ clips: 3 }, { type: "ended", i: 0 }, { type: "ended", i: 0 }]);
    assert.equal(st.i, 1);
  });
});

describe("rewind and jump to live", () => {
  test("seeking back leaves the live edge; playback goes on in order from there", () => {
    const { st, cmds } = run([{ clips: 4 }, { type: "seek", t: 7.5 }, { type: "ended", i: 1 }]);
    assert.deepEqual(cmds[1].play, { i: 1, offset: 2.5 });
    assert.equal(cmds[1].state.following, false);
    assert.deepEqual(cmds[2].play, { i: 2, offset: 0 }, "it does not skip ahead to the newest");
    assert.equal(st.following, false);
  });

  test("new clips arriving while rewound do not pull the viewer forward", () => {
    const { st, cmds } = run([{ clips: 3 }, { type: "seek", t: 1 }, { clips: 5 }]);
    assert.equal(cmds[2].play, undefined);
    assert.deepEqual([st.i, st.following], [0, false]);
    assert.deepEqual(liveBadge(st, buildTimeline(clips(5))), { kind: "behind", behind: 4, label: "4 clips behind" });
  });

  test("jump to live: the newest clip from its start, following again", () => {
    const { st, cmds } = run([{ clips: 5 }, { type: "clip", i: 0 }, { type: "live" }]);
    assert.deepEqual(cmds[2].play, { i: 4, offset: 0 });
    assert.deepEqual([st.i, st.following], [4, true]);
    assert.equal(liveBadge(st, buildTimeline(clips(5))).kind, "live");
    assert.equal(liveBadge({ ...st, live: false }, buildTimeline(clips(5))).label, "End");
  });

  test("seeking into the newest clip is going back to live; clip steps are clamped", () => {
    const { st, cmds } = run([{ clips: 3 }, { type: "seek", t: 0 }, { type: "seek", t: 11 }, { type: "clip", i: 99 }, { type: "clip", i: -4 }]);
    assert.equal(cmds[2].state.following, true);
    assert.deepEqual(cmds[3].play, { i: 2, offset: 0 });
    assert.deepEqual(cmds[4].play, { i: 0, offset: 0 });
    assert.equal(st.following, false);
  });

  test("a measured length refines the timeline without moving the viewer's clip", () => {
    const { st, cmds } = run([{ clips: 2 }, { type: "seek", t: 6 }, { clips: 2, d: 0, measured: { c0: 4, c1: 5.2 } }]);
    assert.equal(cmds[2].play, undefined);
    assert.equal(st.i, 1);
  });

  test("no clips: nothing to do; the badge is empty; the live flag", () => {
    const { st, cmds } = run([{ clips: 0 }, { type: "live" }, { type: "seek", t: 3 }, { type: "live-flag", live: false }]);
    assert.equal(cmds[0].play, undefined);
    assert.equal(cmds[1].play, undefined);
    assert.equal(st.live, false);
    assert.equal(liveBadge(st, buildTimeline([])).kind, "none");
  });
});
