# FastVideo Studio

The web app that drives the RunPod endpoint: one page in the Prompt Studio
style (same tokens, fonts and panels as `fastwan-rs` / `h3-rs` `web/demo.html`),
its form generated from `catalog/catalog.json`, and a Cloudflare Worker that
holds the RunPod key and proxies the jobs API.

```
studio/
  worker.js          the Worker: static assets + /api/* (no framework; one npm dependency, the Anthropic SDK for the writers' room)
  wrangler.toml      bindings: assets (web/), R2 bucket UPLOADS, vars
  web/               the page: index.html, studio.css, js/{catalog,api,form,player,session,app}.js
  tests/             node --test unit tests, the Playwright screenshot check, the mock server
  docs/              screenshots from the mock (light, dark, phone)
```

![light](docs/screenshot-light.png)

## What the page does

- **Model** first: a segmented control of families (H3, FastWan, LTX-2.5,
  Wan 2.2, H3 via FastVideo), then the family's model cards (recommended
  first, four shown, "Show N more"; hidden models never, `verify`-flagged
  ones with an "unverified recipe" pill). Then a **task** chip the model
  supports, the **prompt** (five example chips; a negative prompt only when
  the model takes one), the task's **inputs** (drop zones for first / last
  frame, references, audio, video, draft; a finished clip from this session
  can be picked as the video or draft input), **size**, **length**, **seed**.
- **Advanced** is one disclosure listing the model's knobs at the recipe
  defaults (`catalog.knobs[k].default` overridden by `model.knob_defaults`),
  rendered by type, `when` conditions respected, "Reset to recipe".
- The **equivalent command line** (`h3 generate …`, `fastwan generate …`, or a
  `curl` against fv-serve's `/fv/v1/jobs`) is built client-side from the
  recipe and the current knobs, with a Copy button.
- **Clip**: the MP4 plays from the presigned URL when the job completes; the
  stages grid (Queue, Stage weights, Load, Encode, Prepare, Denoise n/N,
  Decode f/F, Upscale, Mux, Upload) follows the worker's `progress_update`
  stream, with seconds from `output.timings` once done; Cancel while
  running; Download MP4 / WAV (h3) / Open in new tab; the command the worker
  ran.
- **Queue**: every job the studio started, serverless and pod, from any browser
  (`GET /api/jobs`, every 4 s while one is queued or running): status (`queued #2`,
  the running stage), model, backend, prompt, age, and a Cancel per unfinished job;
  **Clear queue** cancels every queued job (running ones go on), **Cancel all** the
  running ones too, each after a confirm (on the serverless endpoint a purge also
  drops queued jobs other clients started). *Show finished* lists the last 50.
- **This session**: the last 24 jobs in `localStorage` (`studio.session`),
  click to reopen (re-fetched while not terminal; "expired" after
  `expires_at`). **Endpoint** under it: the last `op: info` result with a
  Refresh.
- Polling every 2 s while `IN_QUEUE` / `IN_PROGRESS`; `delayTime` shown as
  the queue wait; a 401 re-locks the page. The form (model, task, size,
  length, knobs per model, prompt) persists in `studio.form`.

## The Worker's API

| Route | Does |
|---|---|
| `GET /api/catalog` | the catalog JSON (public) |
| `GET /api/health` | RunPod `/health` passthrough: `{label, workers, jobs}` |
| `POST /api/jobs` | body = the `jobs.md` input → RunPod `/run` with `policy.executionTimeout` 30 min; `{id, status}` |
| `GET /api/jobs/:id` | RunPod `/status/:id` normalised to `{id, status, progress?, output?, error?, delayTime?, executionTime?}`; a COMPLETED job whose output is `{error, where}` is reported as `FAILED` |
| `POST /api/jobs/:id/cancel` | RunPod `/cancel/:id` (or the pod's, for a `pod_` id) |
| `GET /api/jobs` | the queue: every job the studio started, newest first, `{jobs: [{id, backend, status, engine, model, task, prompt, submitted, stage?, position?}], endpoint, errors}`. RunPod lists no serverless jobs, so `POST /api/jobs` indexes each one in the bucket (`studio/jobs/`, an empty object per job, its fields in `customMetadata`, kept 7 days; the last 50 shown, the 30 newest unfinished asked of RunPod, `EXPIRED` once RunPod forgets one); the pod's come from its `GET /jobs`. `endpoint` is RunPod's `/health` counts, which include jobs other clients queued. A side that cannot be read is named in `errors`, the other still listed |
| `DELETE /api/jobs` | clears the queue: RunPod `/purge-queue` (every queued job of the endpoint, any client's; running ones go on) and the pod's `DELETE /jobs`; `?backend=serverless\|pod` for one side, `?running=1` cancels the running jobs too. `{serverless: {removed, stopped}, pod: {cancelled, stopped}}`, a failed side as `{error}`. A pod image older than `DELETE /jobs` is cleared job by job |
| `POST /api/uploads` | raw body + `X-File-Name` (or multipart), ≤ 512 MiB, into R2 under `uploads/<yyyy-mm>/<random>-<name>`; `{r2, bytes, mime}` |
| `POST /api/info` | RunPod `/runsync` with `{"input": {"op": "info"}}`, 60 s timeout |
| `POST /api/pod/warm` | `{model}`: fetch and stage the model's weights on the pod (and start fv-serve for a fastvideo-rs model) on the pod's thread; 202 `{state: "loading"}` while it runs, the pod's state otherwise, `ready {legacy: true}` on an older pod image |
| `GET /api/pod/warm/:model` | the warm-up: `{state: loading \| ready \| failed \| none, phase?: downloading \| staging \| loading, download?: {tree, files, files_done, bytes, bytes_done, rate_bps, eta_s}}`; the page shows "Downloading weights…" from it before a story, stream or segment session starts |
| `GET /api/story/writers` | who writes the bible: `{available, provider?, model?, why}` from the Worker's own LLM keys |
| `POST /api/story/bible` | `{premise, genre?, tone?, style?, provider?, model?}` → `{bible, provider, model, usage}`: title, logline, synopsis, style and cards for the cast, locations and props, written by the Worker's model (no pod); 503 without a key, 422 on a refusal |

Every route but the catalog needs `Authorization: Bearer <STUDIO_TOKEN>`;
POSTs with a foreign `Origin` are refused (403); API responses carry
`Cache-Control: no-store`. The page sends images up to 6 MiB inline as
`{b64, mime}` and everything else through `/api/uploads` as `{r2}`.

## Deploy

From `studio/` (wrangler 4, no install needed):

```sh
# once: the uploads bucket (name from wrangler.toml), then the secrets
npx wrangler@4 r2 bucket create fastvideo-studio-uploads
npx wrangler@4 secret put RUNPOD_API_KEY
npx wrangler@4 secret put RUNPOD_ENDPOINT_ID
npx wrangler@4 secret put STUDIO_TOKEN        # any long random string; the page asks for it once
# for live streams on a pod (docs/pod-mode.md): the Cloudflare account id and a Stream token
npx wrangler@4 secret put CF_ACCOUNT_ID
npx wrangler@4 secret put CF_STREAM_API_TOKEN

npx wrangler@4 deploy
```

### Deploying from GitHub (the normal way)

`.github/workflows/studio-deploy.yml` deploys the Worker on every merge to `main` that touches the
Studio, the catalog or the worker image, and on **Actions > studio-deploy > Run workflow**. A pull
request runs the Worker's tests and a `wrangler deploy --dry-run`. A deploy points `POD_IMAGE` at the
worker image of the same commit (it waits for that commit's `worker-image` run when the commit changes
what the image contains, else it takes the newest image built from `main`), then smoke-tests the live
catalog, then, when `RUNPOD_API_KEY` is set, rolls the serverless endpoint to the same image
(`scripts/runpod/endpoint.py image`). The `POD_IMAGE` in `wrangler.toml` is only the fallback for a
local `wrangler deploy`.

Set up once, in the repository's Settings > Secrets and variables > Actions:

| | name | what |
|---|---|---|
| secret | `CLOUDFLARE_API_TOKEN` | an API token that can edit Workers scripts on the account |
| secret | `CLOUDFLARE_ACCOUNT_ID` | the account id |
| secret | `RUNPOD_API_KEY` | optional: to roll the endpoint's image |
| variable | `RUNPOD_ENDPOINT_ID` | optional: that endpoint |
| variable | `STUDIO_URL` | optional: the Worker's URL for the smoke test |

The jobs run in the `production` environment (Settings > Environments): put the secrets there instead,
and a required reviewer, to hold a merge until someone approves the deploy. A manual run takes an
`image_tag` (`sha-abc1234` or a whole reference) to deploy an older or a branch-built image, and can
deploy only the Worker or only the endpoint.

```sh
gh workflow run studio-deploy.yml -f image_tag=sha-abc1234 -f deploy_endpoint=false
```

Secrets survive every deploy. Plain-text variables added in the dashboard
survive only because `wrangler.toml` sets `keep_vars = true`; without it a
deploy replaces them with the file's `[vars]`. Put tokens in secrets.

`ENDPOINT_LABEL` (a `[vars]` entry) is shown in the header next to the
status. The endpoint's worker must be able to read the `uploads/` prefix of
that bucket (the `{r2}` media form in `jobs.md`): give it the bucket's
credentials, or point `bucket_name` at the bucket the worker already reads.

Custom domain: this is a Worker with static assets, not a Pages project, so
the domain is added under the Worker's *Settings → Domains & Routes* (or
`routes = [{ pattern = "studio.example.com", custom_domain = true }]` in
`wrangler.toml`). The page is same-origin with the API, so no CORS setup is
needed.

## Run it locally against a mock

```sh
node tests/screenshot.cjs --serve [--port 4571]
```

keeps a tiny Node server up that serves `web/` and mocks `/api/*` (token
`studio-test`): a submitted job walks through the stages over ~3 s and
completes with a small real MP4 (made with ffmpeg if installed, else
`tests/fixtures/test.mp4`). For the real Worker locally: `npx wrangler@4 dev`
with the secrets in a `.dev.vars` file.

## Tests

```sh
node --test tests/*.test.mjs          # Worker (fake RunPod fetch, in-memory R2) + form helpers
node tests/screenshot.cjs             # Playwright: unlock, H3 → FastH3 V2 → t2v, generate, wait
                                      # for the clip; writes docs/screenshot-{light,dark,phone}.png
node tests/screenshot.cjs --family fastwan   # the form regenerates for FastWan (no screenshots)
node tests/screenshot.cjs --family ltx       # … and for LTX-2.5
```

The Playwright check needs Chromium available to `require("playwright")`;
it fails on page errors and on any horizontal overflow at phone width.

## Known limits

- The presigned URLs (video, audio, thumbnail) last 24 h; after that a
  session entry shows "expired" and the clip has to be generated again.
- One shared token for everyone who uses the page; no per-user accounts,
  quotas or pricing (design.md §4).
- Uploaded files are never deleted by the Studio; prune `uploads/` with an
  R2 lifecycle rule.
- The `op: info` panel renders whatever keys the worker returns; the exact
  shape is the worker's.
