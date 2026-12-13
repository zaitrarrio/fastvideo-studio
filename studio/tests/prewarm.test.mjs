import { test } from "node:test";
import assert from "node:assert/strict";
import { prewarmBlock, prewarmKey, isBusyRefusal, bootPrewarm, WARM_ENGINES } from "../web/js/prewarm.js";
import { podEnv, podPrewarm } from "../worker.js";
import catalog from "../../catalog/catalog.json" with { type: "json" };

const idle = (over = {}) => ({
  enabled: true, locked: false, backend: "pod", podReady: true, podId: "p1", model: { id: "h3-plug4", engine: "h3" }, unfit: false,
  busy: false, warming: false, prewarming: null, activeJobs: 0, stream: false, segment: false, story: false, done: null, ...over,
});

test("an idle, ready pod warms the picked model", () => {
  assert.equal(prewarmBlock(idle()), "");
  for (const engine of WARM_ENGINES) assert.equal(prewarmBlock(idle({ model: { id: "m", engine } })), "");
});

test("nothing is warmed while anything runs", () => {
  for (const over of [{ busy: true }, { warming: true }, { prewarming: "h3-turbo4" }, { activeJobs: 1 }, { stream: true }, { segment: true }, { story: true }]) {
    assert.notEqual(prewarmBlock(idle(over)), "", JSON.stringify(over));
  }
});

test("not off a pod, not before it is ready, not when switched off or locked", () => {
  for (const over of [{ enabled: false }, { locked: true }, { backend: "serverless" }, { podReady: false }, { model: null }, { model: { id: "x", engine: "prompt" } }, { model: { id: "x", engine: "h3", hidden: true } }, { unfit: true }]) {
    assert.notEqual(prewarmBlock(idle(over)), "", JSON.stringify(over));
  }
});

test("a model is warmed once per pod; another pod or model is warmed again", () => {
  assert.equal(prewarmBlock(idle({ done: prewarmKey("p1", "h3-plug4") })), "already warmed");
  assert.equal(prewarmBlock(idle({ done: prewarmKey("p0", "h3-plug4") })), "");
  assert.equal(prewarmBlock(idle({ done: prewarmKey("p1", "h3-turbo4") })), "");
});

test("the pod's 409 is a quiet refusal", () => {
  assert.equal(isBusyRefusal({ status: 409 }), true);
  assert.equal(isBusyRefusal({ status: 502 }), false);
  assert.equal(isBusyRefusal(null), false);
});

test("a new pod is told the picked model", () => {
  assert.deepEqual(bootPrewarm({ id: "ltx25-rs", engine: "ltx" }), ["ltx25-rs"]);
  assert.deepEqual(bootPrewarm({ id: "ltx25-rs", engine: "ltx" }, false), []);
  assert.deepEqual(bootPrewarm(null), []);
  assert.deepEqual(bootPrewarm({ id: "x", engine: "prompt" }), []);
});

test("the Worker hands the pod its boot pre-warm list", () => {
  const settings = { image: "img", hours: 4 };
  assert.equal(podEnv({}, settings, "t", { prewarm: ["h3-plug4", "ltx25-rs"] }).STUDIO_PREWARM, "h3-plug4,ltx25-rs");
  assert.equal("STUDIO_PREWARM" in podEnv({}, settings, "t"), false);
  assert.equal("STUDIO_PREWARM" in podEnv({}, settings, "t", { prewarm: [] }), false);
});

test("the boot list comes from the request, else POD_PREWARM, and names only warmable models", () => {
  const ids = catalog.models.filter((m) => WARM_ENGINES.includes(m.engine) && !m.hidden).map((m) => m.id);
  assert.deepEqual(podPrewarm({ POD_PREWARM: `${ids[0]}, nope ${ids[1]}` }, {}), [ids[0], ids[1]]);
  assert.deepEqual(podPrewarm({ POD_PREWARM: ids[0] }, { prewarm: [ids[2], ids[2]] }), [ids[2]]);
  assert.deepEqual(podPrewarm({ POD_PREWARM: ids[0] }, { prewarm: [] }), []);
  assert.deepEqual(podPrewarm({}, {}), []);
  assert.throws(() => podPrewarm({}, { prewarm: ["nope"] }), /unwarmable/);
  assert.throws(() => podPrewarm({}, { prewarm: "h3-plug4" }), /up to three/);
  assert.throws(() => podPrewarm({}, { prewarm: ids.slice(0, 4) }), /up to three/);
});
