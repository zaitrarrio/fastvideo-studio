# runpod-6000s-new-models (2026-12-15, 2026-12-16)

The models added in #33 on one RunPod pod: NVIDIA RTX PRO 6000 Blackwell
Server Edition, driver 595.112.07 (as the worker reports them; power limit
not read), EU-RO-1 with the EU volume, image
`ghcr.io/zaitrarrio/fastvideo-studio-worker:sha-ff42c4b`, engine slots 1.
`scripts/runpod/measure.py` for the text-to-video models (prompt "a red fox
trots through fresh snow in a birch forest at dawn", seed 7, each model's
default canvas and fewest frames), then one longer FastH3 QAD-v2 job with
`pod.py run`. A second pod on 2026-12-16 (same card and driver, image
`sha-4d230c0`) ran the five fastvideo-rs models after the serve pin moved
(below); its records are `records/2026-12-16/`. That run was trimmed to the
account's balance (about 12 minutes of pod time above the $8 floor): each
model's shortest job, kept as its clip, and no longer clips.

## FastH3 QAD-v2 (h3 engine): runs

Cold = `POST /warm` on a model the pod has not loaded (stage, load and warm
clip as the pod reports them; wall from the request to `ready`).

| model | stage s | load s | warm clip s | cold wall s | first job s | second job s |
|---|---|---|---|---|---|---|
| fasth3-qad-v2 | 79.4 | 110.7 | 28.6 | 220.8 | 44.6 | 32.6 |

- Both measured jobs: 8 steps at 3.04–3.14 s (denoise 24.4–24.6 s), decode
  2.4–2.5 s.
- 124 frames at 1344×768 with audio, "…at dawn, soft golden light", seed 7:
  87.3 s execution, of which 54.1 s loading the engine again, denoise
  24.5 s (8 × 3.03–3.15 s), decode 2.6 s, mux 3.3 s. Clean: one fox, the
  birches, the light (`clips/fasth3-qad-v2-mid.jpg`, frame at 2.5 s).
- The engine read the F32 AdaLN table that the worker fetched from R2
  through the revision-pinned path:
  `--tables /workspace/w/h3-tables-f32/fasth3-qad-v2.adaln.safetensors`.

## FastWan-QAD and FastH3 Omni (fastvideo engine)

### First run (2026-12-15): did not load

`fastwan-qad-1.3b`, `-sa2` and `fastwan-qad-fp8-1.3b` all failed with "fastvideo
sidecar exited with code 1 while loading". The sidecar's log
(`sidecar-error.txt`):

    variant `fastwan-qad-fp8-1.3b` is not in families/*.toml

Cause: the image's fv-serve was 0.1.106 (fastvideo-rs 7589b22, tools release
of 2026-12-14). On main the serve image reuses the newest `tools-v*`
release when its own commit has none. The tools releases of
fastvideo-rs #292 and #293 failed `check-lint`, so
`fastvideo-rs-serve:cuda-sha-9564df5`, the `FV_SERVE_IMAGE` pin, carried a
binary without the FastWan-QAD or FastH3 Omni families. Fixed by
fastvideo-rs #298 (`fp4_dense`) and #300 (`fastvideo-dwd`'s clippy errors,
which #294 had added): tools-v0.1.107, serve image `cuda-sha-ff9ed8e`,
pinned in #35.

### Second run (2026-12-16)

| model | load s | cold wall s | first job s | second job s | denoise s (first / second) |
|---|---|---|---|---|---|
| fastwan-qad-1.3b | 24.5 | 65.6 | 3.5 | 3.3 | 0.22 / 0.20 |
| fastwan-qad-1.3b-sa2 | 24.0 | 48.1 | 3.7 | 3.2 | 0.33 / 0.20 |
| fastwan-qad-fp8-1.3b | 26.5 | 46.7 | 3.0 | 3.3 | 0.35 / 0.22 |
| fasth3-omni-8step-taeh3 | 104.1 | 358.1 | refused | refused | – |
| fasth3-omni-8step | 47.5 | 51.1 | refused | refused | – |

- FastWan-QAD: 9 frames at 832×480 (the catalog's minimum), job total
  1.2 s on the pod (stage 0.13–0.17 s, text encode 0.10 s). The decode is
  inside the fastvideo process and not split out. Wall times include the
  poll from outside the pod.
- `fastwan-qad-1.3b`'s clip is noise in every frame: coloured blocks over
  the shape of a scene (`clips/fastwan-qad-1.3b-mid.jpg`). `-sa2` is a clean
  fox in snow before birches; `fastwan-qad-fp8-1.3b` is a clean fox, in a
  greener, cartoon-like scene. Only the 9-frame canvas was run; fastvideo-rs's
  own numbers for these variants are at 81 frames. Not investigated further.
- FastH3 Omni: both engines loaded (Omni with TAEH3 358 s cold, of which
  104 s loading; the plain one 51 s after it), but every job was refused
  before it ran: `references[0].mime is required with b64`.
  `measure.py --ref` (#35) sent the picture without its type. Fixed with
  this record: `--ref` sends `{b64, mime}`, and a test now runs every
  planned job through the worker's own validator. Omni has not produced a
  clip through this worker yet.
- `clips/`: the FastH3 QAD-v2 clip of the first run and the three FastWan-QAD
  clips (the first measured job of each), with a middle frame each.
