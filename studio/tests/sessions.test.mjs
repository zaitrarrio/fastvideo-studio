import { test } from "node:test";
import assert from "node:assert/strict";
import { sessionLine, sessionTitle, inTheWay, stopFirst, segFromSession } from "../web/js/sessions.js";

test("a session's row says the model, the segments and how long it has run", () => {
  const now = 1_000_000_000;
  const at = (min) => now / 1000 - min * 60;
  assert.equal(sessionLine({ model: "m", started_at: at(0) }, { now }), "m · just started");
  assert.equal(sessionLine({ model: "m", segment_count: 1, started_at: at(12) }, { now, label: () => "M" }), "M · 1 segment · 12 min");
  assert.equal(sessionLine({ model: "m", segment_count: 3, started_at: at(75) }, { now }), "m · 3 segments · 1 h 15 min");
  assert.equal(sessionLine({ model: "m" }, { now }), "m");
  assert.equal(sessionTitle({ id: "s", prompt: "a fox" }), "a fox");
  assert.equal(sessionTitle({ id: "s", title: "Fox", prompt: "a fox" }), "Fox");
});

test("any open session but one's own is in the way", () => {
  const open = [{ id: "a", kind: "live" }];
  assert.equal(inTheWay(open, "a"), null);
  assert.equal(inTheWay(open, undefined).id, "a");
  assert.equal(inTheWay([], undefined), null);
  assert.equal(inTheWay(null, undefined), null);
  assert.equal(stopFirst({ kind: "live" }), "Stop the open live stream first");
  assert.equal(stopFirst({ kind: "segments" }), "Stop the open segment stream first");
  assert.equal(stopFirst({ kind: "story" }), "Stop the open story first");
});

test("a segment stream goes on after a reload with its next index", () => {
  const g = segFromSession({ id: "str_1", model: "m", segments: [{ id: "x", index: 0, prompt: "one", planned_duration_sec: 5 }, { id: "y", index: 1, prompt: "two", reset: true }] });
  assert.equal(g.streamId, "str_1");
  assert.equal(g.index, 2);
  assert.deepEqual(g.items.map((i) => [i.id, i.status, i.reset, i.duration_sec]), [["x", "queued", false, 5], ["y", "queued", true, null]]);
  assert.equal(segFromSession({ id: "str_2", model: "m" }).index, 0);
});
