// The Worker's request log: one JSON line per /api/* request, written with console.log so
// Workers Logs (wrangler.toml `[observability]`) indexes its fields.
//
//   {"ts":"…","level":"info","event":"http.request","rid":"8f…","method":"POST","route":"/api/jobs",
//    "status":202,"ms":184,"job":"abc","backend":"serverless","engine":"h3","model":"fasth3-v2","task":"t2v"}
//
// `route` is the path with its ids taken out, so the log groups by route; the ids are fields of
// their own (`job`, `stream`, `segment`, `story`, `model`). Levels: a 5xx is `error`, a 4xx `warn`,
// a change (POST / DELETE) `info`, a read `debug`. `LOG_LEVEL` (a Worker variable; default `info`)
// is the floor, so the page's polls are silent unless it is set to `debug`. A record never holds a
// prompt, a request body or a secret (`redact`, shared with the page's log).
import { redact } from "./web/js/log.js";

export { redact };

const RANK = { debug: 0, info: 1, warn: 2, error: 3 };

const ROUTES = [
  [/^\/api\/jobs\/([^/]+)\/cancel$/, "/api/jobs/:id/cancel", "job"],
  [/^\/api\/jobs\/([^/]+)$/, "/api/jobs/:id", "job"],
  [/^\/api\/pod\/warm\/([^/]+)$/, "/api/pod/warm/:model", "model"],
  [/^\/api\/segments\/streams\/([^/]+)$/, "/api/segments/streams/:id", "stream"],
  [/^\/api\/segments\/([^/]+)$/, "/api/segments/:id", "segment"],
  [/^\/api\/story\/(?!snapshots$|writers$|bible$)([^/]+)\/(events|directions|ack)$/, "/api/story/:id/$2", "story"],
  [/^\/api\/story\/(?!snapshots$|writers$|bible$)([^/]+)$/, "/api/story/:id", "story"],
  [/^\/api\/streams\/([^/]+)\/commands$/, "/api/streams/:id/commands", "stream"],
  [/^\/api\/streams\/([^/]+)$/, "/api/streams/:id", "stream"],
];

function match(pathname) {
  const path = String(pathname).replace(/\/+$/, "");
  for (const [re, tpl, name] of ROUTES) {
    const m = path.match(re);
    if (m) return { route: tpl.replace("$2", m[2] || ""), ids: { [name]: m[1] } };
  }
  return { route: path, ids: {} };
}
export const routeOf = (pathname) => match(pathname).route;
export const idsOf = (pathname) => match(pathname).ids;

export function levelFor(method, status) {
  if (status >= 500) return "error";
  if (status >= 400) return "warn";
  return method === "GET" || method === "HEAD" || method === "OPTIONS" ? "debug" : "info";
}

// Is `level` at or above the floor `LOG_LEVEL` names (default, and for a name it does not know: info)?
export function enabled(level, floor) {
  return (RANK[level] ?? 1) >= (RANK[String(floor || "").toLowerCase()] ?? RANK.info);
}

export function record(level, event, fields = {}, now = Date.now()) {
  return { ts: new Date(now).toISOString(), level, event, ...redact(fields) };
}

export function emit(rec) {
  const line = JSON.stringify(rec);
  if (rec.level === "error") console.error(line);
  else if (rec.level === "warn") console.warn(line);
  else console.log(line);
}

// The id a request is known by in the log and in its answer's `X-Request-Id`: Cloudflare's ray id
// when there is one, so a line can be matched to the dashboard's.
export function requestId(request) {
  const ray = request.headers.get("cf-ray");
  if (ray) return ray;
  const b = crypto.getRandomValues(new Uint8Array(8));
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

// What a handler knows about its request and the log should say (the engine and model of a
// submitted job): `note(request, {...})`, read back when the request's line is written.
const notes = new WeakMap();
export function note(request, fields) { notes.set(request, { ...(notes.get(request) || {}), ...fields }); }
export const notesOf = (request) => notes.get(request) || {};

// The few fields of a JSON answer worth a column: what was made and the state it is in.
const ANSWER_KEYS = ["id", "status", "state", "backend", "phase"];
export async function answerFields(response) {
  if (!/^application\/json\b/i.test(response.headers.get("Content-Type") || "")) return {};
  let b;
  try { b = await response.clone().json(); } catch { return {}; }
  if (!b || typeof b !== "object" || Array.isArray(b)) return {};
  const out = {};
  for (const k of ANSWER_KEYS) if (typeof b[k] === "string" || typeof b[k] === "number") out[k] = b[k];
  if (typeof b.error === "string") out.error = b.error;
  return out;
}

// The line for one finished request.
export async function requestRecord({ request, url, response, ms, rid, now = Date.now() }) {
  const method = request.method.toUpperCase();
  const { route, ids } = match(url.pathname);
  const level = levelFor(method, response.status);
  const answer = method === "GET" && response.status < 400 ? {} : await answerFields(response);
  const fields = { rid, method, route, status: response.status, ms, ...ids };
  // A new thing's id is the answer's (`POST /api/jobs` → `job`), named by its route.
  if (answer.id != null && !Object.keys(ids).length) {
    const kind = route === "/api/jobs" ? "job" : route === "/api/streams" ? "stream" : route === "/api/segments" ? "segment" : route === "/api/story" ? "story" : route === "/api/pod" ? "pod" : "id";
    fields[kind] = answer.id;
  }
  for (const k of ["status", "state", "backend", "phase"]) if (answer[k] != null && k !== "status") fields[k] = answer[k];
  if (answer.status != null) fields.job_status = answer.status;
  if (answer.error) fields.error = answer.error;
  return record(level, "http.request", { ...fields, ...notesOf(request) }, now);
}
