// The Queue panel's pure parts: web/js/queue.js.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { jobStatusText, jobKind, ago, queueSummary, clearSummary, clearedIds, isActive } from "../web/js/queue.js";

describe("the queue panel", () => {
  test("statuses read as words: the place in the queue, the running stage", () => {
    assert.equal(jobStatusText({ status: "IN_QUEUE", position: 2 }), "queued #2");
    assert.equal(jobStatusText({ status: "IN_QUEUE" }), "queued");
    assert.equal(jobStatusText({ status: "IN_PROGRESS", stage: "denoising" }), "denoising");
    assert.equal(jobStatusText({ status: "IN_PROGRESS" }), "running");
    assert.equal(jobStatusText({ status: "EXPIRED" }), "expired");
    assert.deepEqual(["IN_QUEUE", "IN_PROGRESS", "COMPLETED", "FAILED", "EXPIRED"].map((status) => jobKind({ status })), ["wait", "wait", "ok", "bad", ""]);
    assert.equal(isActive({ status: "CANCELLED" }), false);
  });

  test("ages", () => {
    const now = 10_000_000;
    assert.deepEqual([now - 5_000, now - 300_000, now - 7_200_000, now - 3 * 86_400_000].map((t) => ago(t, now)), ["5 s", "5 min", "2 h", "3 d"]);
    assert.equal(ago(null, now), "");
  });

  test("the summary names queued jobs the studio did not start", () => {
    const jobs = [{ backend: "serverless", status: "IN_QUEUE" }, { backend: "pod", status: "IN_QUEUE" }, { backend: "pod", status: "IN_PROGRESS" }, { backend: "serverless", status: "COMPLETED" }];
    assert.equal(queueSummary({ jobs, endpoint: { inQueue: 1 } }), "2 queued, 1 running");
    assert.equal(queueSummary({ jobs, endpoint: { inQueue: 4 } }), "2 queued, 1 running · the endpoint counts 4 queued (3 not started here)");
  });

  test("what a clear did, and the ids it ended", () => {
    const r = { serverless: { removed: 2, stopped: ["j1"] }, pod: { cancelled: ["pod_a"], stopped: [] } };
    assert.equal(clearSummary(r), "serverless: 2 removed from the queue, 1 running cancelled · pod: 1 cancelled");
    assert.deepEqual(clearedIds(r), ["j1", "pod_a"]);
    assert.equal(clearSummary({ serverless: { error: "RunPod unreachable" } }), "serverless: RunPod unreachable");
    assert.equal(clearSummary({}), "nothing to clear");
  });
});
