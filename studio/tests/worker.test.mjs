// Unit tests for studio/worker.js: `node --test studio/tests/`.
// RunPod is a fake fetch; R2 is an in-memory stub.
import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import worker, { jobIndexKey, normaliseStatus, uploadKey, podCreateBody, podEnv, podUrl, VAST_R2_SECRETS, warmPhaseText } from "../worker.js";
import { RUNPOD_GPUS, vastQuery } from "../providers.js";
import catalog from "../../catalog/catalog.json" with { type: "json" };

const ORIGIN = "https://studio.example.test";
const TOKEN = "s3cret-token";

class FakeR2 {
  constructor() { this.objects = new Map(); }
  async put(key, body, opts) {
    const buf = body instanceof ArrayBuffer ? body : await new Response(body).arrayBuffer();
    this.objects.set(key, { body: buf, opts });
    return { key };
  }
  async get(key) {
    const o = this.objects.get(key);
    return o ? { text: async () => new TextDecoder().decode(o.body) } : null;
  }
  async delete(key) { this.objects.delete(key); }
  // R2's list: keys in order, customMetadata when asked for.
  async list({ prefix = "", limit = 1000, include = [] } = {}) {
    const keys = [...this.objects.keys()].filter((k) => k.startsWith(prefix)).sort().slice(0, limit);
    return { objects: keys.map((key) => ({ key, ...(include.includes("customMetadata") ? { customMetadata: { ...(this.objects.get(key).opts?.customMetadata || {}) } } : {}) })), truncated: false };
  }
}

function env(extra = {}) {
  return {
    RUNPOD_API_KEY: "rp_key", RUNPOD_ENDPOINT_ID: "ep123", STUDIO_TOKEN: TOKEN, ENDPOINT_LABEL: "test endpoint",
    UPLOADS: new FakeR2(),
    ASSETS: { fetch: async () => new Response("asset", { status: 200 }) },
    ...extra,
  };
}

// A RunPod double: records calls, answers from `routes` (path suffix → body or fn).
function fakeRunpod(routes) {
  const calls = [];
  const fn = async (url, init = {}) => {
    const u = new URL(url);
    assert.equal(u.origin, "https://api.runpod.ai");
    assert.equal(init.headers.Authorization, "Bearer rp_key");
    const path = u.pathname.replace("/v2/ep123", "");
    calls.push({ path, method: init.method || "GET", body: init.body ? JSON.parse(init.body) : undefined, signal: init.signal });
    const hit = Object.entries(routes).find(([p]) => path === p || path.startsWith(p));
    if (!hit) return new Response(JSON.stringify({ error: "no route " + path }), { status: 404 });
    const v = typeof hit[1] === "function" ? hit[1](calls.at(-1)) : hit[1];
    if (v instanceof Response) return v;
    return new Response(JSON.stringify(v), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  fn.calls = calls;
  return fn;
}

function req(path, { method = "GET", body, headers = {}, auth = true, origin = ORIGIN } = {}) {
  const h = new Headers(headers);
  if (auth) h.set("Authorization", `Bearer ${TOKEN}`);
  if (origin) h.set("Origin", origin);
  if (body !== undefined && typeof body !== "string" && !(body instanceof ArrayBuffer) && !(body instanceof FormData)) {
    h.set("Content-Type", "application/json"); body = JSON.stringify(body);
  }
  return new Request(ORIGIN + path, { method, headers: h, body });
}

const realFetch = globalThis.fetch;
let rp;
beforeEach(() => { rp = fakeRunpod({}); globalThis.fetch = rp; });
afterEach(() => { globalThis.fetch = realFetch; });

describe("auth and routing", () => {
  test("the catalog is public and is the repo's file", async () => {
    const r = await worker.fetch(req("/api/catalog", { auth: false, origin: null }), env());
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("Cache-Control"), "no-store");
    const c = await r.json();
    assert.equal(c.version, catalog.version);
    assert.equal(c.models.length, catalog.models.length);
  });

  test("every other API route needs the bearer token", async () => {
    for (const [path, method] of [["/api/health", "GET"], ["/api/jobs", "POST"], ["/api/jobs/abc", "GET"], ["/api/jobs/abc/cancel", "POST"], ["/api/uploads", "POST"], ["/api/info", "POST"]]) {
      const r = await worker.fetch(req(path, { method, auth: false, body: method === "POST" ? {} : undefined }), env());
      assert.equal(r.status, 401, `${method} ${path}`);
      assert.equal(r.headers.get("Cache-Control"), "no-store");
    }
    const wrong = await worker.fetch(req("/api/health", { headers: { Authorization: "Bearer nope" }, auth: false }), env());
    assert.equal(wrong.status, 401);
    assert.equal(rp.calls.length, 0, "nothing reached RunPod");
  });

  test("a missing STUDIO_TOKEN refuses rather than opens", async () => {
    const r = await worker.fetch(req("/api/health"), env({ STUDIO_TOKEN: undefined }));
    assert.equal(r.status, 503);
  });

  test("a foreign Origin on a POST is rejected; same-origin and origin-less pass", async () => {
    rp = fakeRunpod({ "/run": { id: "j1", status: "IN_QUEUE" } }); globalThis.fetch = rp;
    const body = { engine: "h3", model: "fasth3-v2", prompt: "a fox" };
    const foreign = await worker.fetch(req("/api/jobs", { method: "POST", body, origin: "https://evil.example" }), env());
    assert.equal(foreign.status, 403);
    assert.equal(rp.calls.length, 0);
    const same = await worker.fetch(req("/api/jobs", { method: "POST", body }), env());
    assert.equal(same.status, 202);
    const none = await worker.fetch(req("/api/jobs", { method: "POST", body, origin: null }), env());
    assert.equal(none.status, 202);
  });

  test("non-API paths go to the asset binding", async () => {
    const r = await worker.fetch(new Request(ORIGIN + "/"), env());
    assert.equal(await r.text(), "asset");
  });

  test("unknown API routes are 404, wrong methods 405", async () => {
    assert.equal((await worker.fetch(req("/api/nope"), env())).status, 404);
    assert.equal((await worker.fetch(req("/api/jobs", { method: "PUT", body: {} }), env())).status, 405);
    assert.equal((await worker.fetch(req("/api/health", { method: "POST", body: {} }), env())).status, 405);
  });
});

describe("health", () => {
  test("passes the endpoint's counts through with the label", async () => {
    rp = fakeRunpod({ "/health": { jobs: { inQueue: 2, inProgress: 1 }, workers: { idle: 1, running: 1 } } }); globalThis.fetch = rp;
    const r = await worker.fetch(req("/api/health"), env());
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { label: "test endpoint", workers: { idle: 1, running: 1 }, jobs: { inQueue: 2, inProgress: 1 }, pod: { state: "none" } });
    assert.equal(rp.calls[0].path, "/health");
  });

  test("an unreachable RunPod is a 502 with a message", async () => {
    globalThis.fetch = async () => { throw new TypeError("fetch failed"); };
    const r = await worker.fetch(req("/api/health"), env());
    assert.equal(r.status, 502);
    assert.match((await r.json()).error, /unreachable/);
  });
});

describe("jobs", () => {
  test("submit maps the input to /run with the execution policy", async () => {
    rp = fakeRunpod({ "/run": { id: "job-1", status: "IN_QUEUE" } }); globalThis.fetch = rp;
    const input = { op: "generate", engine: "h3", model: "fasth3-v2", task: "t2v", prompt: "a fox", width: 1344, height: 768, frames: 124, seed: 7, options: { weights: "mxfp8" } };
    const r = await worker.fetch(req("/api/jobs", { method: "POST", body: input }), env());
    assert.equal(r.status, 202);
    assert.deepEqual(await r.json(), { id: "job-1", status: "IN_QUEUE", backend: "serverless" });
    assert.equal(rp.calls[0].path, "/run");
    assert.equal(rp.calls[0].method, "POST");
    assert.deepEqual(rp.calls[0].body, { input, policy: { executionTimeout: 1800000 } });
  });

  test("submit refuses a non-JSON body, an unknown model and an empty prompt before RunPod", async () => {
    const e = env();
    const notJson = await worker.fetch(new Request(ORIGIN + "/api/jobs", { method: "POST", headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "text/plain" }, body: "hi" }), e);
    assert.equal(notJson.status, 415);
    const unknown = await worker.fetch(req("/api/jobs", { method: "POST", body: { engine: "h3", model: "nope", prompt: "x" } }), e);
    assert.equal(unknown.status, 400);
    const empty = await worker.fetch(req("/api/jobs", { method: "POST", body: { engine: "h3", model: "fasth3-v2", prompt: " " } }), e);
    assert.equal(empty.status, 400);
    assert.equal(rp.calls.length, 0);
  });

  test("status while IN_PROGRESS carries the progress object", async () => {
    const progress = { stage: "denoising", detail: "block 3/12", step: 3, total_steps: 8, elapsed_s: 41.2, engine: "h3", model: "fasth3-v2" };
    rp = fakeRunpod({ "/status/job-1": { id: "job-1", status: "IN_PROGRESS", output: progress, delayTime: 1200, executionTime: 41000, workerId: "w1" } }); globalThis.fetch = rp;
    const r = await worker.fetch(req("/api/jobs/job-1"), env());
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { id: "job-1", status: "IN_PROGRESS", progress, delayTime: 1200, executionTime: 41000, workerId: "w1" });
  });

  test("status when COMPLETED carries the output; a refused job is FAILED", async () => {
    const output = { engine: "h3", model: "fasth3-v2", video_url: "https://r2/jobs/job-1/video.mp4", timings: { total_s: 50 } };
    rp = fakeRunpod({
      "/status/job-1": { id: "job-1", status: "COMPLETED", output, delayTime: 5, executionTime: 50000 },
      "/status/job-2": { id: "job-2", status: "COMPLETED", output: { error: "frames off the grid", where: "validate" } },
      "/status/job-3": { id: "job-3", status: "FAILED", error: "CUDA out of memory" },
      "/status/job-4": { id: "job-4", status: "IN_QUEUE" },
    }); globalThis.fetch = rp;
    const done = await (await worker.fetch(req("/api/jobs/job-1"), env())).json();
    assert.deepEqual(done, { id: "job-1", status: "COMPLETED", output, delayTime: 5, executionTime: 50000 });
    const refused = await (await worker.fetch(req("/api/jobs/job-2"), env())).json();
    assert.equal(refused.status, "FAILED");
    assert.equal(refused.error, "frames off the grid (validate)");
    const failed = await (await worker.fetch(req("/api/jobs/job-3"), env())).json();
    assert.deepEqual(failed, { id: "job-3", status: "FAILED", error: "CUDA out of memory" });
    const queued = await (await worker.fetch(req("/api/jobs/job-4"), env())).json();
    assert.deepEqual(queued, { id: "job-4", status: "IN_QUEUE" });
  });

  test("normaliseStatus maps unknown statuses to IN_QUEUE and keeps a failure message", () => {
    assert.equal(normaliseStatus("x", { status: "weird" }).status, "IN_QUEUE");
    assert.equal(normaliseStatus("x", { status: "TIMED_OUT" }).status, "TIMED_OUT");
    assert.equal(normaliseStatus("x", { status: "FAILED" }).error, "the job failed without a message");
  });

  test("cancel posts to /cancel/:id", async () => {
    rp = fakeRunpod({ "/cancel/job-1": { id: "job-1", status: "CANCELLED" } }); globalThis.fetch = rp;
    const r = await worker.fetch(req("/api/jobs/job-1/cancel", { method: "POST" }), env());
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { id: "job-1", status: "CANCELLED" });
    assert.equal(rp.calls[0].method, "POST");
    assert.equal(rp.calls[0].path, "/cancel/job-1");
  });

  test("a RunPod error status is relayed with its message", async () => {
    rp = fakeRunpod({ "/status/gone": new Response(JSON.stringify({ error: "request does not exist" }), { status: 404 }) }); globalThis.fetch = rp;
    const r = await worker.fetch(req("/api/jobs/gone"), env());
    assert.equal(r.status, 404);
    assert.match((await r.json()).error, /request does not exist/);
  });
});

describe("info", () => {
  test("runs op=info through /runsync with a timeout and returns the output", async () => {
    const out = { gpu: "NVIDIA RTX PRO 6000", driver: "580.1", sidecars: [] };
    rp = fakeRunpod({ "/runsync": { id: "sync-1", status: "COMPLETED", output: out } }); globalThis.fetch = rp;
    const r = await worker.fetch(req("/api/info", { method: "POST" }), env());
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), out);
    assert.deepEqual(rp.calls[0].body, { input: { op: "info" } });
    assert.ok(rp.calls[0].signal instanceof AbortSignal, "runsync carries a timeout signal");
  });

  test("an info job that failed is a 502", async () => {
    rp = fakeRunpod({ "/runsync": { id: "sync-1", status: "FAILED", error: "boom" } }); globalThis.fetch = rp;
    const r = await worker.fetch(req("/api/info", { method: "POST" }), env());
    assert.equal(r.status, 502);
    assert.equal((await r.json()).error, "boom");
  });
});

describe("uploads", () => {
  test("a raw body lands in R2 under uploads/<yyyy-mm>/<random>-<name>", async () => {
    const e = env();
    const bytes = new Uint8Array([1, 2, 3, 4, 5]);
    const r = await worker.fetch(req("/api/uploads", { method: "POST", body: bytes.buffer, headers: { "Content-Type": "audio/wav", "X-File-Name": "my clip (1).wav" } }), e);
    assert.equal(r.status, 201);
    const v = await r.json();
    const ym = new Date().toISOString().slice(0, 7);
    assert.match(v.r2, new RegExp(`^uploads/${ym}/[0-9a-f]{16}-my-clip-1-.wav$`));
    assert.equal(v.bytes, 5);
    assert.equal(v.mime, "audio/wav");
    const stored = e.UPLOADS.objects.get(v.r2);
    assert.deepEqual(new Uint8Array(stored.body), bytes);
    assert.equal(stored.opts.httpMetadata.contentType, "audio/wav");
    assert.equal(rp.calls.length, 0, "uploads never touch RunPod");
  });

  test("a multipart body with one file works too", async () => {
    const e = env();
    const form = new FormData();
    form.append("file", new File([new Uint8Array(10)], "draft.mp4", { type: "video/mp4" }));
    const r = await worker.fetch(req("/api/uploads", { method: "POST", body: form }), e);
    assert.equal(r.status, 201);
    const v = await r.json();
    assert.match(v.r2, /^uploads\/\d{4}-\d{2}\/[0-9a-f]{16}-draft\.mp4$/);
    assert.equal(v.bytes, 10);
    assert.equal(v.mime, "video/mp4");
  });

  test("the size cap and empty uploads are refused", async () => {
    const e = env();
    const big = new Request(ORIGIN + "/api/uploads", { method: "POST", headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "video/mp4", "X-File-Name": "x.mp4", "Content-Length": String(600 * 1024 * 1024) }, body: new Uint8Array(1) });
    assert.equal((await worker.fetch(big, e)).status, 413);
    const empty = await worker.fetch(req("/api/uploads", { method: "POST", body: new ArrayBuffer(0), headers: { "Content-Type": "image/png", "X-File-Name": "e.png" } }), e);
    assert.equal(empty.status, 400);
    assert.equal(e.UPLOADS.objects.size, 0);
  });

  test("uploadKey sanitises the name and keeps the month", () => {
    const k = uploadKey("Ünïcode name!.PNG", new Date(Date.UTC(2026, 10, 18)), "abc123");
    assert.equal(k, "uploads/2026-11/abc123-Unicode-name-.PNG");
    assert.equal(uploadKey("../../etc/passwd", new Date(Date.UTC(2026, 0, 1)), "r"), "uploads/2026-01/r-etc-passwd");
  });
});

// ---- the pod backend ---------------------------------------------------------------
// A fetch that answers RunPod's queue API (api.runpod.ai), its REST v2 and
// GraphQL (api.runpod.io: `/graphql` is a `rest` route), Vast.ai
// (console.vast.ai) and the pod itself (<id>-8000.proxy.runpod.net, or a
// trycloudflare tunnel).
function fakeWorld({ queue = {}, rest = {}, pod = {}, vast = {} } = {}) {
  const calls = [];
  const fn = async (url, init = {}) => {
    const u = new URL(url);
    const auth = init.headers?.Authorization;
    let table, path;
    if (u.origin === "https://api.runpod.ai") { assert.equal(auth, "Bearer rp_key"); table = queue; path = u.pathname.replace("/v2/ep123", ""); }
    else if (u.origin === "https://api.runpod.io") { assert.equal(auth, "Bearer rp_key"); table = rest; path = u.pathname.replace("/v2", ""); }
    else if (u.origin === "https://console.vast.ai") { assert.equal(auth, "Bearer vast_key"); table = vast; path = u.pathname.replace("/api/v0", ""); }
    else if (/-8000\.proxy\.runpod\.net$|\.trycloudflare\.com$/.test(u.host)) { table = pod; path = u.pathname; }
    else throw new Error("unexpected host " + u.host);
    const call = { host: u.host, path, search: u.search, method: init.method || "GET", body: init.body ? JSON.parse(init.body) : undefined, auth, query: u.searchParams.get("q") ? JSON.parse(u.searchParams.get("q")) : undefined };
    calls.push(call);
    const hit = Object.entries(table).find(([p]) => path === p || path.startsWith(p));
    if (!hit) return new Response(JSON.stringify({ error: "no route " + path }), { status: 404 });
    const v = typeof hit[1] === "function" ? hit[1](call) : hit[1];
    if (v instanceof Response) return v;
    return new Response(JSON.stringify(v), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  fn.calls = calls;
  return fn;
}

describe("the queue", () => {
  const input = (prompt) => ({ engine: "h3", model: "fasth3-v2", task: "t2v", prompt });
  const POD_REC = { provider: "runpod", id: "p1", url: "https://p1-8000.proxy.runpod.net", token: "t".repeat(32) };
  const withPod = (e) => e.UPLOADS.put("studio/pod.json", JSON.stringify(POD_REC));

  test("lists every job the studio started, newest first, with RunPod's live status and the pod's queue", async () => {
    const e = env();
    let n = 0;
    globalThis.fetch = fakeWorld({ queue: { "/run": () => ({ id: `job-${++n}`, status: "IN_QUEUE" }) } });
    for (const p of ["a fox", "a heron", "a crane", "an owl"]) {
      assert.equal((await worker.fetch(req("/api/jobs", { method: "POST", body: input(p) }), e)).status, 202);
      await new Promise((r) => setTimeout(r, 2)); // distinct submission times
    }
    await withPod(e);
    const world = fakeWorld({
      queue: {
        "/status/job-1": { id: "job-1", status: "COMPLETED", output: { video_url: "https://r2/v.mp4" } },
        "/status/job-2": { id: "job-2", status: "IN_PROGRESS", output: { stage: "denoising", elapsed_s: 3 } },
        "/status/job-3": { id: "job-3", status: "IN_QUEUE" },
        "/status/job-4": new Response(JSON.stringify({ error: "request does not exist" }), { status: 404 }),
        "/health": { jobs: { inQueue: 3, inProgress: 1 }, workers: { running: 1 } },
      },
      pod: { "/jobs": { jobs: [{ id: "abc-1", status: "IN_QUEUE", submitted: Date.now() / 1000 + 5, model: "fasth3-v2", engine: "h3", prompt: "on the pod", position: 1 }] } },
    });
    globalThis.fetch = world;
    const r = await worker.fetch(req("/api/jobs"), e);
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.deepEqual(body.errors, {});
    assert.deepEqual(body.endpoint, { inQueue: 3, inProgress: 1 });
    assert.deepEqual(body.jobs.map((j) => [j.id, j.backend, j.status]), [
      ["pod_abc-1", "pod", "IN_QUEUE"], ["job-4", "serverless", "EXPIRED"], ["job-3", "serverless", "IN_QUEUE"],
      ["job-2", "serverless", "IN_PROGRESS"], ["job-1", "serverless", "COMPLETED"],
    ]);
    assert.equal(body.jobs[0].position, 1);
    assert.equal(body.jobs[3].stage, "denoising");
    assert.equal(body.jobs[3].prompt, "a heron");
    assert.equal(body.jobs[3].model, "fasth3-v2");
    // A finished job is written back and not asked again.
    world.calls.length = 0;
    await worker.fetch(req("/api/jobs"), e);
    const asked = world.calls.filter((c) => c.path.startsWith("/status/")).map((c) => c.path).sort();
    assert.deepEqual(asked, ["/status/job-2", "/status/job-3"]);
  });

  test("an entry older than 7 days is dropped; an unreachable pod is an error beside the list", async () => {
    const e = env();
    await e.UPLOADS.put(jobIndexKey("old", Date.now() - 8 * 86_400_000), "", { customMetadata: { id: "old", status: "COMPLETED", submitted: String(Date.now() - 8 * 86_400_000) } });
    await e.UPLOADS.put(jobIndexKey("new", Date.now()), "", { customMetadata: { id: "new", status: "FAILED", submitted: String(Date.now()) } });
    await withPod(e);
    globalThis.fetch = fakeWorld({ queue: { "/health": { jobs: {} } }, pod: { "/jobs": new Response("bad gateway", { status: 502 }) } });
    const body = await (await worker.fetch(req("/api/jobs"), e)).json();
    assert.deepEqual(body.jobs.map((j) => j.id), ["new"]);
    assert.match(body.errors.pod, /502/);
    assert.equal([...e.UPLOADS.objects.keys()].some((k) => k.endsWith("-old")), false);
  });

  test("clear purges RunPod's queue and the pod's; running=1 stops the running jobs too", async () => {
    const e = env();
    globalThis.fetch = fakeWorld({ queue: { "/run": (c) => ({ id: c.body.input.prompt === "a fox" ? "job-1" : "job-2", status: "IN_QUEUE" }) } });
    await worker.fetch(req("/api/jobs", { method: "POST", body: input("a fox") }), e);
    await worker.fetch(req("/api/jobs", { method: "POST", body: input("a heron") }), e);
    await withPod(e);
    const world = fakeWorld({
      queue: {
        "/status/job-1": { id: "job-1", status: "IN_PROGRESS" },
        "/status/job-2": { id: "job-2", status: "IN_QUEUE" },
        "/purge-queue": { removed: 1, status: "completed" },
        "/cancel/job-1": { id: "job-1", status: "CANCELLED" },
      },
      pod: { "/jobs": (c) => (c.method === "DELETE" ? { cancelled: ["a-1", "a-2"], stopped: c.search === "?running=1" ? ["a-0"] : [] } : { jobs: [] }) },
    });
    globalThis.fetch = world;
    let r = await worker.fetch(req("/api/jobs", { method: "DELETE" }), e);
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { serverless: { removed: 1, stopped: [] }, pod: { cancelled: ["pod_a-1", "pod_a-2"], stopped: [] } });
    assert.equal(world.calls.some((c) => c.path.startsWith("/cancel/")), false, "running jobs are left alone");
    // The purged job reads CANCELLED at once.
    const meta = [...e.UPLOADS.objects.entries()].filter(([k]) => k.startsWith("studio/jobs/")).map(([, o]) => o.opts.customMetadata);
    assert.equal(meta.find((m) => m.id === "job-2").status, "CANCELLED");
    r = await worker.fetch(req("/api/jobs?running=1&backend=all", { method: "DELETE" }), e);
    assert.deepEqual(await r.json(), { serverless: { removed: 1, stopped: ["job-1"] }, pod: { cancelled: ["pod_a-1", "pod_a-2"], stopped: ["pod_a-0"] } });
    // One side only; a bad backend is refused; a foreign origin is refused.
    world.calls.length = 0;
    r = await worker.fetch(req("/api/jobs?backend=pod", { method: "DELETE" }), e);
    assert.deepEqual(Object.keys(await r.json()), ["pod"]);
    assert.equal(world.calls.some((c) => c.path === "/purge-queue"), false);
    assert.equal((await worker.fetch(req("/api/jobs?backend=nope", { method: "DELETE" }), e)).status, 400);
    assert.equal((await worker.fetch(req("/api/jobs", { method: "DELETE", origin: "https://evil.example" }), e)).status, 403);
  });

  test("clearing the pod with no pod is 409; an older pod image is cleared job by job", async () => {
    const e = env();
    globalThis.fetch = fakeWorld();
    assert.equal((await worker.fetch(req("/api/jobs?backend=pod", { method: "DELETE" }), e)).status, 409);
    await withPod(e);
    const world = fakeWorld({
      pod: {
        "/jobs/q1/cancel": { id: "q1", status: "CANCELLED" },
        "/jobs/r1/cancel": { id: "r1", status: "IN_PROGRESS" },
        "/jobs": (c) => (c.method === "DELETE" ? new Response(JSON.stringify({ error: "method not allowed" }), { status: 405 })
          : { jobs: [{ id: "r1", status: "IN_PROGRESS" }, { id: "q1", status: "IN_QUEUE" }, { id: "d1", status: "COMPLETED" }] }),
      },
    });
    globalThis.fetch = world;
    let r = await worker.fetch(req("/api/jobs?backend=pod", { method: "DELETE" }), e);
    assert.deepEqual(await r.json(), { pod: { cancelled: ["pod_q1"], stopped: [] } });
    r = await worker.fetch(req("/api/jobs?backend=pod&running=1", { method: "DELETE" }), e);
    assert.deepEqual(await r.json(), { pod: { cancelled: ["pod_q1"], stopped: ["pod_r1"] } });
  });

  test("cancelling one job marks its entry", async () => {
    const e = env();
    globalThis.fetch = fakeWorld({ queue: { "/run": { id: "job-9", status: "IN_QUEUE" }, "/cancel/job-9": { id: "job-9", status: "CANCELLED" } } });
    await worker.fetch(req("/api/jobs", { method: "POST", body: input("a fox") }), e);
    await worker.fetch(req("/api/jobs/job-9/cancel", { method: "POST" }), e);
    const body = await (await worker.fetch(req("/api/jobs"), e)).json();
    assert.equal(body.jobs[0].status, "CANCELLED");
  });
});

describe("pod backend", () => {
  const podEnvVars = { POD_IMAGE: "ghcr.io/x/studio:sha-1", STUDIO_R2_ENDPOINT: "https://acct.r2.cloudflarestorage.com", CLOUDFLARE_ACCOUNT_ID: "cf1", CLOUDFLARE_API_TOKEN: "cf-tok" };

  test("the create body is RunPod REST v2's shape with the serve command and the endpoint's env", () => {
    const e = env(podEnvVars);
    const body = podCreateBody(e, { image: "img", gpu: "GPU X", dc: "EU-RO-1", volume: "vol1", disk: 300, hours: 4, minCuda: "13.0", minRamGb: 150 }, "tok", "studio-pod-1");
    assert.deepEqual(Object.keys(body).sort(), ["cloud", "cmd", "dataCenterIds", "disk", "env", "gpu", "image", "mounts", "name", "ports"]);
    assert.deepEqual(body.gpu, { id: "GPU X", count: 1, minCudaVersion: "13.0", minRamPerGpu: 150 });
    assert.deepEqual(body.cmd, ["serve"]);
    assert.deepEqual(body.mounts, { network: [{ volumeId: "vol1", path: "/runpod-volume" }] });
    assert.equal(body.env.STUDIO_SERVE_TOKEN, "tok");
    assert.equal(body.env.STUDIO_POD_HOURS, "4");
    assert.equal(body.env.RUNPOD_API_KEY, "rp_key");
    assert.equal(body.env.FV_R2_ACCESS_KEY_ID, "{{ RUNPOD_SECRET_fv_r2_access_key_id }}");
    assert.equal(body.env.STUDIO_R2_ENDPOINT, "https://acct.r2.cloudflarestorage.com");
    assert.equal(body.env.FV_CF_STREAM_API_TOKEN, "cf-tok");
    assert.equal(podEnv(env(), { image: "i", hours: 2 }, "t").FV_CF_ACCOUNT_ID, undefined);
    assert.equal(podUrl("abc"), "https://abc-8000.proxy.runpod.net");
  });

  test("no pod: status says none, jobs for the pod are 409, delete is 404", async () => {
    const e = env(podEnvVars);
    globalThis.fetch = fakeWorld();
    let r = await worker.fetch(req("/api/pod"), e);
    assert.deepEqual(await r.json(), { state: "none" });
    r = await worker.fetch(req("/api/jobs", { method: "POST", body: { backend: "pod", engine: "h3", model: catalog.models[0].id, prompt: "a fox" } }), e);
    assert.equal(r.status, 409);
    r = await worker.fetch(req("/api/pod", { method: "DELETE" }), e);
    assert.equal(r.status, 404);
    r = await worker.fetch(req("/api/jobs", { method: "POST", body: { backend: "nope", engine: "h3", model: catalog.models[0].id, prompt: "a fox" } }), e);
    assert.equal(r.status, 400);
  });

  test("the live writer: the pod is told where it is, and only the pod's token may ask it", async () => {
    const made = async (over) => {
      const e = env({ ...podEnvVars, ...over });
      const world = fakeWorld({ rest: { "/pods": () => ({ id: "p1", status: "PROVISIONING" }) } });
      globalThis.fetch = world;
      const r = await worker.fetch(req("/api/pod", { method: "POST", body: {} }), e);
      assert.equal(r.status, 201, await r.text());
      return { e, sent: world.calls.find((c) => c.path === "/pods" && c.method === "POST").body.env };
    };
    assert.equal("STUDIO_LIVE_WRITER_URL" in (await made({})).sent, false);
    assert.equal("STUDIO_LIVE_WRITER_URL" in (await made({ ANTHROPIC_API_KEY: "ak", LIVE_WRITER_MODEL: "local" })).sent, false);
    const { e, sent } = await made({ ANTHROPIC_API_KEY: "ak", PUBLIC_URL: "https://studio.example.test/" });
    assert.equal(sent.STUDIO_LIVE_WRITER_URL, "https://studio.example.test/api/live/writer");
    assert.equal(JSON.stringify(sent).includes("ak\""), false, "the model key stays on the Worker");

    e.__fetch = async () => new Response(JSON.stringify({ id: "m", type: "message", role: "assistant", content: [{ type: "text", text: "{}" }], stop_reason: "end_turn", usage: {} }), { headers: { "content-type": "application/json" } });
    const ask = (token, body = { messages: [{ role: "system", content: "s" }, { role: "user", content: "u" }] }) =>
      worker.fetch(req("/api/live/writer", { method: "POST", body, auth: false, origin: null, headers: { Authorization: `Bearer ${token}` } }), e);
    let r = await ask(sent.STUDIO_SERVE_TOKEN);
    assert.equal(r.status, 200);
    assert.equal((await r.json()).choices[0].message.content, "{}");
    assert.equal((await ask(e.STUDIO_TOKEN)).status, 401);
    assert.equal((await ask("")).status, 401);
    assert.equal((await ask(sent.STUDIO_SERVE_TOKEN, { messages: [] })).status, 400);
    r = await worker.fetch(req("/api/live/writer"), e);
    assert.equal(r.status, 405);
  });

  test("create records the pod, status joins RunPod's state with the pod's health, delete terminates", async () => {
    const e = env(podEnvVars);
    const world = fakeWorld({
      rest: {
        "/pods/p1": (c) => c.method === "DELETE" ? new Response(null, { status: 204 }) : { id: "p1", status: "RUNNING", cost: 3.69, dataCenterId: "EU-RO-1", gpu: { id: "NVIDIA RTX PRO 6000 Blackwell Server Edition", count: 1 } },
        "/pods": (c) => { assert.equal(c.method, "POST"); return { id: "p1", status: "PROVISIONING", cost: 3.69 }; },
      },
      pod: { "/health": { ok: true, mode: "pod", busy: false, queued: 0, jobs_done: 2 } },
    });
    globalThis.fetch = world;
    let r = await worker.fetch(req("/api/pod", { method: "POST", body: { hours: 2 } }), e);
    const created = await r.json();
    assert.equal(r.status, 201, JSON.stringify(created));
    assert.equal(created.id, "p1"); assert.equal(created.state, "provisioning"); assert.equal(created.hours, 2);
    const create = world.calls.find((c) => c.path === "/pods" && c.method === "POST");
    assert.equal(create.body.image, "ghcr.io/x/studio:sha-1");
    assert.equal(create.body.env.STUDIO_POD_HOURS, "2");
    assert.match(create.body.name, /^studio-pod-\d{12}$/);
    const rec = JSON.parse(new TextDecoder().decode(e.UPLOADS.objects.get("studio/pod.json").body));
    assert.equal(rec.id, "p1"); assert.equal(rec.url, "https://p1-8000.proxy.runpod.net"); assert.equal(rec.token.length, 32);
    // A second create while one exists is 409.
    r = await worker.fetch(req("/api/pod", { method: "POST" }), e);
    assert.equal(r.status, 409);
    // Status.
    r = await worker.fetch(req("/api/pod"), e);
    const st = await r.json();
    assert.equal(st.state, "running"); assert.equal(st.ready, true); assert.equal(st.health.jobs_done, 2); assert.equal(st.cost, 3.69);
    assert.equal(world.calls.find((c) => c.path === "/health").auth, `Bearer ${rec.token}`);
    assert.equal(st.token, undefined);
    // Health carries the pod summary.
    globalThis.fetch = fakeWorld({ queue: { "/health": { workers: { idle: 1 }, jobs: {} } }, rest: { "/pods/p1": { id: "p1", status: "EXITED" } } });
    r = await worker.fetch(req("/api/health"), e);
    assert.equal((await r.json()).pod.state, "exited");
    // Delete.
    globalThis.fetch = world;
    r = await worker.fetch(req("/api/pod", { method: "DELETE" }), e);
    assert.deepEqual(await r.json(), { state: "terminated", provider: "runpod", id: "p1" });
    assert.equal(e.UPLOADS.objects.has("studio/pod.json"), false);
  });

  test("options name the providers with a key, the RunPod GPU list, the volume and the defaults", async () => {
    let r = await worker.fetch(req("/api/pod/options"), env(podEnvVars));
    let o = await r.json();
    assert.deepEqual(o.providers, { runpod: true, vast: false });
    assert.deepEqual(o.gpus, RUNPOD_GPUS);
    assert.equal(o.gpus[0].measured, true);
    assert.deepEqual(o.volume, { id: "bz0ofkfx45", dc: "EU-RO-1" });
    assert.equal(o.defaults.gpu, "NVIDIA RTX PRO 6000 Blackwell Server Edition");
    assert.equal(o.defaults.hours, 4); assert.equal(o.defaults.max_hours, 24); assert.equal(o.defaults.min_ram_gb, 150);
    assert.equal(o.vast.r2_secrets, false);
    r = await worker.fetch(req("/api/pod/options"), env({ ...podEnvVars, VAST_API_KEY: "vast_key", ...Object.fromEntries(VAST_R2_SECRETS.map((k) => [k, "x"])) }));
    o = await r.json();
    assert.deepEqual(o.providers, { runpod: true, vast: true }); assert.equal(o.vast.r2_secrets, true);
  });

  test("RunPod offers: the GPU list priced by RunPod's gpuTypes, with the stock at the volume's data centre", async () => {
    const e = env(podEnvVars);
    const world = fakeWorld({
      rest: {
        "/graphql": (c) => {
          assert.match(c.body.query, /gpuTypes/); assert.match(c.body.query, /dataCenterId: "EU-RO-1"/);
          return { data: { gpuTypes: [
            { id: "NVIDIA RTX PRO 6000 Blackwell Server Edition", memoryInGb: 96, securePrice: 3.9, s: { uninterruptablePrice: 3.69, stockStatus: "High" }, v: { uninterruptablePrice: 3.69, stockStatus: "Low" } },
            { id: "NVIDIA GeForce RTX 4090", memoryInGb: 24, securePrice: 0.69, s: { uninterruptablePrice: 0.59, stockStatus: "Medium" }, v: null },
            { id: "NVIDIA A40", memoryInGb: 48, securePrice: 0.4, s: null, v: null },
          ] } };
        },
      },
    });
    globalThis.fetch = world;
    const r = await worker.fetch(req("/api/offers?provider=runpod"), e);
    const { provider, offers } = await r.json();
    assert.equal(provider, "runpod");
    assert.equal(offers.length, RUNPOD_GPUS.length, "every catalog GPU is listed, priced or not");
    const six = offers.find((o) => o.gpu === "NVIDIA RTX PRO 6000 Blackwell Server Edition");
    assert.equal(six.price_per_hour, 3.69); assert.equal(six.stock, "High"); assert.equal(six.volume_stock, "Low"); assert.equal(six.volume_dc, "EU-RO-1"); assert.equal(six.measured, true); assert.equal(six.fits, true);
    const k = offers.find((o) => o.gpu === "NVIDIA GeForce RTX 4090");
    assert.equal(k.price_per_hour, 0.59); assert.equal(k.volume_stock, null);
    const h = offers.find((o) => o.gpu === "NVIDIA H200");
    assert.equal(h.price_per_hour, null); assert.equal(h.stock, null); assert.equal(h.vram_gb, 141);
    assert.equal(offers.some((o) => o.gpu === "NVIDIA A40"), false, "a GPU not in the list is not offered");
    // An unknown provider is a 400; a GraphQL error is a 502 with its message.
    assert.equal((await worker.fetch(req("/api/offers?provider=aws"), e)).status, 400);
    globalThis.fetch = fakeWorld({ rest: { "/graphql": { errors: [{ message: "Unauthorized" }] } } });
    const bad = await worker.fetch(req("/api/offers?provider=runpod"), e);
    assert.equal(bad.status, 502); assert.match((await bad.json()).error, /Unauthorized/);
  });

  test("a RunPod pod on a chosen GPU without the volume: no mount, no data centre; an unknown GPU is a 400", async () => {
    const e = env(podEnvVars);
    const world = fakeWorld({ rest: { "/pods": (c) => { assert.equal(c.method, "POST"); return { id: "p2", status: "PROVISIONING", cost: 0.59 }; } } });
    globalThis.fetch = world;
    let r = await worker.fetch(req("/api/pod", { method: "POST", body: { provider: "runpod", gpu: "NVIDIA GeForce RTX 4090", volume: false, hours: 1, label: "kitchen 4090" } }), e);
    const created = await r.json();
    assert.equal(r.status, 201, JSON.stringify(created));
    assert.equal(created.provider, "runpod"); assert.equal(created.gpu, "NVIDIA GeForce RTX 4090"); assert.equal(created.volume, false); assert.equal(created.dc, null); assert.equal(created.url_known, true);
    const create = world.calls.find((c) => c.path === "/pods" && c.method === "POST");
    assert.equal(create.body.gpu.id, "NVIDIA GeForce RTX 4090");
    assert.equal(create.body.mounts, undefined); assert.equal(create.body.dataCenterIds, undefined);
    assert.equal(create.body.env.STUDIO_PROVIDER, "runpod"); assert.equal(create.body.env.STUDIO_TUNNEL, undefined);
    assert.equal(create.body.env.FV_R2_ACCESS_KEY_ID, "{{ RUNPOD_SECRET_fv_r2_access_key_id }}");
    const rec = JSON.parse(new TextDecoder().decode(e.UPLOADS.objects.get("studio/pod.json").body));
    assert.equal(rec.provider, "runpod"); assert.equal(rec.volume, false); assert.equal(rec.label, "kitchen 4090"); assert.equal(rec.url, "https://p2-8000.proxy.runpod.net");
    // With the volume (the default) the body is as before.
    const withVol = podCreateBody(e, { image: "img", gpu: "G", dc: "EU-RO-1", volume: "vol1", disk: 300, hours: 4, minCuda: "13.0", minRamGb: 150 }, "t", "n");
    assert.deepEqual(withVol.dataCenterIds, ["EU-RO-1"]);
    await e.UPLOADS.delete("studio/pod.json");
    r = await worker.fetch(req("/api/pod", { method: "POST", body: { gpu: "NVIDIA Tesla V100" } }), e);
    assert.equal(r.status, 400); assert.match((await r.json()).error, /gpu must be one of/);
    r = await worker.fetch(req("/api/pod", { method: "POST", body: { provider: "lambda" } }), e);
    assert.equal(r.status, 400);
  });

  test("a Vast pod: offers, create, the tunnel announced with the pod token, jobs through it, destroy", async () => {
    const r2 = Object.fromEntries(VAST_R2_SECRETS.map((k) => [k, `${k.toLowerCase()}-value`]));
    const noVast = env(podEnvVars);
    globalThis.fetch = fakeWorld();
    let r = await worker.fetch(req("/api/pod", { method: "POST", body: { provider: "vast", offer_id: "77" } }), noVast);
    assert.equal(r.status, 503); assert.match((await r.json()).error, /VAST_API_KEY/);
    r = await worker.fetch(req("/api/offers?provider=vast"), noVast);
    assert.equal(r.status, 503);
    const noKeys = env({ ...podEnvVars, VAST_API_KEY: "vast_key" });
    r = await worker.fetch(req("/api/pod", { method: "POST", body: { provider: "vast", offer_id: "77" } }), noKeys);
    assert.equal(r.status, 503); assert.match((await r.json()).error, /FV_R2_ACCESS_KEY_ID/);

    const e = env({ ...podEnvVars, VAST_API_KEY: "vast_key", PUBLIC_URL: "https://studio.example.test/", ...r2 });
    let instance = { id: 9001, actual_status: "loading", gpu_name: "RTX 5090", dph_total: 0.55, geolocation: "Norway" };
    const world = fakeWorld({
      vast: {
        "/bundles/": (c) => {
          assert.equal(c.query.num_gpus.eq, 1); assert.equal(c.query.cuda_max_good.gte, 13); assert.equal(c.query.cpu_ram.gte, 150000); assert.equal(c.query.disk_space.gte, 300);
          return { offers: [{ ask_contract_id: 77, gpu_name: "RTX 5090", gpu_ram: 32768, dph_total: 0.55, geolocation: "Norway", reliability2: 0.995, cuda_max_good: 13.0, cpu_ram: 196608, cpu_cores_effective: 24, inet_down: 1800 }] };
        },
        "/asks/77/": (c) => {
          assert.equal(c.method, "PUT");
          assert.deepEqual(c.body.args, ["serve"]); assert.equal(c.body.runtype, "args"); assert.equal(c.body.image, "ghcr.io/x/studio:sha-1"); assert.equal(c.body.disk, 300);
          assert.equal(c.body.env.STUDIO_TUNNEL, "cloudflared"); assert.equal(c.body.env.STUDIO_API, "https://studio.example.test"); assert.equal(c.body.env.STUDIO_PROVIDER, "vast");
          assert.equal(c.body.env.FV_R2_ACCESS_KEY_ID, "fv_r2_access_key_id-value"); assert.equal(c.body.env.RUNPOD_API_KEY, undefined);
          assert.equal(c.body.env.FV_CF_STREAM_API_TOKEN, "cf-tok");
          return { success: true, new_contract: 9001 };
        },
        "/instances/9001/": (c) => c.method === "DELETE" ? { success: true } : { instances: instance },
      },
      pod: { "/health": { ok: true, busy: false, queued: 0, jobs_done: 1 }, "/jobs": { id: "v1", status: "IN_QUEUE" } },
    });
    globalThis.fetch = world;
    r = await worker.fetch(req("/api/offers?provider=vast"), e);
    const { offers } = await r.json();
    assert.equal(offers.length, 1); assert.equal(offers[0].offer_id, "77"); assert.equal(offers[0].vram_gb, 32); assert.equal(offers[0].price_per_hour, 0.55); assert.equal(offers[0].where, "Norway");
    r = await worker.fetch(req("/api/pod", { method: "POST", body: { provider: "vast", offer_id: 77, gpu: "RTX 5090", price_per_hour: 0.55, hours: 3 } }), e);
    const created = await r.json();
    assert.equal(r.status, 201, JSON.stringify(created));
    assert.equal(created.provider, "vast"); assert.equal(created.id, "9001"); assert.equal(created.state, "starting"); assert.equal(created.url_known, false); assert.equal(created.cost, 0.55);
    const rec = JSON.parse(new TextDecoder().decode(e.UPLOADS.objects.get("studio/pod.json").body));
    assert.equal(rec.url, null); assert.equal(rec.provider, "vast"); assert.equal(rec.token.length, 32);
    // Starting: not ready, no health asked; jobs are 409 until the tunnel is known.
    r = await worker.fetch(req("/api/pod"), e);
    let st = await r.json();
    assert.equal(st.state, "starting"); assert.equal(st.provider, "vast"); assert.equal(st.ready, undefined); assert.equal(st.url_known, false);
    instance = { ...instance, actual_status: "running" };
    r = await worker.fetch(req("/api/pod"), e);
    st = await r.json();
    assert.equal(st.state, "running"); assert.equal(st.ready, false); assert.match(st.health_error, /tunnel/);
    r = await worker.fetch(req("/api/jobs", { method: "POST", body: { backend: "pod", engine: "h3", model: catalog.models[0].id, prompt: "a fox" } }), e);
    assert.equal(r.status, 409);
    // The announce: the pod's token, an https trycloudflare name.
    r = await worker.fetch(req("/api/pod/announce", { method: "POST", body: { url: "https://quiet-fox.trycloudflare.com" }, auth: false, origin: null, headers: { Authorization: "Bearer wrong" } }), e);
    assert.equal(r.status, 401);
    r = await worker.fetch(req("/api/pod/announce", { method: "POST", body: { url: "http://1.2.3.4:8000" }, auth: false, origin: null, headers: { Authorization: `Bearer ${rec.token}` } }), e);
    assert.equal(r.status, 400);
    r = await worker.fetch(req("/api/pod/announce", { method: "POST", body: { url: "https://quiet-fox.trycloudflare.com/", gpu: "NVIDIA GeForce RTX 5090" }, auth: false, origin: null, headers: { Authorization: `Bearer ${rec.token}` } }), e);
    assert.equal(r.status, 200, await r.text());
    r = await worker.fetch(req("/api/pod"), e);
    st = await r.json();
    assert.equal(st.ready, true); assert.equal(st.health.jobs_done, 1); assert.equal(st.gpu, "RTX 5090", "the provider's name wins"); assert.equal(st.where, "Norway");
    assert.equal(world.calls.find((c) => c.path === "/health").host, "quiet-fox.trycloudflare.com");
    r = await worker.fetch(req("/api/jobs", { method: "POST", body: { backend: "pod", engine: "h3", model: catalog.models[0].id, prompt: "a fox" } }), e);
    assert.deepEqual(await r.json(), { id: "pod_v1", status: "IN_QUEUE", backend: "pod" });
    assert.equal(world.calls.at(-1).host, "quiet-fox.trycloudflare.com"); assert.equal(world.calls.at(-1).auth, `Bearer ${rec.token}`);
    // Destroy goes to Vast.
    r = await worker.fetch(req("/api/pod", { method: "DELETE" }), e);
    assert.deepEqual(await r.json(), { state: "terminated", provider: "vast", id: "9001" });
    assert.equal(world.calls.at(-1).method, "DELETE"); assert.equal(world.calls.at(-1).host, "console.vast.ai");
    // No pod: an announce is 401 too (nothing to match the token against).
    r = await worker.fetch(req("/api/pod/announce", { method: "POST", body: { url: "https://x.trycloudflare.com" }, auth: false, origin: null, headers: { Authorization: `Bearer ${rec.token}` } }), e);
    assert.equal(r.status, 401);
  });

  test("the Vast offer query carries the floors; podEnv for Vast holds the Worker's R2 keys and the tunnel", () => {
    const q = vastQuery({ minRamGb: 150, diskGb: 300 });
    assert.deepEqual(q.compute_cap, { gte: 800 }); assert.deepEqual(q.cuda_max_good, { gte: 13 }); assert.equal(q.type, "on-demand"); assert.deepEqual(q.order, [["dph_total", "asc"]]);
    const r2 = Object.fromEntries(VAST_R2_SECRETS.map((k) => [k, `v-${k}`]));
    const e = podEnv(env({ ...r2 }), { image: "i", hours: 2 }, "t", { provider: "vast", api: "https://studio.example.test" });
    for (const k of VAST_R2_SECRETS) assert.equal(e[k], `v-${k}`);
    assert.equal(e.RUNPOD_API_KEY, undefined); assert.equal(e.STUDIO_TUNNEL, "cloudflared"); assert.equal(e.STUDIO_API, "https://studio.example.test"); assert.equal(e.STUDIO_PROVIDER, "vast");
    assert.equal(e.STUDIO_SERVE_TOKEN, "t"); assert.equal(e.STUDIO_POD_HOURS, "2");
  });

  test("pod jobs go to the pod with its token; ids are pod_…; status and cancel follow", async () => {
    const e = env(podEnvVars);
    await e.UPLOADS.put("studio/pod.json", JSON.stringify({ id: "p1", url: "https://p1-8000.proxy.runpod.net", token: "podtok" }));
    const world = fakeWorld({
      pod: {
        "/jobs/j1/cancel": { id: "j1", status: "CANCELLED" },
        "/jobs/j1": { id: "j1", status: "IN_PROGRESS", output: { stage: "denoising", elapsed_s: 3 } },
        "/jobs": (c) => { assert.equal(c.method, "POST"); assert.equal(c.body.input.backend, undefined); assert.equal(c.body.input.prompt, "a fox"); return { id: "j1", status: "IN_QUEUE" }; },
      },
    });
    globalThis.fetch = world;
    let r = await worker.fetch(req("/api/jobs", { method: "POST", body: { backend: "pod", engine: "h3", model: catalog.models[0].id, prompt: "a fox" } }), e);
    const sub = await r.json();
    assert.equal(r.status, 202, JSON.stringify(sub));
    assert.deepEqual(sub, { id: "pod_j1", status: "IN_QUEUE", backend: "pod" });
    assert.equal(world.calls.at(-1).auth, "Bearer podtok");
    r = await worker.fetch(req("/api/jobs/pod_j1"), e);
    const s = await r.json();
    assert.equal(s.id, "pod_j1"); assert.equal(s.status, "IN_PROGRESS"); assert.equal(s.progress.stage, "denoising"); assert.equal(s.backend, "pod");
    r = await worker.fetch(req("/api/jobs/pod_j1/cancel", { method: "POST" }), e);
    assert.deepEqual(await r.json(), { id: "pod_j1", status: "CANCELLED", backend: "pod" });
    // Serverless jobs still go to the queue endpoint.
    globalThis.fetch = fakeWorld({ queue: { "/run": { id: "q1", status: "IN_QUEUE" } } });
    r = await worker.fetch(req("/api/jobs", { method: "POST", body: { engine: "h3", model: catalog.models[0].id, prompt: "a fox" } }), e);
    assert.deepEqual(await r.json(), { id: "q1", status: "IN_QUEUE", backend: "serverless" });
  });
});

describe("live streams on the pod", () => {
  const podEnvVars = { POD_IMAGE: "ghcr.io/x/studio:sha-1" };
  const fvModel = catalog.models.find((m) => m.engine === "fastvideo").id;

  test("no pod: 409; bad bodies: 400 before the pod is asked", async () => {
    const e = env(podEnvVars);
    globalThis.fetch = fakeWorld();
    let r = await worker.fetch(req("/api/streams", { method: "POST", body: { model: fvModel, prompt: "a fox" } }), e);
    assert.equal(r.status, 409);
    r = await worker.fetch(req("/api/streams", { method: "POST", body: { model: "h3-plug4", prompt: "a fox" } }), e);
    assert.equal(r.status, 400);
    r = await worker.fetch(req("/api/streams", { method: "POST", body: { model: fvModel } }), e);
    assert.equal(r.status, 400);
    r = await worker.fetch(req("/api/streams/s1/commands", { method: "POST", body: { nope: 1 } }), e);
    assert.equal(r.status, 400);
  });

  test("fv-serve's structured error is flattened, not [object Object]", async () => {
    const e = env(podEnvVars);
    await e.UPLOADS.put("studio/pod.json", JSON.stringify({ id: "p1", url: "https://p1-8000.proxy.runpod.net", token: "podtok" }));
    globalThis.fetch = fakeWorld({
      pod: {
        "/segments": () => new Response(JSON.stringify({ error: { message: "duration_sec must be 1 or more", type: "invalid_param", param: "duration_sec" } }), { status: 400, headers: { "Content-Type": "application/json" } }),
      },
    });
    const r = await worker.fetch(req("/api/segments", { method: "POST", body: { stream_id: "s1", segment_index: 0, model: fvModel, prompt: "a fox" } }), e);
    assert.equal(r.status, 400);
    const body = await r.json();
    assert.equal(body.error, "the pod answered 400 on /segments: duration_sec must be 1 or more (duration_sec)");
    assert.doesNotMatch(body.error, /object Object/);
  });

  test("a pod error skips the request traces and shows the line that names the cause", async () => {
    const e = env(podEnvVars);
    await e.UPLOADS.put("studio/pod.json", JSON.stringify({ id: "p1", url: "https://p1-8000.proxy.runpod.net", token: "podtok" }));
    globalThis.fetch = fakeWorld({
      pod: {
        "/streams": () => new Response(JSON.stringify({
          error: "fastvideo failed to start: its model load failed ({\"status\":\"failed\"})",
          where: "engine",
          log_tail: [
            "\u001b[2m2026-11-21T03:40Z\u001b[0m INFO fv_serve: fv-serve 0.1.87",
            "2026-11-21T03:41Z ERROR fastvideo_serve::engine: load failed error=No such file or directory (os error 2)",
            "2026-11-21T03:42Z ERROR tower_http::trace::on_failure: response failed classification=Status code: 503 Service Unavailable latency=0 ms",
          ],
        }), { status: 503, headers: { "Content-Type": "application/json" } }),
      },
    });
    const r = await worker.fetch(req("/api/streams", { method: "POST", body: { model: fvModel, prompt: "a fox" } }), e);
    assert.equal(r.status, 503);
    const body = await r.json();
    assert.match(body.error, /load failed error=No such file or directory \(os error 2\)\)$/);
    assert.doesNotMatch(body.error, /tower_http/);
  });

  test("a cold model is warmed on the pod and polled before the stream opens (RunPod's proxy cuts a request at 120 s)", async () => {
    const e = env({ ...podEnvVars, WARM_POLL_MS: "1" });
    await e.UPLOADS.put("studio/pod.json", JSON.stringify({ id: "p1", url: "https://p1-8000.proxy.runpod.net", token: "podtok" }));
    let polls = 0;
    const world = fakeWorld({
      pod: {
        "/warm/": () => (++polls < 3 ? { model: fvModel, state: "loading" } : { model: fvModel, state: "ready", load_s: 90 }),
        "/warm": () => new Response(JSON.stringify({ model: fvModel, state: "loading" }), { status: 202, headers: { "Content-Type": "application/json" } }),
        "/streams": () => ({ id: "fvstream_1", mode: "clip", status: { state: "running" } }),
      },
    });
    globalThis.fetch = world;
    const r = await worker.fetch(req("/api/streams", { method: "POST", body: { model: fvModel, prompt: "a fox" } }), e);
    assert.equal(r.status, 201);
    const order = world.calls.filter((c) => c.host.endsWith("-8000.proxy.runpod.net")).map((c) => `${c.method} ${c.path}`);
    assert.equal(order[0], `POST /warm`);
    assert.equal(order[order.length - 1], "POST /streams");
    assert.ok(order.filter((o) => o.startsWith("GET /warm/")).length >= 2, order.join(" | "));
  });

  test("the prompt writer still loading on the pod: the stream is asked for again; its world is checked", async () => {
    const e = env({ ...podEnvVars, WARM_POLL_MS: "1" });
    await e.UPLOADS.put("studio/pod.json", JSON.stringify({ id: "p1", url: "https://p1-8000.proxy.runpod.net", token: "podtok" }));
    let asked = 0;
    const world = fakeWorld({
      pod: {
        "/warm": () => ({ model: fvModel, state: "ready" }),
        "/streams": () => (++asked < 3
          ? new Response(JSON.stringify({ state: "loading", phase: "writer" }), { status: 202, headers: { "Content-Type": "application/json" } })
          : { id: "fvdirector_1", mode: "director", status: { state: "starting" } }),
      },
    });
    globalThis.fetch = world;
    const open = (body) => worker.fetch(req("/api/streams", { method: "POST", body: { model: fvModel, prompt: "a fox", ...body } }), e);
    const r = await open({ upsample: true, style: "35mm", entities: [{ id: "a", kind: "character", name: "A", descriptor: "a" }] });
    assert.equal(r.status, 201);
    assert.deepEqual([(await r.json()).id, asked], ["fvdirector_1", 3]);
    const sent = world.calls.filter((c) => c.path === "/streams").at(-1).body;
    assert.deepEqual([sent.upsample, sent.style, sent.entities.length], [true, "35mm", 1]);
    assert.equal((await open({ style: "x".repeat(601) })).status, 400);
    assert.equal((await open({ entities: "mara" })).status, 400);
    assert.equal(asked, 3);
  });

  test("the page's warm-up: POST /api/pod/warm starts it, GET /api/pod/warm/<model> follows its phase and download", async () => {
    const e = env(podEnvVars);
    await e.UPLOADS.put("studio/pod.json", JSON.stringify({ id: "p1", url: "https://p1-8000.proxy.runpod.net", token: "podtok" }));
    const dl = { tree: "h3-base", files: 12, files_done: 3, bytes: 130e9, bytes_done: 12.3e9, rate_bps: 0.81e9, eta_s: 145, done: false };
    let polls = 0;
    const world = fakeWorld({
      pod: {
        "/warm/": () => (++polls < 2 ? { model: "h3-plug4", state: "loading", phase: "downloading", download: dl } : { model: "h3-plug4", state: "ready", load_s: 0, weights_only: true }),
        "/warm": (c) => { assert.equal(c.body.model, "h3-plug4"); return new Response(JSON.stringify({ model: "h3-plug4", state: "loading", started_at: 1 }), { status: 202, headers: { "Content-Type": "application/json" } }); },
      },
    });
    globalThis.fetch = world;
    let r = await worker.fetch(req("/api/pod/warm", { method: "POST", body: { model: "h3-plug4" } }), e);
    assert.equal(r.status, 202);
    assert.equal((await r.json()).state, "loading");
    r = await worker.fetch(req("/api/pod/warm/h3-plug4"), e);
    assert.equal(r.status, 200);
    let v = await r.json();
    assert.equal(v.phase, "downloading");
    assert.equal(v.download.bytes_done, 12.3e9);
    assert.equal(warmPhaseText(v), "downloading weights (h3-base: 12 GB of 130 GB, 0.81 GB/s, about 2 min left)");
    v = await (await worker.fetch(req("/api/pod/warm/h3-plug4"), e)).json();
    assert.equal(v.state, "ready");
    assert.equal(v.weights_only, true);
    // Unknown or hidden models never reach the pod; a pod that forgot the warm-up says so.
    assert.equal((await worker.fetch(req("/api/pod/warm", { method: "POST", body: { model: "nope" } }), e)).status, 400);
    globalThis.fetch = fakeWorld({ pod: { "/warm/nope": () => new Response(JSON.stringify({ error: "no warm-up for this model" }), { status: 404 }) } });
    assert.deepEqual(await (await worker.fetch(req("/api/pod/warm/nope"), e)).json(), { model: "nope", state: "none" });
    globalThis.fetch = world;
    assert.equal((await worker.fetch(req("/api/pod/warm/h3-plug4", { method: "POST", body: {} }), e)).status, 405);
    assert.ok(world.calls.every((c) => c.auth === "Bearer podtok"));
    // An older pod image (no /warm) is ready as far as the page is concerned: the open call loads the model itself.
    globalThis.fetch = fakeWorld({ pod: {} });
    v = await (await worker.fetch(req("/api/pod/warm", { method: "POST", body: { model: fvModel } }), e)).json();
    assert.deepEqual(v, { model: fvModel, state: "ready", legacy: true });
  });

  test("a story is not opened on a model still downloading or loading: a 503 that names the phase, and no /story call", async () => {
    const e = env(podEnvVars);
    await e.UPLOADS.put("studio/pod.json", JSON.stringify({ id: "p1", url: "https://p1-8000.proxy.runpod.net", token: "podtok" }));
    const open = { world: { premise: "A lighthouse keeper on a stormy island." }, generation: { model: "h3-plug4" } };
    let warm = { model: "h3-plug4", state: "loading", phase: "downloading", download: { tree: "h3-base", bytes: 130e9, bytes_done: 65e9, rate_bps: 1e9, eta_s: 65, done: false } };
    const world = fakeWorld({ pod: { "/warm": () => warm, "/story": () => new Response(JSON.stringify({ id: "story_x", state: "running" }), { status: 201, headers: { "Content-Type": "application/json" } }) } });
    globalThis.fetch = world;
    let r = await worker.fetch(req("/api/story", { method: "POST", body: open }), e);
    assert.equal(r.status, 503);
    assert.match((await r.json()).error, /^h3-plug4 is not ready yet: downloading weights \(h3-base: 65 GB of 130 GB, 1.00 GB\/s, about 1 min left\); follow its warm-up/);
    warm = { model: "h3-plug4", state: "loading", phase: "staging", progress: { stage: "staging", detail: "h3-base 3/12" } };
    assert.match((await (await worker.fetch(req("/api/story", { method: "POST", body: open }), e)).json()).error, /staging weights \(h3-base 3\/12\)/);
    warm = { model: "h3-plug4", state: "failed", error: "fetch h3-base: short read", log_tail: ["2026 ERROR studio_worker: fetch h3-base: short read: 3 of 99 bytes"] };
    r = await worker.fetch(req("/api/story", { method: "POST", body: open }), e);
    assert.equal(r.status, 503);
    assert.match((await r.json()).error, /short read: 3 of 99 bytes\)$/);
    assert.ok(!world.calls.some((c) => c.path === "/story"), "no story while the weights are not there");
    // Ready: the story opens, with one look at the warm-up first.
    warm = { model: "h3-plug4", state: "ready", weights_only: true };
    r = await worker.fetch(req("/api/story", { method: "POST", body: open }), e);
    assert.equal(r.status, 201);
    assert.deepEqual(world.calls.filter((c) => c.path === "/story" || c.path.startsWith("/warm")).slice(-2).map((c) => `${c.method} ${c.path}`), ["GET /warm/h3-plug4", "POST /story"]);
    // The look is a GET: a POST would start the warm-up again on a pod image whose /warm restarted a
    // finished one, and every story start answered 503 "loading the model" (2026-12-09).
    assert.ok(!world.calls.some((c) => c.path === "/warm" && c.method === "POST"), world.calls.map((c) => `${c.method} ${c.path}`).join(" | "));
    // A pod with no warm-up for the model (a restart) gets one started, and the 503 names its first state.
    const fresh = fakeWorld({ pod: {
      "/warm/": () => new Response(JSON.stringify({ error: "no warm-up for this model" }), { status: 404 }),
      "/warm": () => new Response(JSON.stringify({ model: "h3-plug4", state: "loading", started_at: 1, phase: "downloading" }), { status: 202, headers: { "Content-Type": "application/json" } }),
    } });
    globalThis.fetch = fresh;
    r = await worker.fetch(req("/api/story", { method: "POST", body: open }), e);
    assert.equal(r.status, 503);
    assert.match((await r.json()).error, /^h3-plug4 is not ready yet: downloading weights; follow its warm-up/);
    assert.deepEqual(fresh.calls.filter((c) => c.path.startsWith("/warm")).map((c) => `${c.method} ${c.path}`), ["GET /warm/h3-plug4", "POST /warm"]);
    // An older pod image has no /warm at all: the story opens and loads the model itself, as before.
    const legacy = fakeWorld({ pod: { "/warm": () => new Response("not found", { status: 404 }), "/story": () => new Response(JSON.stringify({ id: "story_y", state: "running" }), { status: 201, headers: { "Content-Type": "application/json" } }) } });
    globalThis.fetch = legacy;
    r = await worker.fetch(req("/api/story", { method: "POST", body: open }), e);
    assert.equal(r.status, 201, await r.text());
  });

  test("a model that fails to load is reported by its warm-up, with the log line that names the cause", async () => {
    const e = env({ ...podEnvVars, WARM_POLL_MS: "1" });
    await e.UPLOADS.put("studio/pod.json", JSON.stringify({ id: "p1", url: "https://p1-8000.proxy.runpod.net", token: "podtok" }));
    globalThis.fetch = fakeWorld({
      pod: {
        "/warm/": () => ({ model: fvModel, state: "failed", error: "fastvideo sidecar exited with code 1 while loading", log_tail: ["2026 ERROR fv_serve: models need different process-wide settings"] }),
        "/warm": () => new Response(JSON.stringify({ model: fvModel, state: "loading" }), { status: 202, headers: { "Content-Type": "application/json" } }),
      },
    });
    const r = await worker.fetch(req("/api/streams", { method: "POST", body: { model: fvModel, prompt: "a fox" } }), e);
    assert.equal(r.status, 503);
    assert.match((await r.json()).error, /exited with code 1 while loading \(2026 ERROR fv_serve: models need different process-wide settings\)$/);
  });

  test("a sidecar's death on the pod shows its last log line", async () => {
    const e = env(podEnvVars);
    await e.UPLOADS.put("studio/pod.json", JSON.stringify({ id: "p1", url: "https://p1-8000.proxy.runpod.net", token: "podtok" }));
    globalThis.fetch = fakeWorld({
      pod: {
        "/streams": () => new Response(JSON.stringify({ error: "fastvideo sidecar exited with code 1 while loading", where: "engine", log_tail: ["\u001b[2m2026-11-20T07:58:50Z\u001b[0m INFO fv_serve: fv-serve 0.1.87", "fv-serve: Address already in use (os error 98)"] }), { status: 503, headers: { "Content-Type": "application/json" } }),
      },
    });
    const r = await worker.fetch(req("/api/streams", { method: "POST", body: { model: fvModel, prompt: "a fox" } }), e);
    assert.equal(r.status, 503);
    const body = await r.json();
    assert.match(body.error, /exited with code 1 while loading \(fv-serve: Address already in use \(os error 98\)\)$/);
  });

  test("the pod's open sessions are listed and stopped by id, and a refused second one says why", async () => {
    const e = env(podEnvVars);
    await e.UPLOADS.put("studio/pod.json", JSON.stringify({ id: "p1", url: "https://p1-8000.proxy.runpod.net", token: "podtok" }));
    const open = [{ id: "fvdirector_1", kind: "live", model: fvModel, prompt: "a fox", started_at: 1 }];
    const world = fakeWorld({ pod: {
      "/sessions/fvdirector_1": (c) => { assert.equal(c.method, "DELETE"); return { closed: true }; },
      "/sessions": () => ({ sessions: open }),
      "/warm": () => ({ model: fvModel, state: "ready" }),
      "/streams": () => new Response(JSON.stringify({ error: "a live stream is open on this pod (fvdirector_1 on m): stop it before starting another session", where: "session", sessions: open }), { status: 409 }),
    } });
    globalThis.fetch = world;
    assert.equal((await worker.fetch(new Request("https://studio.test/api/sessions"), e)).status, 401);
    assert.deepEqual(await (await worker.fetch(req("/api/sessions"), e)).json(), { sessions: open });
    const r = await worker.fetch(req("/api/streams", { method: "POST", body: { model: fvModel, prompt: "a fox" } }), e);
    assert.equal(r.status, 409);
    assert.match((await r.json()).error, /a live stream is open on this pod/);
    assert.deepEqual(await (await worker.fetch(req("/api/sessions/fvdirector_1", { method: "DELETE" }), e)).json(), { id: "fvdirector_1", state: "closed" });
    assert.equal((await worker.fetch(req("/api/sessions/fvdirector_1"), e)).status, 405);
  });

  test("open, status, command and stop go to the pod with its token", async () => {
    const e = env(podEnvVars);
    await e.UPLOADS.put("studio/pod.json", JSON.stringify({ id: "p1", url: "https://p1-8000.proxy.runpod.net", token: "podtok" }));
    const obj = { id: "fvstream_1", mode: "clip", status: { state: "running", output_state: "publishing" }, playback: { whep_url: "https://cf/whep" } };
    const world = fakeWorld({
      pod: {
        "/streams/fvstream_1/commands": (c) => { assert.equal(c.body.type, "set_prompt"); return { reply: { ok: true } }; },
        "/streams/fvstream_1": (c) => c.method === "DELETE" ? new Response(null, { status: 204 }) : obj,
        "/streams": (c) => { assert.equal(c.method, "POST"); assert.equal(c.body.model, fvModel); assert.equal(c.body.max_seconds, 60); return new Response(JSON.stringify(obj), { status: 201, headers: { "Content-Type": "application/json" } }); },
      },
    });
    globalThis.fetch = world;
    let r = await worker.fetch(req("/api/streams", { method: "POST", body: { model: fvModel, prompt: "a fox", max_seconds: 60 } }), e);
    const opened = await r.json();
    assert.equal(r.status, 201, JSON.stringify(opened));
    assert.equal(opened.playback.whep_url, "https://cf/whep");
    assert.equal(world.calls.at(-1).auth, "Bearer podtok");
    r = await worker.fetch(req("/api/streams/fvstream_1"), e);
    assert.equal((await r.json()).status.state, "running");
    r = await worker.fetch(req("/api/streams/fvstream_1/commands", { method: "POST", body: { type: "set_prompt", data: { prompt: "dusk" } } }), e);
    assert.equal((await r.json()).reply.ok, true);
    r = await worker.fetch(req("/api/streams/fvstream_1", { method: "DELETE" }), e);
    assert.deepEqual(await r.json(), { id: "fvstream_1", state: "closed" });
  });
});

describe("crowd steering over Twilio", () => {
  const sign = async (token, url, params) => {
    const keys = Object.keys(params).sort();
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(token), { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
    return btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(url + keys.map((k) => k + params[k]).join(""))))));
  };
  const send = async (e, params, { token = "tok", url = "https://studio.example/api/channels/twilio" } = {}) => {
    const form = new URLSearchParams(params);
    return worker.fetch(new Request(url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": await sign(token, url, params) }, body: form }), e);
  };
  const text = async (r) => (await r.text()).replace(/<[^>]+>/g, "");

  test("the route does not exist without a token, and a wrong signature is refused", async () => {
    globalThis.fetch = fakeWorld();
    assert.equal((await send(env({}), { From: "+1555", Body: "hi" })).status, 404);
    const e = env({ TWILIO_AUTH_TOKEN: "tok" });
    assert.equal((await send(e, { From: "+1555", Body: "hi" }, { token: "other" })).status, 403);
    assert.equal((await worker.fetch(new Request("https://studio.example/api/channels/twilio", { method: "GET" }), e)).status, 405);
  });

  test("JOIN binds a sender, text steers, a code steers once, LEAVE unbinds; the sender reaches the pod hashed", async () => {
    const e = env({ TWILIO_AUTH_TOKEN: "tok", PUBLIC_BASE_URL: "https://studio.example" });
    await e.UPLOADS.put("studio/pod.json", JSON.stringify({ id: "p1", url: "https://p1-8000.proxy.runpod.net", token: "podtok" }));
    const posts = [];
    globalThis.fetch = fakeWorld({ pod: {
      "/story/story_a/directions": (c) => { posts.push(c.body); return { id: "d1", state: "queued" }; },
      "/story/story_gone/directions": () => new Response(JSON.stringify({ error: "no such story stream on this pod" }), { status: 404 }),
      "/story": () => ({ streams: [{ id: "story_a", code: "K7QX2M", title: "Harbor", state: "running" }, { id: "story_old", code: "ZZZZZZ", state: "ended" }] }),
    } });
    const from = "whatsapp:+15550001";
    assert.match(await text(await send(e, { From: from, Body: "the storm breaks" })), /JOIN/, "not bound yet");
    assert.match(await text(await send(e, { From: from, Body: "JOIN NOPE99" })), /not a running stream/);
    assert.match(await text(await send(e, { From: from, Body: "join k7qx2m" })), /joined Harbor/);
    assert.match(await text(await send(e, { From: from, Body: "the storm breaks" })), /Got it/);
    assert.deepEqual([posts[0].text, posts[0].channel, posts[0].sender.length], ["the storm breaks", "whatsapp", 16]);
    assert.ok(!JSON.stringify(posts).includes("5550001"), "the number never reaches the pod");
    assert.match(await text(await send(e, { From: "+15559999", Body: "K7QX2M: a ship appears" })), /Got it/);
    assert.deepEqual([posts[1].text, posts[1].channel], ["a ship appears", "sms"]);
    assert.match(await text(await send(e, { From: "+15559999", Body: "ZZZZZZ: late" })), /not a running stream/, "an ended stream cannot be joined");
    assert.match(await text(await send(e, { From: from, Body: "LEAVE" })), /left/);
    assert.match(await text(await send(e, { From: from, Body: "again" })), /JOIN/);
    // A binding to a stream the pod no longer has is dropped.
    await e.UPLOADS.put(`studio/story-bindings/${(await (async () => { const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`story-sender:${from}`))); return [...d].slice(0, 8).map((b) => b.toString(16).padStart(2, "0")).join(""); })())}.json`, JSON.stringify({ storyId: "story_gone" }));
    assert.match(await text(await send(e, { From: from, Body: "hello" })), /has ended/);
    assert.match(await text(await send(e, { From: from, Body: "hello" })), /JOIN/);
  });

  test("STORY_ALLOWED_SENDERS limits who may steer", async () => {
    const e = env({ TWILIO_AUTH_TOKEN: "tok", STORY_ALLOWED_SENDERS: "+15550001" });
    await e.UPLOADS.put("studio/pod.json", JSON.stringify({ id: "p1", url: "https://p1-8000.proxy.runpod.net", token: "podtok" }));
    globalThis.fetch = fakeWorld({ pod: { "/story": () => ({ streams: [] }) } });
    assert.match(await text(await send(e, { From: "+15559999", Body: "JOIN K7QX2M" })), /not allowed/);
    assert.match(await text(await send(e, { From: "+15550001", Body: "JOIN K7QX2M" })), /not a running stream/);
  });
});

describe("segments on the pod", () => {
  const podEnvVars = { POD_IMAGE: "ghcr.io/x/studio:sha-1" };
  const fvModel = catalog.models.find((m) => m.engine === "fastvideo").id;

  test("validation before the pod; no pod is 409", async () => {
    const e = env(podEnvVars);
    globalThis.fetch = fakeWorld();
    const ok = { stream_id: "str_1", segment_index: 0, model: fvModel, prompt: "a harbour", duration_sec: 6 };
    let r = await worker.fetch(req("/api/segments", { method: "POST", body: ok }), e);
    assert.equal(r.status, 409);
    for (const bad of [{ ...ok, stream_id: "no spaces" }, { ...ok, stream_id: "a.b" }, { ...ok, segment_index: -1 }, { ...ok, model: "fasth3-v2" }, { ...ok, duration_sec: 99 }, { ...ok, prompt: "" }]) {
      r = await worker.fetch(req("/api/segments", { method: "POST", body: bad }), e);
      assert.equal(r.status, 400, JSON.stringify(bad));
    }
  });

  test("an h3 model that takes a first frame chains its segments on the pod, without a warm-up", async () => {
    const e = env(podEnvVars);
    await e.UPLOADS.put("studio/pod.json", JSON.stringify({ id: "p1", url: "https://p1-8000.proxy.runpod.net", token: "podtok" }));
    const world = fakeWorld({
      pod: {
        "/segments": (c) => { assert.equal(c.body.model, "h3-plug4"); return new Response(JSON.stringify({ id: "h3seg-1", status: "queued", engine: "h3", continuity: "none" }), { status: 202, headers: { "Content-Type": "application/json" } }); },
      },
    });
    globalThis.fetch = world;
    const r = await worker.fetch(req("/api/segments", { method: "POST", body: { stream_id: "h1", segment_index: 0, model: "h3-plug4", prompt: "a fox", duration_sec: 5 } }), e);
    assert.equal(r.status, 202, JSON.stringify(await r.clone().json()));
    assert.equal((await r.json()).continuity, "none");
    assert.ok(!world.calls.some((c) => /\/warm/.test(c.url || c.path || "")), "an h3 segment is a job: nothing to warm");
  });

  test("the writers' room: who writes, and a bible from a premise on the Worker's own keys, no pod", async () => {
    const e = env(podEnvVars);
    // No key: the page learns it, a request is refused with 503.
    let r = await worker.fetch(req("/api/story/writers"), e);
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { available: false, why: "no writer has a key (ANTHROPIC_API_KEY, OPENAI_API_KEY or GROQ_API_KEY)" });
    assert.equal((await worker.fetch(req("/api/story/bible", { method: "POST", body: { premise: "Noir." } }), e)).status, 503);
    const ek = env({ ...podEnvVars, OPENAI_API_KEY: "sk-o" });
    assert.deepEqual(await (await worker.fetch(req("/api/story/writers"), ek)).json(), { available: true, provider: "openai", model: "gpt-6.2-sol", why: "auto → openai" });
    // Bad requests never reach the model.
    const seen = [];
    globalThis.fetch = async (url, init) => {
      seen.push(String(url));
      const dev = { title: "Harbor Lights", logline: "L", synopsis: "S", style: "35mm", cast: [{ id: "mara", name: "Mara", descriptor: "a wiry woman", notes: "" }], locations: [], props: [] };
      return new Response(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify(dev) } }], usage: {} }), { status: 200 });
    };
    for (const bad of [{ premise: "" }, { premise: "x", genre: 7 }, { premise: "x", provider: "bing" }, [1]]) {
      assert.equal((await worker.fetch(req("/api/story/bible", { method: "POST", body: bad }), ek)).status, 400, JSON.stringify(bad));
    }
    assert.equal((await worker.fetch(req("/api/story/bible"), ek)).status, 405);
    assert.equal(seen.length, 0);
    r = await worker.fetch(req("/api/story/bible", { method: "POST", body: { premise: "Noir thriller.", tone: "dry" } }), ek);
    assert.equal(r.status, 200);
    const v = await r.json();
    assert.equal(v.provider, "openai");
    assert.deepEqual(v.bible.cast, [{ id: "mara", kind: "character", name: "Mara", descriptor: "a wiry woman", notes: "" }]);
    assert.deepEqual(seen, ["https://api.openai.com/v1/chat/completions"]);
    // The model's failure keeps its status and names the provider.
    globalThis.fetch = async () => new Response(JSON.stringify({ error: { message: "quota" } }), { status: 429 });
    r = await worker.fetch(req("/api/story/bible", { method: "POST", body: { premise: "Noir." } }), ek);
    assert.equal(r.status, 429);
    assert.match((await r.json()).error, /OpenAI answered 429: quota/);
  });

  test("a story stream: validated here, then every call goes to the pod with its token", async () => {
    const e = env(podEnvVars);
    const world = { premise: "A lighthouse keeper on a stormy island.", style: "35mm film", entities: [] };
    const open = { world, generation: { model: "h3-plug4", lookahead: 2 } };
    // No pod: 409. Bad requests never reach it.
    globalThis.fetch = fakeWorld();
    assert.equal((await worker.fetch(req("/api/story", { method: "POST", body: open }), e)).status, 409);
    for (const bad of [{ ...open, world: { premise: " " } }, { ...open, world: { premise: "x".repeat(50_001) } }, { ...open, generation: { model: "fasth3-v2" } }, { ...open, generation: { model: "nope" } }, { ...open, generation: {} }, { ...open, title: 5 }]) {
      const r = await worker.fetch(req("/api/story", { method: "POST", body: bad }), e);
      assert.equal(r.status, 400, JSON.stringify(bad).slice(0, 120));
    }
    await e.UPLOADS.put("studio/pod.json", JSON.stringify({ id: "p1", url: "https://p1-8000.proxy.runpod.net", token: "podtok" }));
    const seen = [];
    const world2 = fakeWorld({
      pod: {
        // The fake matches by prefix in order: most specific first.
        "/story/story_ab12/directions": (c) => { seen.push(`direction ${c.body.text}`); return { id: "d1", state: "queued" }; },
        "/story/story_ab12/ack": (c) => { seen.push(`ack ${c.body.watched}`); return { watched: c.body.watched, state: "running" }; },
        "/story/story_ab12/events": () => { seen.push("events"); return { events: [], last: 3 }; },
        "/story/story_ab12": (c) => { seen.push(`${c.method} /story/story_ab12`); return { id: "story_ab12", state: c.method === "DELETE" ? "stopped" : "running", segments: [] }; },
        "/story/snapshots": () => { seen.push("GET /story/snapshots"); return { snapshots: [] }; },
        "/story": (c) => { seen.push(`${c.method} /story`); return c.method === "POST" ? new Response(JSON.stringify({ id: "story_ab12", state: "running" }), { status: 201, headers: { "Content-Type": "application/json" } }) : { streams: [] }; },
      },
    });
    globalThis.fetch = world2;
    let r = await worker.fetch(req("/api/story", { method: "POST", body: open }), e);
    assert.equal(r.status, 201);
    // A saved story: listed, resumed by id (no world needed), a bad id refused.
    assert.equal((await worker.fetch(req("/api/story/snapshots"), e)).status, 200);
    assert.equal((await worker.fetch(req("/api/story", { method: "POST", body: { resume: "story_ab12" } }), e)).status, 201);
    assert.equal((await worker.fetch(req("/api/story", { method: "POST", body: { resume: "../x" } }), e)).status, 400);
    assert.equal((await worker.fetch(req("/api/story/snapshots", { method: "DELETE" }), e)).status, 405);
    assert.deepEqual(seen.splice(1), ["GET /story/snapshots", "POST /story"]);
    assert.equal(world2.calls.at(-1).auth, "Bearer podtok");
    assert.equal((await (await worker.fetch(req("/api/story"), e)).json()).streams.length, 0);
    assert.equal((await (await worker.fetch(req("/api/story/story_ab12"), e)).json()).state, "running");
    await worker.fetch(req("/api/story/story_ab12/events?since=3"), e);
    await worker.fetch(req("/api/story/story_ab12/events?since=zz"), e);
    r = await worker.fetch(req("/api/story/story_ab12/directions", { method: "POST", body: { text: "the storm breaks" } }), e);
    assert.equal(r.status, 202);
    assert.equal((await worker.fetch(req("/api/story/story_ab12/directions", { method: "POST", body: { text: "" } }), e)).status, 400);
    assert.equal((await worker.fetch(req("/api/story/story_ab12/directions", { method: "POST", body: { text: "x".repeat(501) } }), e)).status, 400);
    assert.equal((await worker.fetch(req("/api/story/story_ab12/ack", { method: "POST", body: { watched: 2 } }), e)).status, 200);
    assert.equal((await worker.fetch(req("/api/story/story_ab12/ack", { method: "POST", body: { watched: -1 } }), e)).status, 400);
    assert.equal((await (await worker.fetch(req("/api/story/story_ab12", { method: "DELETE" }), e)).json()).state, "stopped");
    assert.equal((await worker.fetch(req("/api/story/story_ab12/events", { method: "POST", body: {} }), e)).status, 405);
    assert.deepEqual(seen, ["POST /story", "GET /story", "GET /story/story_ab12", "events", "events", "direction the storm breaks", "ack 2", "DELETE /story/story_ab12"]);
  });

  test("next, status, session and close go to the pod", async () => {
    const e = env(podEnvVars);
    await e.UPLOADS.put("studio/pod.json", JSON.stringify({ id: "p1", url: "https://p1-8000.proxy.runpod.net", token: "podtok" }));
    const world = fakeWorld({
      pod: {
        "/segments/streams/str_1": (c) => c.method === "DELETE" ? new Response(null, { status: 204 }) : { stream_id: "str_1", path: "causal", segments: 1 },
        "/segments/seg_1": { id: "seg_1", status: "succeeded", video_url: "https://r2/segments/str_1/0000-seg_1.mp4?sig" },
        "/segments": (c) => { assert.equal(c.method, "POST"); assert.equal(c.body.segment_index, 0); return new Response(JSON.stringify({ id: "seg_1", status: "queued" }), { status: 202, headers: { "Content-Type": "application/json" } }); },
      },
    });
    globalThis.fetch = world;
    let r = await worker.fetch(req("/api/segments", { method: "POST", body: { stream_id: "str_1", segment_index: 0, model: fvModel, prompt: "a harbour", duration_sec: 6 } }), e);
    const a = await r.json();
    assert.equal(r.status, 202, JSON.stringify(a));
    assert.equal(a.id, "seg_1");
    assert.equal(world.calls.at(-1).auth, "Bearer podtok");
    r = await worker.fetch(req("/api/segments/seg_1"), e);
    assert.equal((await r.json()).video_url, "https://r2/segments/str_1/0000-seg_1.mp4?sig");
    r = await worker.fetch(req("/api/segments/streams/str_1"), e);
    assert.equal((await r.json()).path, "causal");
    r = await worker.fetch(req("/api/segments/streams/str_1", { method: "DELETE" }), e);
    assert.deepEqual(await r.json(), { stream_id: "str_1", state: "closed" });
  });
});
