// Structured logging: the Worker's one JSON line per API request (studio/log.js) and the page's
// event log (web/js/log.js).
import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import worker from "../worker.js";
import { routeOf, idsOf, levelFor, enabled, redact, record } from "../log.js";
import { createLog, filterEntries, formatLine, toJsonl, LEVELS } from "../web/js/log.js";

const ORIGIN = "https://studio.example.test";
const TOKEN = "s3cret-token";

describe("the Worker's request log", () => {
  let lines, realLog, realWarn, realError, realFetch;
  beforeEach(() => {
    lines = [];
    realLog = console.log; realWarn = console.warn; realError = console.error; realFetch = globalThis.fetch;
    const take = (s) => { try { lines.push(JSON.parse(s)); } catch { /* not ours */ } };
    console.log = take; console.warn = take; console.error = take;
  });
  afterEach(() => { console.log = realLog; console.warn = realWarn; console.error = realError; globalThis.fetch = realFetch; });

  const env = (extra = {}) => ({ RUNPOD_API_KEY: "rp_key", RUNPOD_ENDPOINT_ID: "ep123", STUDIO_TOKEN: TOKEN, UPLOADS: { put: async () => ({}), list: async () => ({ objects: [] }), get: async () => null }, ASSETS: { fetch: async () => new Response("asset") }, ...extra });
  const req = (path, { method = "GET", body, auth = true, headers = {} } = {}) => new Request(ORIGIN + path, {
    method, headers: { ...(auth ? { Authorization: `Bearer ${TOKEN}` } : {}), ...(body ? { "Content-Type": "application/json", Origin: ORIGIN } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });

  test("routes are templates, so the log groups by route and not by id", () => {
    assert.equal(routeOf("/api/jobs"), "/api/jobs");
    assert.equal(routeOf("/api/jobs/abc-123"), "/api/jobs/:id");
    assert.equal(routeOf("/api/jobs/pod_9/cancel"), "/api/jobs/:id/cancel");
    assert.equal(routeOf("/api/pod/warm"), "/api/pod/warm");
    assert.equal(routeOf("/api/pod/warm/h3-plug4"), "/api/pod/warm/:model");
    assert.equal(routeOf("/api/segments/streams/str_1"), "/api/segments/streams/:id");
    assert.equal(routeOf("/api/segments/seg_1"), "/api/segments/:id");
    assert.equal(routeOf("/api/story/snapshots"), "/api/story/snapshots");
    assert.equal(routeOf("/api/story/story_1/events"), "/api/story/:id/events");
    assert.equal(routeOf("/api/streams/s1/commands"), "/api/streams/:id/commands");
    assert.deepEqual(idsOf("/api/jobs/pod_9/cancel"), { job: "pod_9" });
    assert.deepEqual(idsOf("/api/pod/warm/h3-plug4"), { model: "h3-plug4" });
    assert.deepEqual(idsOf("/api/story/story_1/ack"), { story: "story_1" });
    assert.deepEqual(idsOf("/api/health"), {});
  });

  test("levels: failures are loud, changes are info, polls are debug", () => {
    assert.equal(levelFor("GET", 200), "debug");
    assert.equal(levelFor("POST", 202), "info");
    assert.equal(levelFor("DELETE", 200), "info");
    assert.equal(levelFor("GET", 404), "warn");
    assert.equal(levelFor("POST", 401), "warn");
    assert.equal(levelFor("GET", 502), "error");
    assert.equal(enabled("debug", undefined), false);
    assert.equal(enabled("info", undefined), true);
    assert.equal(enabled("debug", "debug"), true);
    assert.equal(enabled("warn", "error"), false);
    assert.equal(enabled("info", "nonsense"), true);
  });

  test("secrets never reach a record; long values are cut", () => {
    const r = redact({ model: "h3", token: "abc", Authorization: "Bearer x", api_key: "k", nested: { secret: "s", ok: 1 }, long: "x".repeat(900), none: undefined });
    assert.deepEqual(Object.keys(r).sort(), ["Authorization", "api_key", "long", "model", "nested", "token"]);
    assert.equal(r.token, "[redacted]"); assert.equal(r.Authorization, "[redacted]"); assert.equal(r.api_key, "[redacted]");
    assert.deepEqual(r.nested, { secret: "[redacted]", ok: 1 });
    assert.equal(r.long.length, 401); assert.ok(r.long.endsWith("…"));
    const rec = record("info", "x.y", { a: 1 }, 1_700_000_000_000);
    assert.deepEqual(rec, { ts: "2023-11-14T22:13:20.000Z", level: "info", event: "x.y", a: 1 });
  });

  test("a submitted job is one info line with its id, model and timing, and the answer carries the request id", async () => {
    globalThis.fetch = async () => new Response(JSON.stringify({ id: "rp-1", status: "IN_QUEUE" }), { status: 200 });
    const r = await worker.fetch(req("/api/jobs", { method: "POST", body: { engine: "h3", model: "fasth3-v2", task: "t2v", prompt: "a fox" }, headers: { "cf-ray": "ray-42" } }), env());
    assert.equal(r.status, 202);
    assert.equal(r.headers.get("X-Request-Id"), "ray-42");
    assert.equal(lines.length, 1);
    const l = lines[0];
    assert.equal(l.event, "http.request"); assert.equal(l.level, "info");
    assert.equal(l.method, "POST"); assert.equal(l.route, "/api/jobs"); assert.equal(l.status, 202); assert.equal(l.rid, "ray-42");
    assert.equal(l.job, "rp-1"); assert.equal(l.backend, "serverless"); assert.equal(l.engine, "h3"); assert.equal(l.model, "fasth3-v2"); assert.equal(l.task, "t2v");
    assert.equal(typeof l.ms, "number"); assert.ok(!Number.isNaN(Date.parse(l.ts)));
    assert.ok(!JSON.stringify(l).includes(TOKEN) && !JSON.stringify(l).includes("rp_key") && !JSON.stringify(l).includes("a fox"));
  });

  test("a poll is silent at the default level and logged at debug; a failure is always logged with its cause", async () => {
    globalThis.fetch = async () => new Response(JSON.stringify({ id: "rp-1", status: "IN_PROGRESS", output: { stage: "denoising" } }), { status: 200 });
    await worker.fetch(req("/api/jobs/rp-1"), env());
    assert.equal(lines.length, 0);
    await worker.fetch(req("/api/jobs/rp-1"), env({ LOG_LEVEL: "debug" }));
    assert.equal(lines.length, 1);
    assert.equal(lines[0].level, "debug"); assert.equal(lines[0].route, "/api/jobs/:id"); assert.equal(lines[0].job, "rp-1");
    lines.length = 0;
    const r = await worker.fetch(req("/api/jobs/rp-1", { auth: false }), env());
    assert.equal(r.status, 401);
    assert.equal(lines.length, 1);
    assert.equal(lines[0].level, "warn"); assert.equal(lines[0].status, 401); assert.match(lines[0].error, /unlock/);
    lines.length = 0;
    globalThis.fetch = async () => { throw new Error("connect refused"); };
    const bad = await worker.fetch(req("/api/health"), env());
    assert.equal(bad.status, 502);
    assert.equal(lines[0].level, "error"); assert.match(lines[0].error, /RunPod unreachable/);
    assert.ok(bad.headers.get("X-Request-Id"));
  });

  test("static assets are not logged", async () => {
    const r = await worker.fetch(new Request(ORIGIN + "/studio.css"), env());
    assert.equal(await r.text(), "asset");
    assert.equal(lines.length, 0);
  });
});

describe("the page's event log", () => {
  const clock = () => { let t = Date.parse("2026-12-13T10:00:00.000Z"); return () => (t += 250); };

  test("entries are records with a sequence, a level, a source and an event; the ring keeps the newest", () => {
    const log = createLog({ max: 3, now: clock() });
    const seen = [];
    const off = log.subscribe((e) => seen.push(e.seq));
    log.info("job", "job.submitted", "Submitted rp-1", { job: "rp-1", model: "fasth3-v2" });
    log.debug("api", "request.ok", "GET /api/health 200", { status: 200, ms: 12 });
    log.warn("api", "request.failed", "GET /api/jobs/x 404", { status: 404 });
    log.error("job", "job.failed", "rp-1 failed: out of memory", { job: "rp-1" });
    off();
    log.info("ui", "view.changed", "Queue");
    const e = log.entries();
    assert.equal(e.length, 3);
    assert.deepEqual(e.map((x) => x.seq), [3, 4, 5]);
    assert.deepEqual(seen, [1, 2, 3, 4]);
    assert.deepEqual(e[1], { seq: 4, ts: "2026-12-13T10:00:01.000Z", level: "error", source: "job", event: "job.failed", msg: "rp-1 failed: out of memory", job: "rp-1" });
    assert.deepEqual(log.counts(), { debug: 0, info: 1, warn: 1, error: 1 });
    log.clear();
    assert.equal(log.entries().length, 0);
  });

  test("fields are redacted and a field cannot overwrite the record's own keys", () => {
    const log = createLog({ now: clock() });
    const e = log.info("api", "request.ok", "ok", { token: "t", level: "debug", seq: 99, ms: 3 });
    assert.equal(e.level, "info"); assert.equal(e.seq, 1); assert.equal(e.token, "[redacted]"); assert.equal(e.ms, 3);
  });

  test("the log survives a reload through its store and drops what it cannot parse", () => {
    const mem = new Map();
    const store = { get: (k) => mem.get(k) ?? null, set: (k, v) => mem.set(k, v) };
    const a = createLog({ now: clock(), store, key: "k" });
    a.info("job", "job.submitted", "one"); a.warn("pod", "pod.state", "two");
    const b = createLog({ now: clock(), store, key: "k" });
    assert.deepEqual(b.entries().map((x) => x.msg), ["one", "two"]);
    assert.equal(b.info("job", "x", "three").seq, 3);
    mem.set("k", "{not json");
    assert.equal(createLog({ store, key: "k" }).entries().length, 0);
  });

  test("filters: a floor level, a source, and words matched anywhere in the record", () => {
    const log = createLog({ now: clock() });
    log.debug("api", "request.ok", "GET /api/health 200");
    log.info("job", "phase.changed", "Denoise", { job: "rp-1", phase: "denoising" });
    log.warn("pod", "pod.state", "pod p1 is exited");
    log.error("job", "job.failed", "rp-2 failed", { job: "rp-2" });
    const all = log.entries();
    assert.deepEqual(filterEntries(all, { level: "info" }).map((e) => e.seq), [2, 3, 4]);
    assert.deepEqual(filterEntries(all, { level: "warn" }).map((e) => e.seq), [3, 4]);
    assert.deepEqual(filterEntries(all, { source: "job" }).map((e) => e.seq), [2, 4]);
    assert.deepEqual(filterEntries(all, { text: "rp-1 denois" }).map((e) => e.seq), [2]);
    assert.deepEqual(filterEntries(all, { level: "debug", source: "", text: "" }).length, 4);
    assert.deepEqual(LEVELS, ["debug", "info", "warn", "error"]);
  });

  test("a line for people and JSON lines for machines", () => {
    const log = createLog({ now: clock() });
    const e = log.info("job", "phase.changed", "Denoise 3 / 8", { job: "rp-1" });
    assert.equal(formatLine(e), "10:00:00.250 info  job    phase.changed  Denoise 3 / 8");
    log.error("api", "request.failed", "boom");
    const out = toJsonl(log.entries()).split("\n");
    assert.equal(out.length, 2);
    assert.deepEqual(JSON.parse(out[0]), e);
  });
});
