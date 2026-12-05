# Every model in every configuration on a RunPod RTX PRO 6000 (2026-12-05)

Report: "almost every model and model configuration fails." No job history
survives on the endpoint (results expire) and the Worker's logs showed
only the 503s of `POST /api/streams`, so the catalog was run through the
pod backend: a RunPod RTX PRO 6000 Blackwell Server Edition (EU-RO-1,
driver 595.112.07, CUDA 13.2, $2.69/h, 300 GB container disk, the EU
volume `bz0ofkfx45`), image `sha-68f2f86` (= `main`), `studio-worker
serve`, driven over its HTTP API. The plan: every non-hidden model × task
at its smallest canvas and fewest frames with the recipe's knobs (67
jobs), then 33 knob variations. Media: an 832×480 first / last frame pair,
a 2 s 48-frame H.264 + AAC clip (also as Y4M for the reference video), a
3 s tone WAV.

## Round 1 (pod `75okifyu6udt52`, image `sha-68f2f86`)

| job | result | wall |
|---|---|---|
| h3-plug4 T2V 480×272×124 | ok (cold: stage + load) | 144.7 s |
| h3-plug4 FL2V | ok (warm) | 11.8 s |
| h3-plug4 Ref2V | ok (`transformer_ref` loaded: 200 s) | 269.0 s |
| h3-turbo4 T2V, FL2V | **fail**: `h3-turbo4 needs its adapter minimax_h3_fl2v_turbo_4step_v1.0_768p_bf16.safetensors under --variant-dir` | 3.6 / 4.6 s |
| h3-turbo4-ref Ref2V | ok | 246.1 s |
| h3-turbo8 T2V, FL2V | **fail**: the same, `…8step_v1.2_768p_bf16.safetensors` | 4.2 / 4.5 s |
| h3-turbo8-ref Ref2V | ok | 227.7 s |
| h3 (base) T2V at 8 steps | ok (tables recomputed: `--steps` ≠ 25) | 141.8 s |
| h3 FL2V, Ref2V at 8 steps | ok | 59.4 / 390.4 s |
| h3-cfg T2V, FL2V | **fail**: `h3-rs/cfg: not on the volume at /runpod-volume/h3-rs/cfg` | 3.7 / 4.6 s |
| fasth3-v1 T2V | ok | 120.9 s |
| fasth3-v2 T2V (stored MXFP8, v2 tables) | ok | 127.8 s |
| fasth3-omni Ref2V | **fail**: `stage fasth3-omni-8step-v1: …transformer_ref/…00003-of-00014.safetensors: No space left on device` | 4.1 s |
| every job after it (fasth3-trim, pika-flex ×2, regen-2k, fastwan-1.3b, self-forcing, fasth3-4step-vsa …) | **fail**: `OSError: No space left on device` in staging or the engine | ~4 s |

Three causes, all in the Studio, none in the engines:

1. **Adapters the volume never had.** `h3-ref2va/Minimax-h3-Turbo/` holds
   the two Ref2V Turbo LoRAs only (fastvideo-rs's `fetch-h3-ref2va.py`);
   the FL2V/T2V files h3-rs's `h3-turbo4` / `h3-turbo8` presets name were
   never fetched, and `h3-rs/cfg` (the LongLive-Plug CFG adapter) never
   existed on the volume (the catalog flagged it `verify`). Fixed in the
   catalog: `https:` trees from the Hub at pinned revisions, SHA-256
   checked, fetched to the stage dir on first use (1.4–2.8 GB per cold
   worker).
2. **The container disk fills.** Staging copies each model's trees onto the
   container disk and never removed one: h3-base (transformer, text
   encoder, VAEs), h3-ref2va's `transformer_ref`, h3-8step + the stored
   MXFP8 DiT and the Omni `transformer_ref` exceed 300 GB, so the fourth
   or fifth H3 recipe on a pod (and on a warm serverless worker) fails
   with ENOSPC, and so does every job after it. This is the failure the
   report describes: a pod that ran a few models and then nothing. Fixed
   in both workers: `ensure_model` measures what a model still has to
   copy against the stage disk's free space and evicts other models'
   staged trees least recently used first (sidecars stopped once before
   the first removal, the evicted tree's link pointed back at the volume),
   failing in `stage` with the sizes and the setting to raise when the
   disk cannot hold the model alone.
3. **A knob pair the worker accepted and the engine refused** (from the
   flag audit, not the matrix): `fw.cache_frames < fw.sink_frames + 3` on
   the long-video models failed in `CausalRollout::new` after the load;
   now refused at validation.

Also from the audit against the pinned engine CLIs (h3-rs `697fb9a`,
fastwan-rs `b50c842`): every other flag, value, variant, task, request
field, canvas / frame grid and `--tables` pairing the worker builds
checks out; `h3.weights native | int8` on fasth3-v2 is mostly a no-op
(the stored `.mx8` codes win for 37 of 42 blocks), a label, not a
failure.

The round-1 pod was terminated at 13:25 UTC (46 min, disk full).

## Round 2 (the fixes, image from this branch)

_pending_
