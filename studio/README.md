# FastVideo Studio

The web app that drives the RunPod endpoint: one page in the Prompt Studio
style (same tokens, fonts and panels as `fastwan-rs` / `h3-rs` `web/demo.html`),
its form generated from `catalog/catalog.json`, and a Cloudflare Worker that
holds the RunPod key and proxies the jobs API.

```
studio/
  worker.js          the Worker: static assets + /api/* (no framework; one npm dependency, the Anthropic SDK for the writers' room)
  log.js             the Worker's request log: one JSON line per /api/* request
  wrangler.toml      bindings: assets (web/), R2 bucket UPLOADS, vars
  web/               the page: index.html, studio.css, js/{catalog,api,form,player,session,app}.js,
                     js/layout.js (the shell), js/log.js + js/phases.js (the log and the phase updates),
                     js/inplace.js (Edit, then Save or Cancel)
  tests/             node --test unit tests, the Playwright screenshot check, the mock server
  docs/              screenshots from the mock (light, dark, phone)
```

![light](docs/screenshot-light.png)

## The layout

The page is an app shell that fills the window (`web/js/layout.js`); nothing scrolls but the region
you are reading.

| Screen | What it shows |
|---|---|
| wide, 1360 px and up | the form as a **sidebar**, the views as **tabs** over the active one, and a **dock** on the right holding the pinned views, stacked (Queue and This session to begin with) |
| medium, 760 px and up | the sidebar and the tabs; the pinned views are tabs again |
| narrow, a phone | one view at a time, the form among them (Compose), with the tabs along the bottom |

- **Views**: Output (the clip, live stream, segments or story of the mode), Queue, This session, Log,
  Endpoint. The Queue's tab counts its unfinished jobs, the Log's the warnings and errors not yet seen.
- **Pin** (the pin in a view's header, on a wide screen) moves a view from the tabs into the dock, where
  it stays in sight beside whatever tab is open; pin again to send it back. A docked view **collapses**
  to its header with the chevron.
- **The sidebar** folds away with the button left of the title, and its right edge drags (or takes the
  arrow keys when focused; a double click resets it). Generate stays at its foot whatever is scrolled.
- **Folds**: each part of the form (Run on, Model, Task and prompt, Size / length / seed, Advanced, the
  equivalent command) and of the clip (Phases, what the worker ran) closes to one line that says what
  it holds: the model's name, the size and seed, the running phase.
- **In place**: a value that is read more than it is changed shows as text with **Edit**; Edit opens its
  field where it stands, with **Save** and **Cancel** (Enter or Ctrl/⌘ + Enter saves, Escape cancels),
  and nothing changes before Save. A clip's name, the story's logline and synopsis, and every card of
  the bible work this way; a story does not start over a card still open.
- Generating brings the Output forward, on a phone from the form's tab. The pins, the open tab, what is
  collapsed, the folds and the sidebar's width are kept in `localStorage` (`studio.layout`).

![wide](docs/screenshot-wide.png)

## The log and the phases

Everything that happens is one structured record (`web/js/log.js`):

```json
{"seq":14,"ts":"2026-12-13T20:16:41.076Z","level":"info","source":"job","event":"phase.changed",
 "msg":"Clip rp-1: Denoise → Decode after 36.6 s · 40 / 124","activity":"clip","job":"rp-1",
 "from":"denoising","to":"decoding","ms":36610,"elapsed_ms":61240,"model":"fasth3-v2","backend":"serverless"}
```

- **What is recorded**: a request that changed something (`request.ok`) or failed (`request.failed`,
  with the Worker's `X-Request-Id` as `rid`), a job submitted, every **phase** an activity moves through,
  a pod asked for, a stream opened or commanded, a segment asked for, the pod's own story events under
  their names (`segment.ready`, `direction.accepted`), the queue cleared, an error the page showed, a
  script error. Never the token, a prompt's media or a request body; secret-looking fields are masked.
- **Phases** (`web/js/phases.js`): a clip job's are the worker's stages; a warm-up's are download,
  stage, load; a pod's boot, tunnel, serve, ready; a stream's first frames, live, ended; a segment's
  and a story's their states. A change of phase is a `phase.changed` record with `from`, `to`, `ms`
  (how long `from` took) and `elapsed_ms`; a finished job's carries the worker's `timings`. The page
  sees a job through its polls (every 2 s), so stages that came and went between two polls are named
  in `skipped`, not timed: the worker's own seconds are in `timings`.
- **Where it shows**: the chip in the header and the left of the status bar are the phase running now;
  the right of the status bar is the newest record; a pod coming up and a model warming are steps
  above the output; segments and story parts are a chip each. The **Log** view lists the records
  newest first, each opening to its fields, with a level floor, a source and a word filter, Copy and
  Download as JSON lines, and Clear. The last 400 are kept across a reload (`studio.log`). *Record
  polls* also keeps every read that succeeds.

![log](docs/screenshot-log.png)

The Worker logs too (`log.js`): one JSON line per `/api/*` request, which Workers Logs indexes by field.

```json
{"ts":"2026-12-13T20:16:37.053Z","level":"info","event":"http.request","rid":"8f3c…","method":"POST",
 "route":"/api/jobs","status":202,"ms":184,"job":"rp-1","backend":"serverless","engine":"h3","model":"fasth3-v2","task":"t2v"}
```

`route` is the path with its ids taken out (`/api/jobs/:id`), the ids are fields of their own. A 5xx is
`error`, a 4xx `warn`, a change `info`, a read `debug`; the variable `LOG_LEVEL` (default `info`) is the
floor, so the page's polls are logged only at `debug`. Every API answer carries `X-Request-Id`
(Cloudflare's ray id when there is one), the same id as the line's `rid` and the page's.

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
| `POST /api/pod/warm` | `{model}`: fetch and stage the model's weights on the pod and start its engine (fv-serve, `h3 serve`, `fastwan serve`; ltx-rs / longlive-rs: the weights only) on the pod's thread; 202 `{state: "loading"}` while it runs, the pod's state otherwise, `ready {legacy: true}` on an older pod image, 409 `{error, busy: true}` while the pod works on or warms another model. The page also calls it ahead of the first job ("Warm the picked model"), and `POST /api/pod` takes `prewarm: [model]` (else `POD_PREWARM`) for the pod's boot |
| `GET /api/pod/warm/:model` | the warm-up: `{state: loading \| ready \| failed \| none, phase?: downloading \| staging \| loading, download?: {tree, files, files_done, bytes, bytes_done, rate_bps, eta_s}}`; the page shows "Downloading weights…" from it before a story, stream or segment session starts |
| `GET /api/story/writers` | who writes the bible: `{available, provider?, model?, why}` from the Worker's own LLM keys |
| `POST /api/story/bible` | `{premise, genre?, tone?, style?, provider?, model?}` → `{bible, provider, model, usage}`: title, logline, synopsis, style and cards for the cast, locations and props, written by the Worker's model (no pod); 503 without a key, 422 on a refusal |

Every answer carries `X-Request-Id` and is one line in the Worker's log (above).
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
# for live streams on a pod (docs/pod-mode.md): the Cloudflare account id and a token with
# Account > Stream > Edit only (every pod gets it; not the GitHub deploy token of the same name)
npx wrangler@4 secret put CLOUDFLARE_ACCOUNT_ID
npx wrangler@4 secret put CLOUDFLARE_API_TOKEN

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
node tests/screenshot.cjs --layout           # the shell at 1600, 1000 and 390 px: dock, pins, tabs, folds,
                                             # the log and its phase records, in-place edits, a reload;
                                             # writes docs/screenshot-{wide,log}.png
node tests/screenshot.cjs --queue | --story | --live | --segments   # each mode's flow
```

The Playwright check needs Chromium available to `require("playwright")`;
it fails on page errors and on any horizontal overflow, of the page or of a region inside it, at
every size it visits.

## Known limits

- The presigned URLs (video, audio, thumbnail) last 24 h; after that a
  session entry shows "expired" and the clip has to be generated again.
- One shared token for everyone who uses the page; no per-user accounts,
  quotas or pricing (design.md §4).
- Uploaded files are never deleted by the Studio; prune `uploads/` with an
  R2 lifecycle rule.
- The `op: info` panel renders whatever keys the worker returns; the exact
  shape is the worker's.


## Dedicated Gia video endpoints

Open /gia.html from Studio's top bar. Native FastWan (including embeddings), H3, LTX and LongLive are explicitly separate from serverless/pod queues. The dedicated API uses the existing Studio token and same-origin rules. GET /api/gia/catalog discovers configuration and limits. POST /api/gia/{family} accepts native prompt, frame, seed, model or embedding format fields; POST /api/gia/{family}/prepare performs a readiness check. FastWan can return NDJSON progress/chunks with Accept: application/x-ndjson. LongLive 202 returns a signed /longlive/jobs/... path; GET /api/gia plus that path to poll. Never POST again on timeout. No cancellation contract is advertised.

Deploy the text-encoder-rs gateway's StudioMediaService and McpMediaService named entrypoints first. Deploy Studio next, including its GIA_MEDIA binding; the hosted MCP reconciler requires its private GIA_MEDIA binding and GIA_MEDIA_OUTPUTS R2 bucket. Do not set a public bypass token or expose service bindings to unrelated workers. The legacy queue and paid reservations retain their existing contract.
