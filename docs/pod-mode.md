# Pod mode: Fast Video Studio on a persistent pod

Owner decision (2026-11-19): the Studio runs two backends. **Serverless**
(the RunPod queue endpoint, `docs/design.md`): one job, one MP4, a worker
that idles out after 5 s; cold starts, no state between jobs. **Pod**: one
persistent RunPod pod running the same worker image in `serve` mode, with
every sidecar kept resident, and three ways to use it, all on it at once:

| mode | what the page does | what the pod does |
|---|---|---|
| **Warm clip jobs** | the form as today, `backend: pod` | the job pipeline over HTTP (`POST /jobs`), no queue delay, no cold start: a second job of the same model skips staging and load |
| **Live stream** | Start from a premise, a style and the Story bible's cast, watch it over WHEP, direct it ("go there now", "add as the next beat"), stop | a fal-style director session of fv-serve (`/fv/v1/director/sessions`) with Story's writer (Qwen3-VL) and Cloudflare Stream as the output, for clip models and causal ones alike: [Live is a director session](#live-is-a-director-session) |
| **Segments** | ask for 5–10 s segments of one stream, a prompt per segment, play them back to back | fv-serve's `/v1/segments`: one continuous rollout (causal) or clips chained on the last frame (clip models), each segment an MP4 the pod uploads to R2 |

The serverless backend stays exactly as it is; the pod backend is opt-in
per page (the choice persists in the browser).

## 1. The pod

- **Image**: the worker image (`ghcr.io/zaitrarrio/fastvideo-studio-worker`),
  started as `studio-worker serve` (the container's CMD; the serverless
  entrypoint is the same binary with no arguments). Same engines, same
  catalog, same R2 staging; the sidecars (`h3 serve`, `fastwan serve`, one
  `fv-serve` per process group) stay resident for the pod's life.
- **Created by the Studio Worker** (Cloudflare) on the provider and GPU the
  page picks (`studio/providers.js`; LongLive Studio's chooser):
  - **RunPod**, through its REST API v2 (`POST /v2/pods`): `image`, `cloud:
    SECURE`, `gpu {id, count: 1}` (the request's `gpu`, one of
    `RUNPOD_GPUS`; default `POD_GPU`, the RTX PRO 6000 Blackwell Server
    Edition), `disk` (`POD_DISK_GB`, 300: the staged trees), `ports
    ["8000/http"]`, with the EU weights volume (`POD_VOLUME`, `bz0ofkfx45`)
    at `/runpod-volume` in its data centre (`POD_DC`, EU-RO-1) unless the
    request says `volume: false` (then any data centre, the weights fetched
    from R2 onto the disk), `cmd ["serve"]`, and the env of the serverless
    endpoint (the `{{ RUNPOD_SECRET_… }}` R2 references, `STUDIO_IMAGE`) plus
    `STUDIO_SERVE_TOKEN` (a per-pod random bearer token the Worker mints),
    `STUDIO_POD_HOURS` (the wall-clock cap), `STUDIO_PROVIDER=runpod`,
    `RUNPOD_API_KEY` + `RUNPOD_POD_ID` (so the pod can terminate itself at
    the cap), and for streams `FV_CF_ACCOUNT_ID` / `FV_CF_STREAM_API_TOKEN`
    (Cloudflare Stream, from the Worker secrets `CLOUDFLARE_ACCOUNT_ID` / `CLOUDFLARE_API_TOKEN`).
    Offers (`GET /api/offers?provider=runpod`) are the GPU list priced by
    RunPod's `gpuTypes` GraphQL query, with the stock overall and at the
    volume's data centre.
  - **Vast.ai**, through its REST API (`GET /bundles/` with the floors
    `VAST_FLOORS`: compute capability ≥ 8.0, CUDA ≥ 13, ≥ 16 vCPU, ≥
    `POD_MIN_RAM_GB` RAM, `POD_DISK_GB` of disk, ≥ 500 Mb/s down, reliability
    ≥ 0.98, one GPU, on-demand; `PUT /asks/{offer_id}/` with `runtype:
    "args", args: ["serve"]`). A Vast box gets no `{{ RUNPOD_SECRET_… }}`
    references: the Worker hands it the **real R2 keys from its own
    secrets** (`VAST_R2_SECRETS`: `FV_R2_ENDPOINT`, `FV_R2_ACCESS_KEY_ID`,
    `FV_R2_SECRET_ACCESS_KEY`, `FV_R2_BUCKET`, `STUDIO_R2_ACCESS_KEY_ID`,
    `STUDIO_R2_SECRET_ACCESS_KEY`; `POST /api/pod` is 503 naming the missing
    ones), `STUDIO_PROVIDER=vast`, `STUDIO_TUNNEL=cloudflared` and
    `STUDIO_API` (the Worker's origin, `PUBLIC_URL` or the request's). Vast
    exposes a box as an IP and a port, which a Worker cannot fetch, so
    `studio-worker serve` runs a `cloudflared tunnel --url` quick tunnel in
    front of itself and announces its `https://*.trycloudflare.com` name to
    `POST /api/pod/announce` with the pod token as the bearer (the Worker
    accepts only that token and only a trycloudflare name); until then the
    pod shows as *waiting for its tunnel* and jobs are 409. At the cap the box
    deletes itself with the instance-scoped `CONTAINER_API_KEY` Vast injects
    (`DELETE /api/v0/instances/{CONTAINER_ID}/`). No volume on Vast: the
    first job of a model fetches its weights from R2.
  - `GET /api/pod/options` tells the page which providers have a key on the
    Worker (`RUNPOD_API_KEY`, `VAST_API_KEY`; for Vast also whether the R2
    secrets are there), the RunPod GPU list, the volume and the defaults
    (GPU, hours, max hours 24, disk, RAM floor).
- **Reached at** `https://<pod>-8000.proxy.runpod.net` (RunPod's HTTPS
  proxy) or the announced tunnel name (Vast), only from the Worker, with the
  pod token. The page never holds it.
- **Record**: the Worker keeps the one current pod in the R2 bucket at
  `studio/pod.json` (`provider`, `id`, `url` (null until a Vast box
  announces its tunnel), `token`, `image`, `gpu`, `dc`, `volume`, `hours`,
  `label`, `created_at`); `GET /api/pod` joins it with the provider's status
  and the pod's `/health`.
- **Lifetime**: the Worker starts and stops it on request (`POST` / `DELETE
  /api/pod`); the pod exits and terminates itself at `STUDIO_POD_HOURS`
  (default 4) whatever the Worker does, the serverless scripts' backstop
  rule. One pod at a time (one GPU; a second `POST` is 409).

## 2. `studio-worker serve`

A small HTTP server (`tiny_http`, no async runtime, the crate's style) on
`STUDIO_SERVE_BIND` (`0.0.0.0:8000`; fv-serve therefore binds the worker's
fastvideo port, 8010, never the config file's 8000: the first stream on a
pod died with "Address already in use", 2026-11-20), bearer `STUDIO_SERVE_TOKEN` on every
route (`STUDIO_SERVE_NO_AUTH=1` only for tests).

| route | behaviour |
|---|---|
| `GET /health` | `{ok, uptime_s, busy, queued, jobs_done, pod}` |
| `GET /info` | `op: info` (the catalog, trees, resident sidecars, GPU) |
| `POST /jobs` | the serverless job input (`docs/jobs.md`; `{"input": …}` or the input itself) → 202 `{id, status: IN_QUEUE}`. Jobs run one at a time, FIFO, on the pod's one GPU |
| `GET /jobs/{id}` | RunPod's status shape, so the Worker's normaliser is shared: `output` is the last progress record while `IN_PROGRESS` and the result once `COMPLETED`; `delayTime` / `executionTime` in ms |
| `POST /jobs/{id}/cancel` | queued → `CANCELLED`; running → the engine sidecar is stopped and the job ends `CANCELLED` |
| `GET /jobs` | the recent jobs (the last 64), newest first: `prompt` cut to 200 characters, `stage`, `position` in the queue while queued (1 runs next) |
| `DELETE /jobs` | clears the queue: every queued job (and one held for a live stream) → `CANCELLED`; `?running=1` stops the running one too, as its cancel does → `{cancelled, stopped}` |
| `POST /streams`, `GET /streams/{id}`, `POST /streams/{id}/commands`, `DELETE /streams/{id}` | phase 2: a director session on the model's process group (below), `output.kind = cloudflare`; the page gets `playback.whep_url`. On an fv-serve without them, its `/fv/v1/streams`: that does not pad a stream's canvas, so the pod rounds it up to the family's side multiple (LTX 64, else 32: 832×480 goes out as 832×512 on LTX); a clip stream whose clips all failed before the first picture is stopped by the page with the engine's reason, instead of fv-serve's silent 300 s |
| `GET /sessions`, `DELETE /sessions/{id}` | what is open on the pod: `{sessions: [{id, kind: live \| segments \| story, model, prompt, started_at, segment_count?, segments?}]}`, and its stop, whichever kind it is. **One session at a time**: opening a stream, a segment stream or a story while another is open answers 409 `{where: "session", sessions}`. A session whose fv-serve died is freed by its stop. Listing does not count as watching: a live stream nobody asks about still ends after 120 s |
| `POST /segments`, `GET /segments/{id}`, `GET` / `DELETE /segments/streams/{id}` | phase 3: fv-serve's `/v1/segments`; a finished segment's MP4 is uploaded to R2 and answered as a presigned `video_url` |
| the same routes for an **h3-engine model** (`h3-plug4`, `h3-turbo4/8`, `h3`, `h3-cfg`: text to video and first-frame to video) | the picture-continuous H3 chain (`h3seg.rs`): segment 0 (or one with `reset`) is a `t2v` job, segment *i* + 1 an `fl2v` job whose first image is the last frame of segment *i* (the segment before must have finished: 409 otherwise), one seed per stream. Jobs run on the pod's queue, so no request waits on a render; the frame count is the nearest of the model's choices (124 = 5.2 s at least), the canvas follows `resolution` / `aspect_ratio` on the 32 px grid. The MP4 is mirrored (audio edges faded) like fv-serve's. Why not fv-serve's H3 segments: their first frame misses the anchor by 40 - 76 of 255, the h3 engine's by 4.2 |
| `POST /story`, `GET /story[/{id}[/events]]`, `POST /story/{id}/directions \| ack`, `DELETE /story/{id}` | story streams ([story-streams.md](story-streams.md)): a world bible, a direction queue and a pipeline that plans segment *n* + 1 while *n* renders, chained on the last frame through the h3 engine |

fv-serve gets `FV_PUBLIC_BASE_URL=http://127.0.0.1:<its port>`: left to
itself it discovers the pod's public base and hands back
`https://<pod>-<its port>.proxy.runpod.net/files/...`, which only the one
exposed port answers (and which would fetch the worker's own artifacts over
the internet). The worker is fv-serve's only client and reads them over
loopback.

A stream or a segment session stages the model's trees before it starts
fv-serve, exactly as a job does (`fastvideo_serve`): fv-serve loads its
resident model at start, and without the weights that load fails and its
`/ping` answers 503 `{"status":"failed"}` (2026-11-21, the first segment
session on a pod). The first stream of a model therefore costs its staging
and its load, like the model's first job.

fv-serve keeps **one** model resident and swaps only for a job, while its
live-stream and segment sessions refuse a model that is not resident, so a
session for a sibling of the loaded model restarts fv-serve with its own
model resident (`ensure_serve`'s `need_resident`; `/health` reports the
variant each sidecar holds). A session for another model while one is open
would kill it, so that is a 409 naming the open session. A session fv-serve
has forgotten (a segment that failed at the open, an idle close) is pruned
by the job loop, which would otherwise wait for it forever.

Jobs, streams and segments share the GPU: a live stream or a segment session
holds its fv-serve, so a job for another process group waits in the queue
until the stream is stopped (`make_room` cannot stop a session the page is
watching); the status says so (`stage: queued`, detail "waiting for the
live stream").

### Live is a director session

Since 2026-12-31 (owner decision: "Rebuild Live on the Director engine with
Story's writer"). Before, a live stream was a plain `/fv/v1/streams`: a clip
model played its opening clip and then waited for prompts, nobody wrote the
next one, and each clip was generated from the prompt alone. A director
session keeps producing by itself: the writer plans the next segment from the
premise, the style, the cast, the directions and what has been written, a
clip model starts each chunk on the last frame of the one before (a cut
excepted), and a causal model runs one rollout. The engine side is
fastvideo-rs's ADR-0026 and `docs/serve/director-sessions.md`; here
`worker-rs/src/dirstream.rs` translates.

- `POST /streams` takes `prompt` (the premise), `upsample` (default true),
  `style`, `entities` (at most 4 Story cards), `seed`, `max_seconds`, and the
  page's `width` / `height`, which become the director's tier and shape. A
  canvas that is not a live size streams the tier below it and the answer's
  `note` says so.
- The writer is the llama-server of Story, shared: `FV_UPSAMPLER_*` in
  fv-serve's environment name it. Its first start fetches the weights, so it
  is prepared on a thread and `POST /streams` answers 202 `{state: loading,
  phase: writer}` after 60 s (`STUDIO_WRITER_WAIT_MS`); the Worker asks again.
  When it cannot start, the stream opens on the prompts as written and
  carries `writer_error`.
- Who writes (2027-01-01, owner decision: "Connect Claude Haiku"). A model the
  catalog marks `"live_writer": "hosted"` (`ltx25-distill-graph-nvfp4`) is
  written by Claude: with the writer off the GPU its 5 s chunk takes 4.4-4.9 s
  instead of 6.0-6.3, and llama-server on the CPU was too slow
  (`docs/runs/2027-01-01-runpod-pro6000-live-fast-ltx`). fv-serve asks a
  loopback relay (`worker-rs/src/livewriter.rs`, port 18082), the relay asks
  the Studio Worker (`POST /api/live/writer`, `studio/livewriter.js`) with the
  pod's own token, and the Worker calls Claude: the model key never reaches the
  pod. llama-server stays loaded and idle; when the Studio fails it writes that
  segment and the next 60 s. Every other model is written by llama-server.
  `LIVE_WRITER_MODEL` (`studio/wrangler.toml`) names the Claude model, or
  `local` for llama-server everywhere; a pod learns it when it is created
  (`STUDIO_LIVE_WRITER_URL`). The premise, style, cards and directions of such
  a stream are sent to Anthropic. The stream object's `writer` is `hosted` or
  `local`, whoever wrote last.
- Commands: `set_prompt` goes there now (what is planned and not yet built is
  thrown away), `append` plays after what is planned. There is no pause,
  autoplay or reset (400).
- The stream object is the session's view with `mode: "director"`,
  `status.output_state` and the written `segments`.
- Looking at a session (`GET /streams/{id}`) keeps it alive; one nobody has
  looked at for 120 s ends. The pod's own housekeeping therefore reads only
  the list.
- An fv-serve image without the route (404) gets a plain stream as before,
  with the old controls. The config mounts the director for no fal app
  (`fal_apps = []`), so nothing else of fal's API is served.

## 3. The Worker and the page

- `POST /api/jobs` takes `backend: "serverless" | "pod"` (default
  serverless); pod job ids are `pod_<id>` and `GET /api/jobs/pod_…` /
  `cancel` route to the pod. `GET /api/pod`, `POST /api/pod`, `DELETE
  /api/pod` manage the pod. `/api/health` adds the pod's summary.
- The page gets a **Run on** switch (Serverless queue | Pod) with the pod's
  state and Start / Stop; with no pod, a chooser: provider tabs (RunPod |
  Vast.ai, a tab disabled when the Worker has no key for it), the offers
  with price and stock (RunPod: the GPU list, stock at the volume's data
  centre when the volume box is ticked; Vast: the matching boxes, cheapest
  first), the volume checkbox (RunPod), the hours cap and a label. In pod mode the form is unchanged for clip jobs
  (warm), and two more modes appear: **Live** (model, opening prompt,
  the prompt model, style and cast, Start; a WHEP player; a steer box with
  Go there now / Add as the next beat / Stop; the written segments and the
  stream's state line) and **Segments** (a prompt per
  segment, duration, Next segment; two `<video>` elements alternating so the
  next MP4 is loaded while one plays).
- The pod box lists what is **open on the pod**, with Open and Stop. A page
  that loads follows the session the pod is running (its mode, its model, a
  segment stream's segments); only the recording of the live picture, which
  lives in the tab, is lost. Until the session is stopped the Start buttons
  say so and nothing else starts. A live picture that stops arriving for 12 s
  is connected again.
- Everything the page sends still goes through the Worker with the studio
  token; the pod token never reaches the browser.

## 4. Validation

- Synthetic: `cargo test -p fastvideo-studio-worker` runs the serve routes
  (auth, a job through the pipeline, cancel, status shapes) and the Studio's
  `node --test` runs the Worker's pod routes against fakes of RunPod v2 and
  of the pod.
- On a pod (RTX PRO 6000, EU-RO-1): warm jobs (the second job of a model
  reports `stage_s` 0 and a small `load_s`), a clip-queue stream of
  `fasth3-4step-vsa-480p-taeh3` and a causal one of `sfwan21-1.3b` (the
  Cloudflare live input reaches `publishing`, WHEP playback answers), three
  segments of `sfwan21-1.3b` played back to back. Recorded under
  `docs/runs/`.

## 5. Phases

1. `studio-worker serve` + the Worker's backend switch and pod lifecycle +
   warm clip jobs in the page. Done; validated on a pod
   (`docs/runs/2026-11-19-runpod-6000w-pod-mode`).
2. Live streams (clip queue / causal) with WHEP playback and steering.
   Done on the synthetic tests; the pod validation needs the Cloudflare
   Stream secrets (`CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`) on the Worker,
   which the agent sandbox cannot pass into a pod.
3. Segments. Done on the synthetic tests (the pod side mirrors each
   finished MP4 into the bucket under `segments/<stream>/<index>-<id>.mp4`
   and answers a presigned URL; the fake fv-serve finishes a segment on
   its first status read). Not yet run on a pod.


## `/warm`: staging and loading outside the proxy's 120 s

RunPod's proxy cuts a request at 120 s (a 524), and the pod answers one request at a time. Opening a
live stream or a segment session on a cold model stages the trees and starts fv-serve first, which
takes minutes (2026-12-05: a stream on `ltx25-distill-sol` died at the proxy, the Worker's 503).
`POST /warm {model}` starts that on a thread and answers `202 {state: "loading"}` at once;
`GET /warm/<model>` answers `loading`, `ready {load_s}` or `failed {error, where, log_tail}`. The
Worker calls it before `/streams` and `/segments` and polls every 4 s for up to 9 minutes; an older pod
image answers 404 and the open call loads the model itself, as before.

### Downloading weights is a state (2026-12-09)

A pod without the volume fetches a model's trees from R2 on its first use: ~130 GB for the H3
family. That used to happen inside the story's thread or the warm-up with nothing to show for it:
the page's `POST /api/story` timed out at 70 s while the Worker waited on the warm-up, the story
never existed, and the pod read "idle" for the whole download (2026-12-09, pod `16xwyybm1avfpw`,
no volume, `fasth3-4step-vsa` fetching `h3-base`). Now:

- **R2 fetches go through weights-rs** (`worker-rs/src/weights.rs` `fetch_objects`, the `weights`
  crate pinned by rev in `Cargo.toml`, as longlive-studio's host does): every file of a tree is
  one item with its manifest size and SHA-256, presigned for 12 h, fetched as ranges over 32
  workers (`FETCH_JOBS`), written in place into `.part` and recorded in `.part.done` so a stopped
  fetch resumes with the missing ranges, hashed before the rename, the straggler watchdog cutting
  slow GETs. A file already at its size is kept. The old per-file `get_file` loop (8 threads, no
  resume, size check only) is gone.
- **The fetch's progress is visible.** `WeightsResolver::download` holds a `Download` the crate's
  events feed (files / bytes done, rate, eta, the file in flight, the error); `GET /health` carries
  `warming` (model → `downloading | staging | loading`) and `download`; `GET /warm/<model>` carries
  `phase` and `download` while loading.
- **Every engine's model is warmable.** `POST /warm` takes h3 / fastwan models too and fetches +
  stages their weights; since 2026-12-13 it also starts their engine on an idle pod ("Warm before
  the first job" below). A fastvideo-rs model is staged and its fv-serve started, as before.
- **The Worker exposes it to the page**: `POST /api/pod/warm {model}` (202 while loading, the
  pod's state otherwise; `ready {legacy: true}` on an older image) and `GET /api/pod/warm/<model>`
  (`none` when the pod forgot it). `POST /api/story` takes one look at the warm-up first and
  answers 503 naming the phase ("h3-plug4 is not ready yet: downloading weights (h3-base: 65 GB of
  130 GB, 1.00 GB/s, about 1 min left); follow its warm-up …") instead of opening a story on a
  model whose weights are not there; `/streams` and `/segments` keep the Worker-side poll.
- **The page waits it out** (`web/js/warm.js`): Start story / Start stream / First segment first
  POST the warm-up and poll it every 2 s, the panel showing "Downloading weights for h3-base: 40 GB
  of 130 GB, 3 of 12 files, 1.10 GB/s, about 1 min left." and the button "Downloading weights…",
  then "Staging weights…", then "Loading the model…"; only a ready warm-up opens the story, and only
  then does the button say "Starting…". The pod line shows "downloading weights" (with the same
  figures) whenever `/health` reports a fetch, whoever started it. `tests/screenshot.cjs --story`
  drives the state against the mock (`docs/screenshot-downloading.png`).
- **A warm-up is idempotent** (2026-12-09, the first story through the new page): the pod's
  `POST /warm` answers a warm-up that is loading, or ready and still holding (fv-serve resident
  with the model, `fastvideo::is_resident`; the trees linked, `WeightsResolver::model_present`),
  with that entry (200). Before, any state but `loading` started a new one, so the Worker's look
  before `/story` turned every ready model back into `loading` and answered "fasth3-4step-vsa is
  not ready yet: loading the model" on every start. The Worker's look is a `GET /warm/<model>`
  now (a `POST /warm` only when the pod has no warm-up for the model), so it also works against
  a pod still running the older image.

### Warm before the first job (2026-12-13)

The every-model run of 2026-12-12 had the first job of a model at 90-440 s against 4-11 s warm,
and `h3-plug4`'s first segment at 146 s against 16.5 s after it. Four changes, none of them run on
a GPU yet (the pod and the engines here are stand-ins in the tests):

- **A warm-up starts the engine.** `POST /warm` for an h3 / fastwan model used to stage the weights
  only and answer `ready {weights_only: true}`, so the first job loaded the model. On an idle pod it
  now starts the engine's `serve` at the recipe's defaults as well (`worker::start_resident`; `ready
  {weights_only: false, stage_s, load_s}`), and a job whose flags give the same sidecar key finds it
  resident. A job that arrives while the engine is still loading joins that load
  (`SidecarManager::ensure`) instead of restarting it. ltx-rs and longlive-rs have no `serve`: their
  warm-up is the weights (`weights_only: true`) and each job still loads the model.
- **A warm-up never takes the GPU from work.** The pod answers `409 {busy: [...]}` when a job is
  running or queued, or a live stream, segment stream or story is open, on another model, and when
  another model's warm-up is in flight (one at a time: they share the disk and the GPU). A ready
  warm-up holds while its engine is still up for that recipe (`warm_holds`).
- **The pod warms at boot.** `STUDIO_PREWARM="model[,model…]"` warms those models in order on a
  thread as soon as `serve` is up. The Worker sets it for a new pod from the request's `prewarm`
  (the page sends the picked model) or its `POD_PREWARM` var; at most three, each a warmable model.
- **The page warms the picked model** (`web/js/prewarm.js`; "Warm the picked model" in the pod
  panel, on by default): when the pod turns ready and 1.5 s after another model is picked, it posts
  the warm-up and shows it as "Warming ahead" above the output. It never asks while a clip is being
  submitted, a job is queued or running, or a stream, segment or story is open, once per pod and
  model, and it takes the pod's 409 quietly (a debug line in the log). A start that needs the model
  joins the same warm-up.

### ltx-rs stays loaded (2026-12-13)

`ltx generate` loaded the DiT, the text encoder, the VAEs and the vocoder for every job. ltx-rs
has `ltx serve` since ltx-rs#13 (the models loaded once, `POST /api/generate` per clip), and the
worker uses it when the image's `ltx` has the subcommand (`ltx serve --help` at start;
`STUDIO_LTX_SERVE=0 | 1` decides instead): `engines/longlive.rs::run_ltx_resident` keeps one
`ltx serve` sidecar per recipe (`flags::ltx_serve_key`: model dir, `--weights`, `--attn8`, audio;
port `STUDIO_LTX_PORT`, 7863) whose `--out-dir` is the jobs directory, and a job is one request
for `<job>/out`. Another prompt, seed, canvas or length is the same process; another recipe
restarts it. The warm-up starts it (`weights_only: false`). With an older `ltx` nothing changes:
one `ltx generate` per job. A clip the engine fails is the job's error with the engine's reason
and log tail; the process stays up. Checked against a stand-in `ltx`
(`ltx_stays_loaded_between_jobs_when_its_binary_has_serve`); the real `ltx serve` is checked on
ltx-rs's synthetic CPU stack; neither on a GPU. longlive-rs has no `serve`: one `longlive long`
per job still.

### Models without `stage` entries are staged too (2026-12-13)

Only the h3-engine models had catalog `stage` entries; the others (fastvideo-rs's Wan / LTX / H3
recipes, fastwan-rs, ltx-rs, longlive-rs) were linked to the volume and loaded through it, a
network filesystem the loaders page at ~0.2 GB/s where `cp` reads 2-3 GB/s in parallel
(`wan14b-plug-4step` 361 s for its first job, `ltx25-rs` 410-447 s for every job). For a model
with no `stage` entries `WeightsResolver::ensure_model` now copies each volume tree, sub-tree or
file it names to the container disk and points its link at the copy (`auto_units`, `stage_unit`):

- up to `STUDIO_AUTO_STAGE_MAX_GB` (100) per entry, so all of `h3-base` (147 GB) stays where it is:
  its parts are staged by the h3 models' `stage` entries, and a fastvideo-rs H3 recipe reads those
  copies through the same link; `STUDIO_AUTO_STAGE=0` turns it off;
- best effort: when the disk cannot hold a tree (after evicting the least recently used staged
  trees, as explicit staging does) or a copy fails, the model stays linked to the volume and a log
  line says so; staging never fails a model that would have loaded before;
- the volume is only read. A part staged on its own under a tree that is linked whole to the volume
  turns that link into a directory of links (the part to its copy, the rest to the volume); a whole
  tree linked to the volume later keeps the staged parts; a whole staged tree replaces a directory
  of links. `weights.rs` tests these orders, and
  `every_catalog_model_without_stage_entries_is_served_from_the_disk` runs every such model of the
  catalog twice over a stand-in volume.

Not measured: the copy rate of each tree on a pod, and the load times after it.

### Second round (2026-12-13)

Six more changes to what a pod spends before and between clips. As with the first round, the
engines in the tests are stand-ins and nothing here has run on a GPU.

- **Stored quantized trees.** A recipe can name a stored tree per `--weights` value (`recipe.stored`:
  `{weights: {model_dir, tree}}`). `ltx25-rs` has `int8` → `ltx25-int8` and `int4-hqq-g64` →
  `ltx25-int4` (ltx-rs measured the stored int8 tree at 25 s to load against 172 s quantizing the
  bf16 tree at load). When the pod has the tree, a job with those weights stages and loads only
  it (`flags::stored_tree`, `ltx_model_dir`); when it does not, the bf16 tree is quantized at load
  as before. The default (`native`, bf16) is unchanged, and so is every h3 recipe: `fasth3-v2`
  already loads its stored MXFP8 file, and the other h3 recipes have no stored tree on the volume.
- **A tables cache for h3 recipes without a tables file** (`h3-turbo4` / `-turbo8` / `h3-cfg`, a
  step count without a file, the tables knob off). `h3 serve` computes those tables at every
  start, ~46 s on the real model. With an `h3` that has `--tables-cache` (h3-rs#23, checked at
  start by `h3 serve --help`; `STUDIO_H3_TABLES_CACHE=0` turns it off) the worker gives each
  recipe a file under `/workspace/cache/tables/` named by a hash of the engine's whole command
  line, so the cost is once per pod and recipe instead of once per engine start.
- **A prompt cache** (`h3 serve --prompt-cache /workspace/cache/prompts`, `STUDIO_H3_PROMPT_CACHE`):
  a prompt encoded once is not encoded again by a later engine with the same encoder. Small
  where the encoder is resident (~0.1 s per prompt on the Server Edition), seconds where it is
  streamed. The directory is kept under 8 GB (oldest files first) before each job.
- **The fast video decoder by default** (`h3.fast_vae`, on): h3 models decode with the Sol-H3
  decoder (`weights/open-h3-regenerate-2k/vae_fast`, linked at start with the other helper
  files) when the pod has it: 768p in about 3 s against 9.4 s on a 600 W PRO 6000, 34.5 dB from
  the released decoder's output (h3-rs 2026-11-24). Off, a TAEH3 preview, or a pod without the
  file: the released decoder. Regenerate 2K already decodes with its own.
- **`h3-base` by parts** (`trees.parts` in the catalog). A model without `stage` entries that names
  a tree over the automatic limit has the parts the catalog lists for it staged on their own
  (`h3-base`: transformer, text encoder, tokenizer, VAEs), so fastvideo-rs's H3 recipes no longer
  depend on an h3-engine model having staged them first.
- **A warm-up clip** (`STUDIO_WARM_CLIP`, on). A warm-up that has just started `h3 serve`,
  `fastwan serve` or `ltx serve` for a model of at most 8 steps runs one clip at the model's
  default canvas and length and throws it away (`Worker::warm_clip`), so the first clip that is
  asked for does not pay the engine's first-use costs (cuBLASLt timing its candidates per GEMM
  shape, first allocations). The warm-up reports `warm_clip_s`. A failed warm-up clip is a log
  line. How much the first real clip gains is not measured.

- **LongLive stays loaded.** `longlive long` loaded the model for every clip. `longlive serve`
  keeps a variant resident, and since longlive-rs#15 a job's `frames` and `y4m` give `long
  --frames`' clip, lossless, in a file (the same bytes as `long` on that repo's synthetic CPU
  engine). With a `longlive` whose `serve` has `--out-dir` (checked at start;
  `STUDIO_LONGLIVE_SERVE=0 | 1` decides instead) the worker keeps one `longlive serve` per recipe
  and canvas (`flags::longlive_serve_key`; port `STUDIO_LONGLIVE_PORT`, 7864; `--max-seconds` from
  the catalog's longest clip) and a job is one request, polled twice a second (the engine stops
  a job nobody polls for a minute). With an older `longlive` nothing changes. Checked against a
  stand-in `longlive` (`longlive_stays_loaded_between_jobs_when_its_serve_writes_y4m`).

And one that is off by default:

- **Two recipes of one engine resident** (`STUDIO_ENGINE_SLOTS=2`, up to 4). An engine holds one
  recipe; going from a draft model to a refine model and back reloads each time. With more
  slots (`SidecarManager::slot`) a recipe that is resident keeps its process, a new one takes a
  free slot (its own port, 100 above) when the GPU has the model's `vram_gib` free right now,
  and otherwise replaces the least recently used. Only free VRAM at that moment is checked: a
  resident engine's next job can need more than it holds, and two engines hold their host
  memory twice. It stays opt-in until a pod run shows which pairs fit.

### Third round (2026-12-13)

- **ltx-rs image-to-video.** `ltx25-rs` lists `i2v`: the first frame goes to the resident engine
  as `cond {path}` when the image's `ltx serve` has `--conditions` (the worker asks `serve --help`),
  else to `ltx generate --cond` per job. The engine with `--conditions` also loads the VAE encoder.
- **AdaLN tables are shared between pods.** A recipe without a tables file (`h3-turbo4` /
  `-turbo8` / `h3-cfg`) has its tables computed by the engine at its first start (~46 s on the real
  model, h3-rs) and kept in `--tables-cache` on the pod's disk, which dies with the pod. The worker
  now uploads that file to the job bucket once (`cache/h3-tables/<image tag>/<recipe hash>.tables`)
  and fetches it before an engine starts without it: once per recipe and worker image, not once
  per pod. The engine still checks that a file fits and recomputes one that does not; a store
  error is a log line. `STUDIO_H3_TABLES_SHARE=0` turns it off. The cache file's name no longer
  includes the engine's port, so a second engine slot reads the same file.
- **`/health` has `engine_slots`.**
- **`scripts/runpod/measure.py`** writes the `docs/runs/` record none of this has yet: per model
  the pod's `stage_s` / `load_s` / `warm_clip_s`, the wall to ready, a first and a second job, and
  with `--slots` the warm-up again after the next model ran. Run it once with
  `STUDIO_ENGINE_SLOTS=1` and once with `2` to decide the slots default.
- **`scripts/runpod/h3-stored-base.sh`** (in the pod's terminal) writes a stored MXFP8 copy of the
  H3 base DiT to the pod's disk for a load-time comparison. Nothing in the catalog uses it; it is
  not published.

Not run on a GPU: no number here is measured.

### Fourth round (2026-12-15)

- **h3-rs's F32 AdaLN tables.** Every h3 recipe that has a table names h3-rs's F32 set
  (`weights/h3-rs/tables/20261214-h3-1e859f1-f32/`, h3-rs `docs/runs/2026-12-14-runpod-pro6000-adaln-f32`:
  with h3-rs fb373db's batch-independent rows a run reading its table is byte-identical to one computing
  its own) instead of the earlier `h3-rs/tables` / `h3-rs/plug4` files. One tree entry per file
  (`weights/h3-rs/tables/<rev>/<file>=h3-tables-f32/<file>`): the volume's file when it is mounted, else
  that file alone from R2. The resolver now reads a revision folder in a `weights/` entry as that
  revision's manifest (`manifests/<tree>/<rev>.json`, not the newest one); the set's manifest was written
  2026-12-15 with fastvideo-rs `r2-weights.py adopt-r2` (every table read back and checked against
  `sha256.txt`). New tables: `h3-turbo4`, `-turbo8`, their Ref2VA `-ref` (`tables_ref`), `fasth3-trim`;
  `h3-cfg` takes the base's 25-step table (h3-rs: its adapter leaves the modulation alone, the rows are
  the base's), `h3-plug4` / `pika-flex` their Ref2VA tables. A step count without a file, or the knob
  off, still uses `--tables-cache`.
- **New models.** `fasth3-qad-v2` (h3-rs: FastH3 V2 after NVFP4 quantization-aware distillation, the
  lightweight VAE from its tree); on fastvideo-rs, `fastwan-qad-1.3b`, `-1.3b-sa2`, `fastwan-qad-fp8-1.3b`
  (each in an fv-serve process of its own: their linears and attention are not FastWan 2.1's) and
  `fasth3-omni-8step`, `-taeh3` (Ref2V, process `h3`). Their numbers are the engines' runs; none has run
  through this worker yet.
- **Engine pins.** h3-rs main fb373db (was 06523ed, which predates `fasth3-qad-v2`); fastvideo-rs's serve
  image of main ecab551 by digest, tools-v0.1.113, the first with the director sessions Live runs on (was d110d88,
  tools-v0.1.110, which names why Cloudflare refuses a Stream token; before that ff9ed8e,
  tools-v0.1.107; before that 31a13da, which predates the QAD and Omni variants;
  9564df5's image, the pin in between, carried tools-v0.1.106 without them).

## Host RAM

RunPod gives a pod 94, 188 or 283 GB of host RAM depending on the host (`gpu.memory` in the pod
record). Wan 14B (`min_ram_gib: 150` in the catalog) was killed loading its 57 GB DiT on a 94 GB pod
(memory at 93-96 %) and ran in 394 s on a 283 GB one. The Worker and `pod.py` create pods with
`gpu.minRamPerGpu` = `POD_MIN_RAM_GB` (150); a serverless endpoint has no such floor, so the worker
refuses a model whose `min_ram_gib` its cgroup limit or `/proc/meminfo` cannot hold, with that reason.
