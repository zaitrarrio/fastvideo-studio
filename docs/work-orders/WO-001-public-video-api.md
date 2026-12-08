## WORK ORDER: Public video API — keys, workspaces, `/v1/videos/jobs`, `/v1/files/*`, `/v1/models`

### Objective
A developer with an API key can submit a video job to the Studio Worker at
`/v1/videos/jobs`, upload reference media at `/v1/files/{images,audios,videos}`,
poll the job, and download the MP4, with the same inputs the Vivix W1.2 API
takes (prompt, up to 8 reference images, 4 reference audios, 4 reference
videos, or first / last frame; duration; aspect ratio; resolution; seed;
prompt enhancement), without knowing which engine or catalog model runs it.
Every request is attributed to a workspace through its key. The existing
`/api/*` routes and the page are unchanged.

### Acceptance criteria (executable)
- [ ] `cd studio && node --test tests/*.test.mjs` exits 0
- [ ] `cd studio && npx --yes wrangler@4 deploy --dry-run --outdir "$RUNNER_TEMP/worker-bundle"` exits 0
- [ ] Test `tests/v1.test.mjs` exists and passes, covering: a request without a key → 401 `{error:{code:"unauthorized"}}`; a revoked key → 401; `GET /v1/models` lists only non-hidden catalog models with the fields below; a text-only job on `draft` maps to `{engine:"h3", model:"h3-plug4", task:"t2v", width:832, height:480, frames:124}` and is submitted to the fake pod / fake RunPod with that input; `first_frame_image` alone on a model that lists `fl2v` maps to `fl2v`; `ref_images` map to `ref2v`; keyframes combined with any `ref_*` → 400 `invalid_argument` naming the field; 9 `ref_images` → 400; `duration` 4 or 16 → 400; an unknown field → 400 naming it; `GET /v1/videos/jobs/{id}` normalises RunPod / pod statuses to `queued | processing | succeeded | failed`; `batch-get` keeps input order and omits unknown ids; an upload whose bytes do not match the declared type → 400 `media_type_mismatch`; an upload over the limit → 413.
- [ ] Test `tests/v1-keys.test.mjs` covers mint (secret shown once, only the SHA-256 digest stored), list (digests never returned), revoke, and that a key's `last_used_at` moves on use.
- [ ] `curl -H "Authorization: Bearer $KEY" https://<worker>/v1/models` on the deployed Worker returns the models list (recorded in the PR description).
- [ ] One real job on the pod backend from `POST /v1/videos/jobs` to a playable `video_url`, with timings, recorded under `docs/runs/<date>-v1-first-job/README.md`.

### Context
- Repo `zaitrarrio/fastvideo-studio`. The Worker is `studio/worker.js` (vanilla JS, no framework, no runtime deps; routes are `if (path === …)` chains in `handleApi`; errors are `HttpError`; tests run with `node --test` against fakes in `studio/tests/`). `studio/wrangler.toml` binds the R2 bucket `fastvideo-studio` as `UPLOADS` and the page as `ASSETS`; it has no D1 binding today.
- Auth today is one shared secret (`STUDIO_TOKEN`, `requireToken`, constant-time compare in `sameSecret`). Keep it for `/api/*`.
- The job contract is `docs/jobs.md`: `{op, engine, model, task, prompt, width, height, frames, seed, inputs:{first_image,last_image,references[],audio,video,draft}, options, upscale, client}`; media is `{url}` | `{b64,mime}` | `{r2:"uploads/<key>"}`. `submitJob` in `worker.js` validates engine / model against `catalog/catalog.json` and forwards to RunPod `/run` or the pod's `POST /jobs` (`backend: "pod"`, id `pod_<id>`); `jobStatus` normalises both. Reuse these functions; do not fork the forwarding.
- The catalog (`catalog/catalog.json`, `version: 1`) is the contract: `models[]` carry `id, engine, family, label, tasks[], steps, audio, fps, sizes[[w,h]], default_size, frames{grid,min,max,default,choices[]}, knobs[], recipe, trees, vram_gib, tier, aliases[]`; `tasks` maps task → required `inputs`; `knobs` includes `expand.prompt` (prompt enhancement). `upload_limits` has `inline_b64_bytes` 6 MiB and `r2_upload_bytes` 512 MiB.
- API-key design to copy, not import: fastvideo-rs `crates/fastvideo-serve-kit/src/keys.rs` keeps `api_keys(id, name, prefix, digest, created_at, last_used_at, revoked_at)`, secrets `fv_…` shown once, SHA-256 digests only, a `key_id_of(digest)`. The Studio Worker is JS; port the table and the rules, not the crate.
- Conventions: no URL query strings in logs (presigned signatures are credentials); refuse a knob or field the catalog does not list, never default it; a missing key is an error.

### Interfaces & contracts (pinned — do not redesign)

Auth: `Authorization: Bearer <secret>`; secrets are `fvk_` + 32 url-safe random bytes, shown once at mint. Admin routes use `Authorization: Bearer <STUDIO_ADMIN_TOKEN>` (a new secret; `STUDIO_TOKEN` is not the admin token).

D1 schema (migration `studio/d1/0001_v1.sql`):
```sql
CREATE TABLE workspaces (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL,
  rpm INTEGER NOT NULL DEFAULT 60, concurrency INTEGER NOT NULL DEFAULT 2, models_json TEXT);
CREATE TABLE api_keys (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  name TEXT NOT NULL, prefix TEXT NOT NULL, digest TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL,
  last_used_at INTEGER, revoked_at INTEGER);
CREATE TABLE files (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, file_type TEXT NOT NULL,
  mime_type TEXT NOT NULL, size_bytes INTEGER NOT NULL, r2_key TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE jobs (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, key_id TEXT NOT NULL, model TEXT NOT NULL,
  catalog_model TEXT NOT NULL, engine TEXT NOT NULL, task TEXT NOT NULL, backend TEXT NOT NULL,
  backend_job_id TEXT NOT NULL, status TEXT NOT NULL, request_json TEXT NOT NULL, result_json TEXT,
  error_json TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
```
`models_json` null = every non-hidden catalog model; else a JSON array of allowed ids.

Error shape, every non-2xx:
```json
{"error": {"code": "<code>", "message": "<plain sentence>", "param": "<field or null>"}}
```
Codes (string enum): `unauthorized` 401, `forbidden_model` 403, `not_found` 404, `invalid_argument` 400, `unknown_model` 400, `media_too_large` 413, `media_type_mismatch` 400, `media_unreachable` 400, `rate_limited` 429 (with `Retry-After`), `concurrency_limit` 429, `upstream_error` 502, `generation_failed` / `generation_timeout` / `generation_cancelled` (inside a job's `error`, never an HTTP status). Unknown request fields → `invalid_argument` naming the field. Response headers on every authenticated route: `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset` (unix seconds).

`GET /v1/models` → `{"models":[{"id","aliases":[],"tasks":[],"resolutions":["480p","720p"],"aspect_ratios":["16:9","9:16","1:1"],"duration":{"min":5,"max":15},"audio":true,"fps":24,"tier":"draft|turbo|max","hidden":false}]}` derived from the catalog (resolution labels from `sizes` by the table below; a model with no 5–15 s frame choice is omitted).

Resolution label ↔ catalog size, by aspect ratio (only pairs the model lists are offered):

| label | 16:9 | 9:16 | 1:1 | 4:3 | 3:4 |
|---|---|---|---|---|---|
| 480p | 832×480 | 480×832 | — | 640×480 (WO-004) | 480×640 (WO-004) |
| 720p | 1344×768 (H3), 1280×704 (LTX / Wan) | 768×1344, 704×1280 | 768×768 | 1024×768 (WO-004) | 768×1024 (WO-004) |
| 1080p | 1920×1088 (LTX) | 1088×1920 | — | — | — |

`POST /v1/videos/jobs`:
```json
{"model": "draft", "prompt": "…", "duration": 5, "aspect_ratio": "16:9", "resolution": "480p",
 "seed": null, "prompt_enhance": false,
 "ref_images": [{"url": "…"}], "ref_audios": [{"url": "…"}], "ref_videos": [{"url": "…"}],
 "first_frame_image": "…", "last_frame_image": "…"}
```
Rules: `model` is a catalog id or alias; `prompt` 1–2000 chars; `duration` integer 5–15 → `frames` = the smallest catalog `frames.choices` entry ≥ `duration·fps`, else the largest ≤ max (report the actual frames and seconds); defaults `16:9`, `480p`, `prompt_enhance` false → `options["expand.prompt"]`; `ref_images` ≤ 8, `ref_audios` ≤ 4, `ref_videos` ≤ 4; keyframes and any `ref_*` together → `invalid_argument`; task inference: any `ref_*` → `ref2v`; `first_frame_image` with `last_frame_image` → `fl2v`; `first_frame_image` alone → `fl2v` if the model lists it, else `i2v`; otherwise `t2v`; the model must list the task, else `invalid_argument`. A `url` is either this API's file URL (`https://<worker>/v1/files/<file_id>`, resolved to `{r2: key}` for the engine) or a public `https://` URL (passed as `{url}`). Response 202: `{"job_id","status":"queued","model","catalog_model","width","height","frames","seconds","created_at"}`.

`GET /v1/videos/jobs/{job_id}` → `{"job_id","status":"queued|processing|succeeded|failed","model","catalog_model","width","height","frames","seconds","seed","fps","audio","video_url","audio_url","thumbnail_url","progress":{"stage","step","total_steps"},"error":{"code","message"}|null,"timings":{…as jobs.md…},"created_at","updated_at"}`; `video_url` only when `succeeded` (presigned, 24 h, as today). Status map: `IN_QUEUE→queued`, `IN_PROGRESS→processing`, `COMPLETED→succeeded`, `FAILED|TIMED_OUT→failed` (`generation_failed` / `generation_timeout`), `CANCELLED→failed` (`generation_cancelled`). `POST /v1/videos/jobs/batch-get {"job_ids":[…≤50]}` → `{"items":[…]}` in input order, unknown ids omitted. `POST /v1/videos/jobs/{job_id}/cancel` → the job.

`POST /v1/files/images|audios|videos` multipart field `file` (or raw body with `Content-Type`): limits 10 MB / 10 MB / 20 MB; accepted `image/jpeg|png|webp`, `audio/wav|mpeg|mp4|ogg|webm`, `video/mp4|quicktime|webm`; the first bytes must match the declared type (magic numbers), else `media_type_mismatch`. Stored at R2 `files/<workspace_id>/<file_id>`. Response 201 `{"file_id","file_type","mime_type","size_bytes","url","created_at"}`. `GET /v1/files/{file_id}` streams it to its own workspace only.

Admin: `POST /v1/admin/workspaces {name}` → workspace; `POST /v1/admin/workspaces/{id}/keys {name}` → `{key:{…view…}, secret}` once; `GET …/keys`; `DELETE …/keys/{key_id}` revokes. Rate limit: per key, `rpm` from the workspace, a fixed one-minute window counted in D1 (`rate_windows(key_id, window_start, count)`), 429 + `Retry-After` when exceeded.

### Steps
1. Write `tests/v1.test.mjs` and `tests/v1-keys.test.mjs` against a fake D1 (an in-memory stub of `prepare().bind().run()/all()/first()`), the existing fake RunPod / pod fakes, and a fake R2; every acceptance case above fails first.
2. Add `studio/d1/0001_v1.sql` and the `[[d1_databases]]` binding (`binding = "DB"`) to `wrangler.toml` — STOP first (decision 2 below).
3. Add `studio/v1.js` (routing for `/v1/*`, auth, rate window, the mapping functions `resolveModel`, `inferTask`, `canvasFor(label, aspect, model)`, `framesFor(duration, model)`, `buildJobInput`) and mount it from `handleApi` before the `/api/*` chain; `v1.js` calls `submitJob`'s forwarding and `jobStatus`'s normaliser, exported from `worker.js` (export the existing functions; do not copy them).
4. Add the files routes with magic-number sniffing (JPEG `FF D8 FF`, PNG `89 50 4E 47`, WebP `RIFF…WEBP`, WAV `RIFF…WAVE`, MP3 `ID3` or frame sync `FF Fx`, MP4 / MOV `ftyp` at offset 4, Ogg `OggS`, WebM `1A 45 DF A3`).
5. Add the admin routes behind `STUDIO_ADMIN_TOKEN`.
6. Write `docs/api/v1.md` (every route, field and code above, with one curl per route) and `docs/adr/0001-public-api-on-the-studio-worker.md` (Status / Context / Decision / Consequences).
7. Deploy to a staging Worker name (`fastvideo-studio-staging`, its own D1), mint a key, run the curl and the one real job on a pod; record the run.
8. Run full gates; fix until green.

### Non-goals
Billing and credits (WO-002); warm pools and priority (WO-003); new canvases (WO-004); webhooks; SDKs; the page (`studio/web/`) does not change; `/api/*` semantics do not change; no engine or worker-rs change.

### Decision points — STOP and ask
- Where the public API lives (Studio Worker vs fv-edge). Recommended: Studio Worker; requires a one-line reason from the owner. Record in `decision-log.md` and ADR-0001.
- Adding a D1 database to the Studio Worker (a new Cloudflare resource; the Worker has none today).
- The rate-limit primitive: D1 window counters as pinned, or Cloudflare's rate-limit binding (UNVERIFIED on this account's plan).
- Whether the public API accepts arbitrary public `https://` media URLs (the pod fetches them: SSRF surface) or only this API's file URLs. Pinned above as both; the owner may narrow it.
- Licensing: which catalog models may be listed on a paid API (LongLive-1.3B is CC BY-NC-SA; History Forcing has no licence). A `license` field per model in the catalog is a catalog schema change: STOP.

### Verification
Gates: the two commands in the acceptance criteria; `wrangler deploy --dry-run` for the bundle. UNVERIFIED until read from Cloudflare's docs or tested: D1 `batch()` atomicity for reserve-and-count, the 100 MB Worker body limit for multipart uploads (the existing `/api/uploads` already streams to R2; copy its path). Rollback: the `/v1/*` mount is one `if` in `handleApi`; removing it restores today's Worker, and the D1 tables are additive.

### Decision log entry (proposed)
2026-12-08 — Public developer API served by the Studio Worker at `/v1/*`, per-workspace keys in D1 (digests only), the Vivix W1.2 request shape mapped onto the catalog job contract. ADR-0001.
