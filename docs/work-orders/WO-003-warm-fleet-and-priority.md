## WORK ORDER: Warm fleet per family and priority tiers

### Objective
A job on the public API never pays a cold start: the Studio keeps at least
one pod warm per model family the catalog marks, routes `/v1` jobs to a warm
pod that has the model resident, and falls back to the serverless endpoint
only when no pod can take the job. Jobs carry a priority so a `fast` tier
runs ahead of a `standard` one on the same pod. The fleet reconciles itself
on a cron: it warms, replaces dead pods, and ends pods past their cap.

### Acceptance criteria (executable)
- [ ] `cd studio && node --test tests/*.test.mjs` exits 0
- [ ] `cd worker-rs && cargo test --locked` exits 0
- [ ] Test `tests/fleet.test.mjs` exists and passes, covering: with `families.h3.min_warm = 1` and no pod, the reconciler creates one pod and calls `POST /warm {model: <family default>}`; a pod whose `/health` fails three cron ticks is terminated and replaced; a pod past `STUDIO_DEADLINE` is terminated; a `/v1` job for a model resident on a pod goes to that pod; for a model of a warm family not yet resident it goes to the family's pod (`/warm` first); for a family with no pod it goes to serverless; two pods are never created for one family in one tick; the reconciler refuses to exceed `fleet.max_pods` and `fleet.max_usd_per_hour`.
- [ ] Test `worker-rs/tests/serve.rs` gains a case: three jobs posted with priorities 2, 0, 1 to `POST /jobs` run in the order 0, 1, 2; equal priorities stay FIFO.
- [ ] A measured run under `docs/runs/<date>-warm-fleet/README.md`: ten `/v1` jobs on `draft` 480p over ten minutes, every one with `delayTime` under 5 s and wall time under 30 s; one cold job for contrast.

### Context
- Repo `zaitrarrio/fastvideo-studio`. Pod mode is `docs/pod-mode.md`: the Worker's `POST /api/pod` creates one pod (RunPod REST v2 `POST /v2/pods`, `POD_*` vars in `wrangler.toml`, record at R2 `studio/pod.json`), `GET /api/pod`, `DELETE /api/pod`; the pod runs `studio-worker serve` with `GET /health`, `GET /info`, `POST /jobs` (FIFO, one at a time), `POST /warm {model}` (202 at once; `GET /warm/<model>` → `loading | ready {load_s} | failed`). Jobs today are FIFO in `worker-rs/src/serve.rs`.
- Measured: a warm pod job is 16 s end to end against 150–300 s on the serverless endpoint (`docs/runs/2026-11-19-runpod-6000w-pod-mode`); every model loads in 75–270 s from staged trees. EU-RO-1 stock is intermittent: pod creation needs a retry loop (the Worker already hunts in `podCreate`).
- longlive-studio's Worker (`studio/worker.js` there) has the lifetime pattern to copy: `STUDIO_DEADLINE`, an idle limit, and a 5-minute cron that terminates anything past cap + 10 min and closes hosts the provider no longer has.
- The repos' rule: never two pods on the EU volume `bz0ofkfx45` at once. A warm pod per family breaks it. Everything the catalog needs except two trees is also on R2 `fv-weights` (`docs/runs/2026-12-05-runpod-6000s-every-model`, "R2").

### Interfaces & contracts (pinned — do not redesign)

Catalog additions (schema change: STOP first):
```json
"families": {"h3": {"min_warm": 1, "warm_model": "h3-plug4"}, "ltx": {"min_warm": 1, "warm_model": "ltx25-distill-sol"}, "fastwan": {"min_warm": 0}},
"fleet": {"max_pods": 3, "max_usd_per_hour": 12}
```
Fleet record at R2 `studio/fleet.json` (replaces `studio/pod.json`, which stays readable for one release):
```json
{"pods":[{"id":"<runpod id>","url":"https://<id>-8000.proxy.runpod.net","family":"h3","created_at":0,"deadline_at":0,"state":"starting|ready|unhealthy|ending","health_failures":0,"resident":["h3-plug4"],"price_per_hour":2.69}]}
```
Worker routes: `GET /api/fleet` (the record plus each pod's `/health`), `POST /api/fleet/reconcile` (what the cron does, for tests), and the cron `*/5 * * * *` runs `reconcile(env)`: for each family with `min_warm` > pods in `starting | ready`, create a pod and warm `warm_model`; terminate `unhealthy` after 3 failures and anything past `deadline_at`; never exceed `fleet.max_pods` or the summed `price_per_hour` cap.

Job routing in `v1.js`: `pickBackend(model) → {backend:"pod", pod} | {backend:"serverless"}`: a ready pod with the model in `resident` first; else a ready pod of the model's family (warm it, then submit; the job's `progress.stage` reads `loading`); else serverless. The job row stores `backend_pod_id`.

Priority: the public API's `model` aliases `<id>-fast` map to the same catalog model with `priority: 0`; plain ids are `priority: 1`; `batch` requests (a new optional field `"priority": "fast"|"standard"|"batch"`) are 2. The pod's `POST /jobs` input gains `"priority": 0|1|2` (default 1); the queue orders by `(priority, submitted_at)`; a running job is never preempted. `docs/jobs.md` documents the field.

### Steps
1. Failing tests: `tests/fleet.test.mjs` against the fake RunPod REST and a fake pod (`/health`, `/warm`, `/jobs`); the worker-rs priority case.
2. worker-rs: a priority queue in `serve.rs` (`BinaryHeap` or a sorted `VecDeque` keyed `(priority, seq)`), the `priority` field in the job input validation, docs.
3. Worker: `studio/fleet.js` (record, reconcile, pickBackend); cron trigger in `wrangler.toml`; `/api/fleet` routes; `v1.js` uses `pickBackend`.
4. Catalog `families` / `fleet` additions with validation in both workers.
5. The measured run on RunPod; record it.
6. Full gates.

### Non-goals
Multi-region or a second provider (Vast is in longlive-studio; porting its provider module is a separate order); autoscaling above `min_warm` on queue depth (note the rule you would use in the run report); changing the serverless endpoint's configuration; GPU-level sharing of one pod between families.

### Decision points — STOP and ask
- More than one pod mounting the EU volume at once (the repos' rule says never). Alternatives: (a) owner lifts the rule for read-only mounts; (b) warm pods take weights from R2 only (`weights.r2` in the catalog) and never mount the volume. Pinned as (b) unless the owner chooses (a).
- The catalog schema change (`families`, `fleet`).
- The spend cap (`max_usd_per_hour`) and `min_warm` per family: at $2.69–3.69 / h a warm pod is ~$2,000–2,700 a month. The owner sets both.
- Whether `-fast` aliases are exposed on `GET /v1/models` as separate models (Vivix's shape) or as a `priority` field only. Pinned: both.

### Verification
Gates as above. UNVERIFIED: RunPod REST v2 pod `desiredStatus` field names for health (the Worker's `podStatus` already reads them; copy it), cron limits on the plan. Rollback: `fleet.json` absent → `pickBackend` returns serverless for everything, which is today's behaviour; the cron can be removed from `wrangler.toml` without touching routes.

### Decision log entry (proposed)
2026-12-08 — A warm pod per marked family with a spend cap, reconciled on a cron; `/v1` jobs prefer a resident pod and fall back to serverless; a three-level priority on the pod queue backs the speed tiers.
