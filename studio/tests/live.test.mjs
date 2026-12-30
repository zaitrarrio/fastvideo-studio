// The live stream's state on the page (studio/web/js/live.js).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { clipFailure, liveDead, liveText } from "../web/js/live.js";

const failed = { type: "clip_failed", data: { reason: "height must be a multiple of 64" } };
const stream = (over = {}, session = {}) => ({
  id: "s", mode: "clip", status: { state: "starting", output_state: "idle", first_frame_ms: null }, events: [failed],
  session: { playing: false, clips_played: 0, generation_queued: 0, playout_queued: 0, ...session }, ...over,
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
