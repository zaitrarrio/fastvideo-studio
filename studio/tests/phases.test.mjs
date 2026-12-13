// Phase updates: what an activity is doing now, and the transition records the log gets (web/js/phases.js).
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { clipPhase, warmPhase, podPhase, streamPhase, segmentPhase, storyPhase, createTracker, stepsFor, phaseLine, transitionText, skippedStages, POD_STEPS, WARM_STEPS, STREAM_STEPS } from "../web/js/phases.js";
import { stageList } from "../web/js/player.js";

describe("phases", () => {
  test("a clip job's phase follows its status and the worker's stage", () => {
    assert.equal(clipPhase(null), null);
    assert.deepEqual(clipPhase({ id: "j1", status: "IN_QUEUE" }), { activity: "clip", id: "j1", source: "job", key: "queued", label: "Queue", detail: "waiting for a worker", state: "active" });
    const den = clipPhase({ id: "j1", status: "IN_PROGRESS", progress: { stage: "denoising", step: 3, total_steps: 8 } });
    assert.deepEqual([den.key, den.label, den.detail, den.state], ["denoising", "Denoise", "3 / 8", "active"]);
    assert.equal(clipPhase({ id: "j1", status: "IN_PROGRESS" }).key, "staging");
    assert.equal(clipPhase({ id: "j1", status: "IN_PROGRESS", progress: { stage: "decoding", frames: 40, total_frames: 124 } }).detail, "40 / 124");
    const done = clipPhase({ id: "j1", status: "COMPLETED", output: { timings: { total_s: 12.34 } } });
    assert.deepEqual([done.key, done.label, done.detail, done.state], ["completed", "Done", "12.3 s total", "done"]);
    const bad = clipPhase({ id: "j1", status: "FAILED", error: "CUDA out of memory" });
    assert.deepEqual([bad.key, bad.detail, bad.state], ["failed", "CUDA out of memory", "failed"]);
    assert.equal(clipPhase({ id: "j1", status: "CANCELLED" }).key, "cancelled");
    assert.equal(clipPhase({ id: "j1", status: "TIMED_OUT" }).label, "Timed out");
  });

  test("the stages grid is a list first: done stages carry their seconds, the active one its count", () => {
    const list = stageList({ status: "IN_PROGRESS", progress: { stage: "denoising", step: 2, total_steps: 8 }, delayTime: 300, track: { seen: { staging: 0, loading: 1.5, encoding: 2, denoising: 2.5 } } });
    assert.deepEqual(list.map((s) => `${s.key}:${s.cls || "-"}:${s.detail}`), [
      "queued:done:0.30 s", "staging:done:1.50 s", "loading:done:0.50 s", "encoding:done:0.50 s", "preparing:done:done",
      "denoising:active:2 / 8", "decoding:-:–", "upscaling:-:off", "muxing:-:–", "uploading:-:–",
    ]);
    assert.equal(stageList(null).every((s) => !s.cls), true);
  });

  test("a warm-up, a pod and a stream each have phases of their own", () => {
    assert.equal(warmPhase("m", null), null);
    assert.equal(warmPhase("m", { state: "none" }), null);
    const dl = warmPhase("h3-plug4", { state: "loading", phase: "downloading", download: { tree: "h3-base", bytes: 130e9, bytes_done: 40e9, files: 12, files_done: 3 } });
    assert.deepEqual([dl.activity, dl.id, dl.key, dl.label, dl.state], ["warm", "h3-plug4", "downloading", "Download weights", "active"]);
    assert.match(dl.detail, /40 GB of 130 GB/);
    assert.equal(warmPhase("m", { state: "loading", phase: "staging" }).key, "staging");
    assert.equal(warmPhase("m", { state: "loading" }).key, "loading");
    assert.deepEqual([warmPhase("m", { state: "ready", load_s: 4.2 }).key, warmPhase("m", { state: "ready", load_s: 4.2 }).state], ["ready", "done"]);
    assert.deepEqual([warmPhase("m", { state: "failed", error: { message: "no space" } }).key, warmPhase("m", { state: "failed", error: { message: "no space" } }).detail], ["failed", "no space"]);

    assert.equal(podPhase(null).key, "none");
    assert.equal(podPhase({ state: "none" }).state, "idle");
    assert.equal(podPhase({ id: "p1", state: "CREATED" }).key, "booting");
    assert.equal(podPhase({ id: "p1", state: "running", url_known: false }).key, "tunnel");
    assert.equal(podPhase({ id: "p1", state: "running", url_known: true }).key, "serve");
    assert.deepEqual([podPhase({ id: "p1", state: "running", ready: true }).key, podPhase({ id: "p1", state: "running", ready: true }).state], ["ready", "done"]);
    assert.equal(podPhase({ id: "p1", state: "terminated" }).key, "stopped");

    assert.equal(streamPhase(null), null);
    assert.equal(streamPhase({ id: "s", status: { state: "starting" } }).key, "generating");
    assert.equal(streamPhase({ id: "s", status: { state: "streaming", output_state: "publishing" } }).key, "publishing");
    assert.equal(streamPhase({ id: "s", status: { state: "closed", output_state: "ended" } }).key, "ended");
    assert.deepEqual([streamPhase({ id: "s", status: { state: "streaming", output_state: "failed", output_error: "409" } }).key, streamPhase({ id: "s", status: { output_state: "failed", output_error: "409" } }).detail], ["failed", "409"]);

    assert.deepEqual([segmentPhase({ id: "g1", index: 2, status: "running" }).key, segmentPhase({ id: "g1", index: 2, status: "running" }).label], ["running", "Segment #2"]);
    assert.equal(segmentPhase({ id: "g1", index: 2, status: "succeeded" }).state, "done");
    assert.equal(segmentPhase({ id: "g1", index: 2, status: "failed", error: "x" }).state, "failed");
    const st = storyPhase({ id: "story_1", state: "running", segments: [{ status: "succeeded" }, { status: "running" }], ready: 1 });
    assert.deepEqual([st.key, st.detail, st.state], ["running", "2 segments, 1 ready", "active"]);
    assert.equal(storyPhase({ id: "story_1", state: "ended", segments: [] }).state, "done");
  });

  test("the tracker turns phases into transitions with the time each phase took", () => {
    let t = 1000;
    const tr = createTracker(() => t);
    const q = tr.update(clipPhase({ id: "j1", status: "IN_QUEUE" }));
    assert.deepEqual(q, { activity: "clip", id: "j1", source: "job", from: null, to: "queued", label: "Queue", detail: "waiting for a worker", state: "active", ms: 0, elapsed_ms: 0 });
    t = 1400;
    assert.equal(tr.update(clipPhase({ id: "j1", status: "IN_QUEUE" })), null);
    t = 3000;
    const s = tr.update(clipPhase({ id: "j1", status: "IN_PROGRESS", progress: { stage: "staging", detail: "h3-base" } }));
    assert.deepEqual([s.from, s.to, s.ms, s.elapsed_ms], ["queued", "staging", 2000, 2000]);
    t = 3500;
    // The detail moving inside a phase is not a transition, but it is what `current` shows.
    assert.equal(tr.update(clipPhase({ id: "j1", status: "IN_PROGRESS", progress: { stage: "staging", detail: "h3-8step" } })), null);
    assert.equal(tr.current().detail, "h3-8step");
    t = 9000;
    const d = tr.update(clipPhase({ id: "j1", status: "COMPLETED", output: { timings: { total_s: 6 } } }));
    assert.deepEqual([d.from, d.to, d.state, d.ms, d.elapsed_ms], ["staging", "completed", "done", 6000, 8000]);
    assert.deepEqual(tr.timeline("clip", "j1").map((x) => `${x.key}:${x.ms ?? "-"}`), ["queued:2000", "staging:6000", "completed:-"]);
    assert.equal(tr.current(), null);
    assert.equal(transitionText(s), "Clip j1: Queue → Stage weights after 2.00 s · h3-base");
    assert.equal(transitionText(q), "Clip j1: Queue · waiting for a worker");
  });

  test("something already over when the page first sees it is not news; the newest active thing is current", () => {
    let t = 0;
    const tr = createTracker(() => t);
    assert.equal(tr.update(clipPhase({ id: "old", status: "COMPLETED" })), null);
    assert.equal(tr.update(podPhase({ state: "none" })), null);
    tr.update(podPhase({ id: "p1", state: "CREATED" }));
    t = 10;
    tr.update(clipPhase({ id: "j2", status: "IN_QUEUE" }));
    assert.equal(tr.current().activity, "clip");
    t = 20;
    tr.update(podPhase({ id: "p1", state: "running", url_known: true }));
    assert.equal(tr.current().activity, "pod");
    t = 30;
    const ready = tr.update(podPhase({ id: "p1", state: "running", ready: true }));
    assert.deepEqual([ready.from, ready.to, ready.ms], ["serve", "ready", 10]);
    assert.equal(tr.current().activity, "clip");
    tr.forget("clip", "j2");
    assert.equal(tr.current(), null);
    assert.equal(phaseLine(null), "Idle");
    assert.equal(phaseLine(clipPhase({ id: "j", status: "IN_PROGRESS", progress: { stage: "denoising", step: 3, total_steps: 8 } })), "Clip · Denoise · 3 / 8");
  });

  test("stages that passed between two polls are named", () => {
    assert.deepEqual(skippedStages("queued", "denoising"), ["staging", "loading", "encoding", "preparing"]);
    assert.deepEqual(skippedStages("denoising", "decoding"), []);
    assert.deepEqual(skippedStages("muxing", "completed"), ["uploading"]);
    assert.deepEqual(skippedStages("uploading", "completed"), []);
    assert.deepEqual(skippedStages(null, "queued"), []);
    assert.deepEqual(skippedStages("denoising", "failed"), []);
  });

  test("steps: what is behind, what is now, what is ahead", () => {
    const marks = (list, key, o) => stepsFor(list, key, o).map((s) => `${s.key}:${s.state}`).join(" ");
    assert.equal(marks(WARM_STEPS, "staging"), "downloading:done staging:active loading:todo ready:todo");
    assert.equal(marks(WARM_STEPS, "ready"), "downloading:done staging:done loading:done ready:done");
    assert.equal(marks(POD_STEPS, "none"), "booting:todo tunnel:todo serve:todo ready:todo");
    assert.equal(marks(POD_STEPS, "serve"), "booting:done tunnel:done serve:active ready:todo");
    assert.equal(marks(STREAM_STEPS, "failed", { at: "generating" }), "opening:done generating:failed publishing:todo ended:todo");
    assert.equal(marks(STREAM_STEPS, "publishing"), "opening:done generating:done publishing:active ended:todo");
    assert.equal(stepsFor(WARM_STEPS, "downloading", { detail: "12 of 130 GB" })[0].detail, "12 of 130 GB");
  });
});
