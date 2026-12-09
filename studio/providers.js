// GPU providers for the pod backend (docs/pod-mode.md §6): RunPod (REST v2 for
// the pod, GraphQL for the GPU prices) and Vast.ai (REST at console.vast.ai).
// Each one lists GPUs with prices, creates a box running the worker image in
// `serve` mode, reports its state and destroys it. Every network function
// takes `deps = { fetch }` so the tests drive it with fakes.

import { HttpError } from "./errors.js";

const RUNPOD_GQL = "https://api.runpod.io/graphql";
const RUNPOD_REST = "https://api.runpod.io/v2"; // REST v2 (v1 at rest.runpod.io is retired)
const VAST = "https://console.vast.ai/api/v0";
const UA = "fastvideo-studio/1";

// The RunPod GPUs the page offers (ids as RunPod's `gpuTypes` names them). The
// default is the card every measurement in docs/runs/ was made on.
export const RUNPOD_GPUS = [
  { id: "NVIDIA RTX PRO 6000 Blackwell Server Edition", label: "RTX PRO 6000 Server (96 GB)", vram_gb: 96, measured: true },
  { id: "NVIDIA RTX PRO 6000 Blackwell Workstation Edition", label: "RTX PRO 6000 Workstation (96 GB)", vram_gb: 96 },
  { id: "NVIDIA B200", label: "B200 (180 GB)", vram_gb: 180 },
  { id: "NVIDIA H200", label: "H200 SXM (141 GB)", vram_gb: 141 },
  { id: "NVIDIA H100 80GB HBM3", label: "H100 SXM (80 GB)", vram_gb: 80 },
  { id: "NVIDIA GeForce RTX 5090", label: "RTX 5090 (32 GB)", vram_gb: 32 },
  { id: "NVIDIA L40S", label: "L40S (48 GB)", vram_gb: 48 },
  { id: "NVIDIA RTX A6000", label: "RTX A6000 (48 GB)", vram_gb: 48 },
  { id: "NVIDIA GeForce RTX 4090", label: "RTX 4090 (24 GB)", vram_gb: 24 },
];

// Vast.ai floors: the worker image is CUDA 13 (driver R580+), Blackwell / Hopper / Ada /
// Ampere cards, host RAM for Wan 14B (POD_MIN_RAM_GB), the staged trees' disk.
export const VAST_FLOORS = { min_compute_cap: 800, min_cuda: 13.0, min_vcpu: 16, inet_down_mbps: 500, reliability: 0.98 };

export function configured(env) {
  return { runpod: !!env.RUNPOD_API_KEY, vast: !!env.VAST_API_KEY };
}

async function readBody(r) {
  const text = await r.text();
  let d; try { d = text ? JSON.parse(text) : {}; } catch { d = { raw: text }; }
  return [text, d];
}

// ---- RunPod --------------------------------------------------------------------

async function gql(env, deps, query, timeoutMs = 60_000) {
  if (!env.RUNPOD_API_KEY) throw new HttpError(503, "RUNPOD_API_KEY is not set on this Worker");
  let r;
  try {
    r = await deps.fetch(RUNPOD_GQL, {
      method: "POST",
      headers: { Authorization: `Bearer ${env.RUNPOD_API_KEY}`, "Content-Type": "application/json", "User-Agent": UA },
      body: JSON.stringify({ query }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) { throw new HttpError(502, `RunPod unreachable: ${e?.name === "TimeoutError" ? "timed out" : e?.message || e}`); }
  const [text, d] = await readBody(r);
  if (!r.ok || !d || d.raw !== undefined) throw new HttpError(502, `RunPod answered ${r.status}: ${text.slice(0, 300)}`);
  if (d.errors?.length) throw new HttpError(502, `RunPod: ${d.errors[0].message || JSON.stringify(d.errors[0])}`.slice(0, 400));
  return d.data;
}

const s = (v) => JSON.stringify(String(v));

/** The catalog's RunPod GPUs with RunPod's current secure-cloud price and stock, and the stock at the volume's data centre. */
export async function runpodOffers(env, deps, { dc, minVramGb = 0 } = {}) {
  const fields = `id displayName memoryInGb securePrice
    s: lowestPrice(input: {gpuCount: 1, secureCloud: true}) { uninterruptablePrice stockStatus }
    ${dc ? `v: lowestPrice(input: {gpuCount: 1, secureCloud: true, dataCenterId: ${s(dc)}}) { uninterruptablePrice stockStatus }` : ""}`;
  const d = await gql(env, deps, `{ gpuTypes { ${fields} } }`);
  const by = new Map((d.gpuTypes || []).map((g) => [g.id, g]));
  return RUNPOD_GPUS.map((g) => {
    const t = by.get(g.id) || {};
    return {
      provider: "runpod", gpu: g.id, label: g.label, vram_gb: t.memoryInGb ?? g.vram_gb, measured: !!g.measured,
      fits: (t.memoryInGb ?? g.vram_gb) >= minVramGb,
      price_per_hour: t.s?.uninterruptablePrice ?? t.v?.uninterruptablePrice ?? t.securePrice ?? null,
      stock: t.s?.stockStatus || null,
      volume_stock: dc ? (t.v?.stockStatus || null) : null,
      volume_dc: dc || null,
    };
  });
}

/** RunPod REST v2 (`/pods`): the pod itself is created, read and terminated here. */
export async function runpodRest(env, deps, path, { method = "GET", body, timeoutMs = 60_000 } = {}) {
  if (!env.RUNPOD_API_KEY) throw new HttpError(503, "RUNPOD_API_KEY is not set on this Worker");
  const init = { method, headers: { Authorization: `Bearer ${env.RUNPOD_API_KEY}`, Accept: "application/json" }, signal: AbortSignal.timeout(timeoutMs) };
  if (body !== undefined) { init.headers["Content-Type"] = "application/json"; init.body = JSON.stringify(body); }
  let r;
  try { r = await deps.fetch(`${RUNPOD_REST}${path}`, init); }
  catch (e) { throw new HttpError(502, `RunPod unreachable: ${e?.name === "TimeoutError" ? "timed out" : e?.message || e}`); }
  const [text, data] = await readBody(r);
  if (!r.ok) throw new HttpError(r.status === 401 || r.status === 403 ? 502 : r.status, `RunPod ${method} ${path} answered ${r.status}: ${errText(data.error) || errText(data.message) || data.raw || text}`.slice(0, 400));
  return data;
}

export function errText(e) {
  if (e == null) return "";
  if (typeof e === "string") return e;
  if (typeof e !== "object") return String(e);
  const m = e.message || e.error || e.detail || e.msg;
  const where = e.param ? ` (${e.param})` : "";
  return m ? `${typeof m === "string" ? m : JSON.stringify(m)}${where}` : JSON.stringify(e);
}

export function runpodUrl(podId) { return `https://${podId}-8000.proxy.runpod.net`; }

/** {state, cost, dc, gpu} from `GET /pods/{id}`; `gone` on 404. */
export async function runpodStatus(env, deps, id) {
  try {
    const p = await runpodRest(env, deps, `/pods/${id}`, { timeoutMs: 15_000 });
    return { state: String(p.status || "unknown").toLowerCase(), cost: p.cost, dc: p.dataCenterId, gpu: p.gpu?.id || null };
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) return { state: "gone" };
    return { state: "unknown", error: e.message };
  }
}

export async function runpodDestroy(env, deps, id) {
  try { await runpodRest(env, deps, `/pods/${id}`, { method: "DELETE", timeoutMs: 60_000 }); }
  catch (e) { if (e instanceof HttpError && e.status === 404) return "gone"; throw e; }
  return "terminated";
}

// ---- Vast.ai -------------------------------------------------------------------

async function vast(env, deps, method, path, { body, query, timeoutMs = 60_000 } = {}) {
  if (!env.VAST_API_KEY) throw new HttpError(503, "VAST_API_KEY is not set on this Worker");
  let url = VAST + path;
  if (query) url += "?q=" + encodeURIComponent(JSON.stringify(query));
  const init = { method, headers: { Authorization: `Bearer ${env.VAST_API_KEY}`, Accept: "application/json", "User-Agent": UA }, signal: AbortSignal.timeout(timeoutMs) };
  if (body !== undefined) { init.headers["Content-Type"] = "application/json"; init.body = JSON.stringify(body); }
  let r;
  try { r = await deps.fetch(url, init); }
  catch (e) { throw new HttpError(502, `Vast unreachable: ${e?.name === "TimeoutError" ? "timed out" : e?.message || e}`); }
  const [text, d] = await readBody(r);
  if (r.status === 404) throw new HttpError(404, `Vast ${method} ${path}: not found`);
  if (!r.ok || d.success === false) {
    const status = r.status >= 400 && r.status < 500 && r.status !== 401 && r.status !== 403 ? r.status : 502;
    throw new HttpError(status, `Vast ${method} ${path} answered ${r.status}: ${d.msg || d.error || d.raw || text}`.slice(0, 400));
  }
  return d;
}

/** The on-demand offers that can run the worker image: one verified GPU with the floors above. */
export function vastQuery({ minVramGb = 0, minRamGb = 0, diskGb = 300 } = {}) {
  const f = VAST_FLOORS;
  return {
    verified: { eq: true }, rentable: { eq: true }, rented: { eq: false }, num_gpus: { eq: 1 },
    gpu_ram: { gte: Math.round(minVramGb * 1000) }, compute_cap: { gte: f.min_compute_cap },
    cuda_max_good: { gte: f.min_cuda }, cpu_ram: { gte: Math.round(minRamGb * 1000) }, cpu_cores_effective: { gte: f.min_vcpu },
    inet_down: { gte: f.inet_down_mbps }, disk_space: { gte: diskGb }, reliability2: { gte: f.reliability },
    order: [["dph_total", "asc"]], type: "on-demand", limit: 40,
  };
}

export async function vastOffers(env, deps, opts) {
  const d = await vast(env, deps, "GET", "/bundles/", { query: vastQuery(opts) });
  return (d.offers || []).slice(0, 24).map((o) => ({
    provider: "vast", offer_id: String(o.ask_contract_id ?? o.id), gpu: o.gpu_name, label: o.gpu_name, fits: true,
    vram_gb: Math.round((o.gpu_ram || 0) / 1024), price_per_hour: o.dph_total ?? null,
    where: o.geolocation || null, reliability: o.reliability2 ?? null, driver: o.driver_version || null,
    cuda: o.cuda_max_good ?? null, ram_gb: Math.round((o.cpu_ram || 0) / 1024), vcpu: o.cpu_cores_effective ?? null,
    inet_down_mbps: o.inet_down ?? null,
  }));
}

/** `PUT /asks/{offer}/`: the worker image in `serve` mode; the box announces its tunnel URL later. */
export function vastCreateBody({ image, env: boxEnv, disk, label }) {
  return { client_id: "me", image, disk: Number(disk), runtype: "args", args: ["serve"], env: boxEnv, label };
}

export async function vastCreate(env, deps, offerId, o) {
  const d = await vast(env, deps, "PUT", `/asks/${encodeURIComponent(offerId)}/`, { body: vastCreateBody(o), timeoutMs: 90_000 });
  const id = d.new_contract;
  if (!id) throw new HttpError(502, "Vast gave the instance no id");
  return { id: String(id) };
}

/** {state: running | starting | exited | gone | …, cost, gpu, status_msg}. */
export async function vastStatus(env, deps, id) {
  let d;
  try { d = await vast(env, deps, "GET", `/instances/${encodeURIComponent(id)}/`, { timeoutMs: 20_000 }); }
  catch (e) {
    if (e instanceof HttpError && e.status === 404) return { state: "gone" };
    return { state: "unknown", error: e.message };
  }
  const i = Array.isArray(d.instances) ? d.instances[0] : d.instances;
  if (!i) return { state: "gone" };
  const st = String(i.actual_status || i.cur_state || "unknown").toLowerCase();
  return {
    state: st === "running" ? "running" : st === "exited" || st === "stopped" ? "exited" : ["loading", "created", "scheduling"].includes(st) ? "starting" : st,
    cost: i.dph_total ?? null, gpu: i.gpu_name || null, where: i.geolocation || null, status_msg: i.status_msg || null,
  };
}

export async function vastDestroy(env, deps, id) {
  try { await vast(env, deps, "DELETE", `/instances/${encodeURIComponent(id)}/`); }
  catch (e) { if (e instanceof HttpError && e.status === 404) return "gone"; throw e; }
  return "terminated";
}

// ---- dispatch ------------------------------------------------------------------

export function status(env, deps, rec) {
  return rec.provider === "vast" ? vastStatus(env, deps, rec.id) : runpodStatus(env, deps, rec.id);
}

export function destroy(env, deps, rec) {
  return rec.provider === "vast" ? vastDestroy(env, deps, rec.id) : runpodDestroy(env, deps, rec.id);
}
