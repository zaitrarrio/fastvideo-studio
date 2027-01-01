// Which models the page offers for live streams, segments and stories (studio/web/js/catalog.js),
// against the real catalog. The fastvideo lists follow fv-serve's rule (fastvideo-rs
// `SegPath::of`: a causal model, or a clip model with image to video); on an RTX PRO 6000 pod
// (2026-12-12) fasth3-trim-nvfp4, fasth3-v2-nvfp4, wan14b-plug-4step and fastwan21-1.3b each had
// their segments refused with "can neither stream causally nor build image-anchored clips"; the
// first three's live streams played.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import catalog from "../../catalog/catalog.json" with { type: "json" };
import { liveOk, segmentsOk, storyOk, unfitReason, modelById } from "../web/js/catalog.js";

const offered = (ok) => catalog.models.filter((m) => !m.hidden && ok(m)).map((m) => m.id).sort();

describe("modes by model", () => {
  test("segments and stories: chaining H3 models and the fastvideo models fv-serve can chain", () => {
    const want = [
      "h3-plug4", "h3-turbo4", "h3-turbo8", "h3", "h3-cfg",
      "fasth3-4step-vsa", "sol-h3", "fasth3-4step-vsa-480p-taeh3", "h3-lightx2v-turbo",
      "ltx25-distill-sol", "ltx25-distill-dense", "ltx25-distill-sol-nvfp4-taehv", "ltx25-distill-graph-nvfp4",
      "fastwan22-ti2v-5b", "wan22-ti2v-5b", "fastwan22-ti2v-5b-taehv",
      "sfwan21-1.3b",
    ].sort();
    assert.deepEqual(offered(segmentsOk), want);
    assert.deepEqual(offered(storyOk), want);
  });

  test("text-only clip models on fv-serve stream live but do not chain", () => {
    for (const id of ["fasth3-trim-nvfp4", "fasth3-v2-nvfp4", "wan14b-plug-4step", "fastwan21-1.3b"]) {
      const m = modelById(catalog, id);
      assert.ok(m, id);
      assert.ok(liveOk(m), `${id} streams`);
      assert.ok(!segmentsOk(m), `${id} has no segments`);
      assert.equal(unfitReason(m, "segments"), "not causal and no image-to-video task");
      assert.equal(unfitReason(m, "story"), "not causal and no image-to-video task");
      assert.equal(unfitReason(m, "live"), null);
    }
  });

  test("only SF-Wan rollouts are causal", () => {
    assert.deepEqual(catalog.models.filter((m) => m.causal).map((m) => m.id), ["sfwan21-1.3b"]);
    assert.ok(catalog.models.filter((m) => m.causal).every((m) => m.engine === "fastvideo" && m.recipe?.process === "streaming"));
  });

  test("live streams: every fastvideo model and nothing else", () => {
    assert.deepEqual(offered(liveOk), catalog.models.filter((m) => !m.hidden && m.engine === "fastvideo").map((m) => m.id).sort());
    assert.equal(unfitReason(modelById(catalog, "h3"), "live"), "streams run on fastvideo-rs");
  });

  test("the reasons on other engines are unchanged", () => {
    assert.equal(unfitReason(modelById(catalog, "fasth3-v2"), "segments"), "no first-frame task");
    assert.equal(unfitReason(modelById(catalog, "fastwan-1.3b"), "story"), "fastvideo-rs or H3 models only");
    assert.equal(unfitReason(modelById(catalog, "h3-plug4"), "story"), null);
  });
});
