// The live stream's state on the page (studio/web/js/live.js).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { beats, clipFailure, commandFor, liveDead, liveText, STALL_MS, whepStalled, worldOf } from "../web/js/live.js";
import { castFromCards } from "../web/js/story.js";

const failed = { type: "clip_failed", data: { reason: "height must be a multiple of 64" } };
const stream = (over = {}, session = {}) => ({
  id: "s", mode: "clip", status: { state: "starting", output_state: "idle", first_frame_ms: null }, events: [failed],
  session: { playing: false, clips_played: 0, generation_queued: 0, playout_queued: 0, ...session }, ...over,
});

describe("a live picture that stops arriving", () => {
  it("is given up after a silence, from the start or after playing, and not before", () => {
    const seen = { bytes: 0, at: 0 };
    assert.equal(whepStalled(seen, 0, STALL_MS - 1), false);
    assert.equal(whepStalled(seen, 0, STALL_MS), true, "it never carried any");
    assert.equal(whepStalled(seen, 500, STALL_MS), false, "bytes came: the clock starts again");
    assert.equal(whepStalled(seen, 500, 2 * STALL_MS - 1), false);
    assert.equal(whepStalled(seen, 500, 2 * STALL_MS), true);
  });
});

describe("a live stream whose clips fail", () => {
  it("is dead, with the engine's reason, once nothing is left to build", () => {
    assert.equal(liveDead(stream()), true);
    assert.match(liveText(stream()), /last clip failed: height must be a multiple of 64/);
  });
  it("lives while another clip is queued, building or played, or before any failure", () => {
    assert.equal(liveDead(stream({}, { generation_queued: 1 })), false);
    assert.equal(liveDead(stream({}, { playing: true })), false);
    assert.equal(liveDead(stream({ status: { state: "streaming", output_state: "publishing", first_frame_ms: 900 } })), false);
    assert.equal(liveDead(stream({ events: [] })), false);
    assert.equal(liveDead(stream({ mode: "causal" })), false);
    assert.equal(liveDead(null), false);
  });
  it("forgets a failure once a later clip is built", () => {
    assert.equal(clipFailure(stream({ events: [failed, { type: "clip_generated", data: {} }] })), "");
  });
});

describe("a live stream that is a director session", () => {
  const s = {
    id: "fvdirector_1", mode: "director", status: { state: "streaming", output_state: "publishing" }, chunk: { chunk_index: 3 },
    segments: [
      { segment_index: 0, chunk_index: 0, summary: "Mara waits", prompt: "Rain. Mara waits.", fallback: false },
      { segment_index: null, chunk_index: 1, summary: null, prompt: "a storm", fallback: true },
    ],
  };
  it("takes a direction now or as the next beat, and has no pause", () => {
    assert.deepEqual(commandFor("director", "steer", { prompt: "a storm" }), { type: "set_prompt", data: { prompt: "a storm" } });
    assert.deepEqual(commandFor("director", "append", { prompt: "dawn" }), { type: "append", data: { prompt: "dawn" } });
    assert.throws(() => commandFor("director", "pause", {}));
  });
  it("shows what was written, and says when the writer did not start", () => {
    assert.deepEqual(beats(s).map((b) => [b.title, b.prompt, b.fallback]), [["#0 Mara waits", "Rain. Mara waits.", false], ["as you wrote it", "a storm", true]]);
    assert.deepEqual(beats(null), []);
    assert.match(liveText(s), /director · streaming · output publishing · chunk 3$/);
    assert.match(liveText({ ...s, writer_error: "no weights" }), /used as written: no weights/);
    assert.match(liveText({ ...s, writer: "hosted" }), /written by Claude$/);
    assert.match(liveText({ ...s, writer: "local" }), /written on the pod$/);
  });
  it("starts from the world only with the writer", () => {
    const cards = [{ id: "mara", kind: "character", name: "Mara", descriptor: "a wiry woman", notes: "mine" }];
    assert.deepEqual(worldOf({ writer: false, style: "35mm", cast: true, cards }, castFromCards), { upsample: false });
    assert.deepEqual(worldOf({ writer: true, style: " 35mm ", cast: true, cards }, castFromCards),
      { upsample: true, style: "35mm", entities: [{ id: "mara", kind: "character", name: "Mara", descriptor: "a wiry woman" }] });
    assert.deepEqual(worldOf({ writer: true, style: "", cast: false, cards }, castFromCards), { upsample: true });
    assert.match(worldOf({ writer: true, cast: true, cards: [{ id: "x", kind: "character", name: "X" }] }, castFromCards).error, /descriptor/);
  });
});
