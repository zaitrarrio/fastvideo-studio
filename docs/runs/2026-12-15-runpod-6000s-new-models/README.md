# runpod-6000s-new-models (2026-12-15)

The models added in #33 on one RunPod pod: NVIDIA RTX PRO 6000 Blackwell
Server Edition, driver 595.112.07 (as the worker reports them; power limit
not read), EU-RO-1 with the EU volume, image
`ghcr.io/zaitrarrio/fastvideo-studio-worker:sha-ff42c4b`, engine slots 1.
`scripts/runpod/measure.py` for the text-to-video models (prompt "a red fox
trots through fresh snow in a birch forest at dawn", seed 7, each model's
default canvas and fewest frames), then one longer FastH3 QAD-v2 job with
`pod.py run`.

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

## FastWan-QAD (fastvideo engine): did not load

`fastwan-qad-1.3b`, `-sa2` and `fastwan-qad-fp8-1.3b` all failed with "fastvideo
sidecar exited with code 1 while loading". The sidecar's log
(`sidecar-error.txt`):

    variant `fastwan-qad-fp8-1.3b` is not in families/*.toml

Cause: the image's fv-serve is 0.1.106 (fastvideo-rs 7589b22, tools release
of 2026-12-14). On main the serve image reuses the newest `tools-v*`
release when its own commit has none. The tools releases of
fastvideo-rs #292 and #293 failed `check-lint` (`fp4_dense` is never read
without the `cuda` feature), so `fastvideo-rs-serve:cuda-sha-9564df5`,
the `FV_SERVE_IMAGE` pin, carries a binary without the FastWan-QAD or
FastH3 Omni families. `fasth3-omni-8step` and `fasth3-omni-8step-taeh3`
were not run for that reason. The fix is fastvideo-rs #298. Once a release
from it is published, the pin moves to the new serve image, and these five
models run again.
