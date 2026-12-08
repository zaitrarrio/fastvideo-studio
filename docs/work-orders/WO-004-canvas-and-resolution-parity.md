## WORK ORDER: 4:3 / 3:4 canvases, an honest 1080p tier, and 1440p by upscale

### Objective
The public API offers the five aspect ratios Vivix does (16:9, 9:16, 1:1,
4:3, 3:4) and three resolution labels (480p, 720p, 1080p) with a measured
clip behind every (model, label, ratio) cell it lists, plus a `1440p` label
that is openly a ×2 Real-ESRGAN upscale of a 720p clip. Nothing is listed
that has not rendered clean on the pod.

### Acceptance criteria (executable)
- [ ] `cd studio && node --test tests/*.test.mjs` exits 0
- [ ] `cd worker-rs && cargo test --locked` exits 0
- [ ] Test `tests/catalog.sizes.test.mjs` covers: every size in every model is a multiple of 32 on both axes; every (model, resolution label, aspect ratio) the `/v1/models` derivation emits has a size in the model's `sizes`; a `1440p` entry exists only for models with `h3.upscale_factor` or `fw.upscale_factor` among their knobs and is marked `"upscaled": true`.
- [ ] A GPU round under `docs/runs/<date>-canvas-parity/README.md`: one clip per new cell on the catalog's recommended model per family (h3-plug4, ltx25-distill-sol, fastwan22-ti2v-5b) at 640×480, 480×640, 1024×768, 768×1024, the LTX 1920×1088 cells labelled 1080p, and one 1344×768 clip upscaled ×2; each clip judged by eye (coherent subject, no ghosting, no tiling) and its timings in the table. A cell that fails is **not** added to the catalog and is listed in the report with the failure.

### Context
- Canvas rules: H3 renders on a 32-pixel grid (`canvas_size`, h3-rs CLAUDE.md: a size off the grid is rendered rounded up and centre-cropped); fv-serve refuses H3 sizes that are not multiples of 32 (the 480×272 → 480×288 fix in `docs/runs/2026-12-05-runpod-6000s-every-model`); LTX floors to 32 and `8k + 1` frames. 288p is below H3's trained tiers (the fox ghosted); 480p is the smallest reliably clean tier.
- Today's catalog sizes: H3 1344×768, 768×1344, 768×768, 832×480, 480×832, 480×272 / 272×480 (h3-rs engine) or 480×288 / 288×480 (fv-h3 models); LTX 1920×1088, 1088×1920, 1280×704, 704×1280, 1280×768, 768×1280, 832×480, 480×832; Wan 5B 1280×704, 704×1280, 1024×576, 576×1024, 832×480, 480×832. No 4:3 or 3:4 anywhere.
- Upscale: `upscale: 2|3|4` on a job runs Real-ESRGAN ×4 then Lanczos (h3-rs `finish.rs`); measured on the Server Edition 768p ×2 17.5–19.3 s to 2688×1536 (`docs/runs/2026-11-24-runpod-validate` in h3-rs). Native 1080p on the h3-rs engine is not measured; fastvideo-rs has a design note (`docs/serve/h3-1080p-and-upscaler.md`, UNVERIFIED here) and lists `1920×1088` for LTX only.
- Regen-2K (`regen-2k`, 2560×1440 from a draft, 446–505 s) is a refinement, not a resolution label; leave it as its own task.

### Interfaces & contracts (pinned — do not redesign)
Catalog `sizes` additions, only after the GPU round passes each: H3 models `[640,480], [480,640], [1024,768], [768,1024]`; LTX models `[640,480], [480,640], [1024,768], [768,1024]` (LTX also takes `[1440,1088]`/`[1088,1440]` for 4:3 1080p if clean); Wan 5B `[640,480], [480,640], [1024,768], [768,1024]`. The `/v1/models` derivation table in WO-001 gains the 4:3 and 3:4 columns as listed there, and:

| label | rule |
|---|---|
| 1080p | a size whose short edge is 1088 (LTX); never an upscale |
| 1440p | `"upscaled": true`; the 720p size of the ratio with `upscale: 2`; offered only where the model has an upscale knob; output size reported in the job (2688×1536 for 1344×768) |

`GET /v1/models` entries gain `"upscaled_resolutions": ["1440p"]` where applicable; a job with `resolution: "1440p"` sets `upscale: 2` on the job input and `resolution` is echoed as `1440p` with the real `width`/`height`.

### Steps
1. Failing tests (`catalog.sizes.test.mjs`; extend the worker-rs catalog test for the 32-grid rule if it lacks it).
2. GPU round on a pod (`scripts/runpod/pod.py up`, 1-hour cap, `STUDIO_DEADLINE`): the clips above through `POST /jobs`; save thumbnails and timings; write the run report.
3. Catalog edits for the cells that passed; the `/v1/models` derivation; `docs/api/v1.md` resolution table.
4. Full gates.

### Non-goals
Native 1080p on the h3-rs engine (a measurement order for h3-rs, not this repo); Regen-2K as a label; new models; changing `default_size`.

### Decision points — STOP and ask
- Listing `1440p` as an upscale at all (Vivix's 1440p is native). Pinned: list it, flagged `upscaled`, priced at the 720p rate plus the upscale rate.
- Any cell that renders but looks marginal: the owner judges from the thumbnails before it is listed.

### Verification
Gates as above. The GPU round is the verification; a cell without a clean clip in the report must not be in the catalog. Rollback: catalog `sizes` removals.

### Decision log entry (proposed)
2026-12-08 — Aspect ratios 4:3 / 3:4 and the 1080p label are added per model only after a recorded clean clip; 1440p is offered as a flagged ×2 upscale.
