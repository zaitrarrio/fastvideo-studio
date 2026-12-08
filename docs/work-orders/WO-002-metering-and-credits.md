## WORK ORDER: Metering, credits ledger, concurrency and usage

### Objective
Every job on the public API is metered (generated seconds, GPU seconds,
resolution tier) and priced from a per-model, per-resolution rate in the
catalog; a workspace holds a credit balance in a ledger that is reserved at
submit, settled at completion and refunded on failure; a workspace cannot
exceed its concurrency; `GET /v1/usage` shows what was spent. Payments are
out of scope: credits are granted by an admin route until the owner picks a
payment provider.

### Acceptance criteria (executable)
- [ ] `cd studio && node --test tests/*.test.mjs` exits 0
- [ ] `cd studio && npx --yes wrangler@4 deploy --dry-run --outdir "$RUNNER_TEMP/worker-bundle"` exits 0
- [ ] Test `tests/v1-credits.test.mjs` exists and passes, covering: a job on a workspace whose balance is below the estimate → 402 `insufficient_credits`; a submit reserves `estimate` credits in one ledger row of kind `reserve`; completion writes a `settle` row for the actual and releases the rest; failure writes a `refund` row for the whole reserve; the balance is the SUM of the ledger; a third concurrent job on a workspace with `concurrency 2` → 429 `concurrency_limit`; `GET /v1/usage?from&to` returns totals per model per day matching the ledger; a job whose actual exceeds the reserve settles the actual (the balance may go negative; the next submit is refused).
- [ ] Test `tests/catalog.pricing.test.mjs` covers: every non-hidden model has a `pricing.credits_per_second` entry for each resolution label it offers; `studio-worker catalog catalog/catalog.json` (worker-rs) still validates (`cd worker-rs && cargo test --locked` exits 0).
- [ ] A real job's ledger rows on staging recorded in the PR description with its `timings` (GPU seconds come from `timings.total_s` minus `stage_s` and `load_s`).

### Context
- Builds on WO-001 (`studio/v1.js`, D1 tables `workspaces`, `api_keys`, `jobs`). The job output (`docs/jobs.md`) already carries `timings{stage_s,load_s,encode_s,denoise_s,decode_s,upscale_s,mux_s,total_s}`, `frames`, `fps`, `width`, `height`, `worker.gpu`.
- Measured costs to set the first rates (RunPod RTX PRO 6000 Server Edition, $2.69–3.69 / h): h3-plug4 480p 5.2 s clip 8.6 s of GPU; LTX-2.5 distilled 832×480 5 s clip 5.5 s; FastH3 V2 1344×768 5.2 s clip 42.9 s. Vivix lists $0.005 / s at 720p standard, $0.01 at 1080p, $0.015 at 1440p (Black Friday rates, 2026-12-08).
- Both workers load the same catalog file (`worker/tests`, `studio/tests`); a catalog field is a schema change for both.

### Interfaces & contracts (pinned — do not redesign)

Credits: integers, 1 credit = $0.001 (one tenth of a US cent). Catalog addition per model:
```json
"pricing": {"credits_per_second": {"480p": 2, "720p": 5, "1080p": 10}, "upscale_credits_per_second": 2, "reference_credits": {"image": 15, "audio_per_5s": 3, "video_per_second": 30}}
```
Estimate at submit = `seconds · credits_per_second[resolution] + reference fees + (upscale ? seconds · upscale_credits_per_second : 0)`. Actual at completion = the same formula over the delivered `frames / fps` (the estimate and actual differ only by frame snapping).

D1 migration `studio/d1/0002_credits.sql`:
```sql
CREATE TABLE ledger (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, job_id TEXT, kind TEXT NOT NULL
  CHECK (kind IN ('grant','reserve','settle','release','refund','adjust')), delta INTEGER NOT NULL,
  note TEXT, created_at INTEGER NOT NULL);
CREATE INDEX ledger_ws ON ledger(workspace_id, created_at);
ALTER TABLE jobs ADD COLUMN reserved INTEGER NOT NULL DEFAULT 0;
ALTER TABLE jobs ADD COLUMN charged INTEGER;
ALTER TABLE jobs ADD COLUMN generated_seconds REAL;
ALTER TABLE jobs ADD COLUMN gpu_seconds REAL;
```
Balance = `SELECT COALESCE(SUM(delta),0) FROM ledger WHERE workspace_id = ?`. Reserve: `delta = -estimate`, kind `reserve`. Settle: `release` of `+ (estimate - actual)` when actual < estimate, else `settle` of `-(actual - estimate)`. Failure / cancel: `refund` of `+estimate`. One `batch()` per transition.

Concurrency: `SELECT COUNT(*) FROM jobs WHERE workspace_id = ? AND status IN ('queued','processing')` ≥ `workspaces.concurrency` → 429 `concurrency_limit` (no reserve written). The job row's status is updated on every `GET` that observes a change and by a 1-minute cron that polls jobs still `queued | processing` older than 60 s, so settlement does not depend on the client polling.

Routes: `GET /v1/usage?from=<unix>&to=<unix>` → `{"balance", "items":[{"day":"YYYY-MM-DD","model","jobs","generated_seconds","gpu_seconds","credits"}]}`; `GET /v1/videos/jobs/{id}` gains `"usage":{"generated_seconds","gpu_seconds","credits"}`; `POST /v1/admin/workspaces/{id}/credits {delta, note}` → ledger row (kind `grant` or `adjust`). Error `insufficient_credits` 402 added to the code enum.

### Steps
1. Failing tests above (fake D1 from WO-001).
2. Catalog: add `pricing` to every non-hidden model (first rates: 480p 2, 720p 5, 1080p 10 credits / s, references as above; `h3`, `fasth3-v2`, `regen-2k` at 720p 10 since their GPU time is 5× LTX's); extend the catalog test in both `studio/tests` and `worker-rs` so a missing rate fails.
3. `studio/credits.js`: `estimate(input, model)`, `actual(result, model)`, `reserve / settle / refund` as single `batch()` calls; wire into `v1.js` submit, status and cancel.
4. The reconciliation cron (`[triggers] crons = ["* * * * *"]` in `wrangler.toml`) polling open jobs.
5. `GET /v1/usage` and the admin credits route; docs in `docs/api/v1.md` (pricing section with the formula and the table).
6. Full gates.

### Non-goals
Stripe or any payment provider; invoices; per-key budgets; free trials; changing the rates after the first table (the owner sets prices); fv-serve's own key store.

### Decision points — STOP and ask
- The first rate table (it is a price list; the owner decides).
- Whether a negative balance after settlement is allowed (pinned: yes, the next submit is refused) or the job is refused mid-way (not possible on a queue without killing it).
- Payment provider: Stripe Checkout for credit packs (a new external dependency) or admin grants only. Pinned: admin grants only.
- The 1-minute cron (Cloudflare charges per invocation; UNVERIFIED on the plan).

### Verification
Gates as above. UNVERIFIED: D1 `batch()` is atomic per batch per Cloudflare docs (read before relying on it); cron minimum interval on the plan. Rollback: `0002` is additive; removing the reserve call restores WO-001's behaviour.

### Decision log entry (proposed)
2026-12-08 — Credits are integer milli-dollars, rated per model and resolution in the catalog, reserved at submit and settled at completion in a D1 ledger; payments deferred to admin grants.
