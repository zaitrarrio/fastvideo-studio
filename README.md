# fastvideo-studio

One RunPod serverless endpoint for five engines, and the Studio that
drives it.

| Part | Where | What |
|---|---|---|
| Catalog | `catalog/catalog.json` | Every model the endpoint serves: engine, tasks, sizes, frame grid, knobs, recipe, weight trees. The one contract the worker and the page share. |
| Worker | `worker/` | The RunPod queue handler: dispatches a job to `h3` (h3-rs), `fastwan` (fastwan-rs), `longlive` (longlive-rs), `ltx` (ltx-rs) or `fv-serve` (fastvideo-rs), keeps the engines resident, stages weights, muxes MP4s, uploads to R2. One image, `ghcr.io/zaitrarrio/fastvideo-studio-worker`. |
| Endpoint tooling | `scripts/runpod/endpoint.py` | Create / smoke / run / tear down the endpoint through RunPod's REST API v2, with the money guards the engines' repos use. |
| Studio | `studio/` | A Cloudflare Worker (holds the RunPod and Vast.ai keys, proxies jobs, takes uploads into R2) and the page: Prompt Studio's layout and tokens, one form generated from the catalog. Pod mode (`docs/pod-mode.md`) rents one warm box on RunPod or Vast.ai from a provider / GPU chooser with live prices and stock. |
| Docs | `docs/design.md`, `docs/jobs.md`, `docs/runbook.md` | Architecture and invariants, the job schema, how to deploy and verify. |

The engines are separate repositories: [h3-rs](https://github.com/zaitrarrio/h3-rs),
[fastwan-rs](https://github.com/zaitrarrio/fastwan-rs),
[longlive-rs](https://github.com/zaitrarrio/longlive-rs),
[ltx-rs](https://github.com/zaitrarrio/ltx-rs),
[fastvideo-rs](https://github.com/zaitrarrio/fastvideo-rs). This repo adds no
kernels and no model code; it builds their binaries at pinned commits and
drives their `serve` / jobs APIs.

longlive-rs and ltx-rs run one CLI per job (`longlive long`, `ltx generate`):
their fast recipes are load-time choices, the knobs `ll.weights` (bf16 /
MXFP8 / NVFP4) / `ll.attn8` (off / INT8 Q·Kᵀ / + FP8 P·V) and `ltx.weights`
/ `ltx.attn8`. They make another sample of the scene for a seed than bf16.
Their trees (`weights/longlive-rs`, `weights/wan22-ti2v-5b`,
`weights/ltx25`) come from the EU volume when mounted, else from the R2
weights store by manifest. Run on an RTX PRO 6000 Server Edition with every knob value
(`docs/runs/2026-12-12-runpod-6000s-every-model`).

Status: written and tested against the engines' synthetic CPU modes and a
fake RunPod loop. Not yet run on a GPU; `docs/runbook.md` lists the first
real run step by step.
