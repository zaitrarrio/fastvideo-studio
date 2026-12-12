# Every model, every task, the new engines' knobs on a RunPod RTX PRO 6000 (2026-12-12)

The first GPU run since longlive-rs and ltx-rs joined the worker (#15) and h3 moved to h3-rs v0.2.2
(#17): every non-hidden catalog model × task at its smallest canvas and fewest frames with the
recipe's knobs (70 jobs), then each `ll.weights` / `ll.attn8` value on both LongLive models and each
`ltx.weights` / `ltx.attn8` value on ltx25-rs (15 jobs). 85 jobs. **All 85 completed**, 14 of them
after two fixes found here.

Box: RunPod RTX PRO 6000 Blackwell Server Edition (EU-RO-1, driver 595.112.07, CUDA 13.2, compute
12.0, $2.69/h, 500 GB container disk, the EU volume `bz0ofkfx45`), `studio-worker serve` from
`scripts/runpod/pod.py`, driven over its HTTP API one job at a time. Pod 1 `o17fckok5fqsyo` on
`sha-ba8e521` (= `main`), pod 2 `zsfh04ne58jgsp` on `sha-abab87a` (this branch). Engines: h3
`78dc684`, fastwan `124e58f`, ltx `fcc5924`, fv-serve 0.1.96, longlive `8d8b821` then `84507b5`.
Prompt "a red fox trots through fresh snow in a birch forest at dawn…", seed 7. Media: an 832×480
test pattern / Mandelbrot first / last frame, a 2 s 48-frame H.264 + AAC clip, a 3 s 330 Hz WAV;
Regen-2K's draft was this run's `h3-plug4` T2V (768×768×124). About 3 h 10 min of pods, $8.60.

## Two failures, two fixes

| jobs | failure | cause | fix |
|---|---|---|---|
| all 12 LongLive jobs (`longlive2-rs`, `longlive-rs-1.0`, every knob) | `longlive long exited with code 1`: `DriverError(CUDA_ERROR_UNSUPPORTED_PTX_VERSION, "the provided PTX was compiled with an unsupported toolchain.")`, 6–9 s after submit | longlive-rs compiled its kernels to PTX and left the JIT to the driver; the image's NVRTC is CUDA 13.4's, the host driver R595 (CUDA 13.2) refuses PTX from a newer toolkit. ltx-rs and fastvideo-rs already load SASS (`compile_cubin`, `nvrtc_sass`), so only LongLive failed | zaitrarrio/longlive-rs#13: a cubin for the card's `sm_XX`, PTX only as the fallback; `LONGLIVE_REF` → `84507b5` |
| `wan22-ti2v-5b` T2V, I2V | `wan load /workspace/w/wan22-ti2v-5b: weight directory not found: …/transformer` | the LongLive models link `weights/wan22-ti2v-5b/text_encoder` and `/tokenizer`, which makes `/workspace/w/wan22-ti2v-5b` a real directory; the whole tree's link then kept the non-empty directory and linked nothing. Any box that ran a LongLive model before Wan2.2-5B fails this way | both workers replace a link-root directory that holds only links into the new target (`a_whole_tree_replaces_nested_links_into_it`) |

Writing the second test turned up a worse case in the same function: with the whole tree linked
first, a later link of one of its parts reached the volume's own directory through the parent link,
and the old code `rmdir`-ed it when empty. A link that already resolves to its target now returns at
once, and a directory reached through a linked parent is never removed (the volume is add-only). Not seen
firing on the pod; nothing guarded against it.

Rerun on `sha-abab87a` in the order that broke (LongLive first, then Wan2.2-5B): all 14 passed.

## Results

Wall = submit to completion as the driver saw it, so a model's first job carries staging and the
load (and each ltx-rs / LongLive job loads, being one CLI per job). Not speed measurements: the
denoise numbers are in the engines' own runs.

| job | W×H×frames | wall s | image |
|---|---|---:|---|
| `longlive2-rs:long` | 1280×704×125 | 99.6 | sha-abab87a |
| `longlive-rs-1.0:long` | 832×480×237 | 56.1 | sha-abab87a |
| `ltx25-rs:t2v` | 832×480×49 | 423.1 | sha-ba8e521 |
| `longlive2-rs:long:ll.weights=mxfp8` | 1280×704×125 | 44.7 | sha-abab87a |
| `longlive2-rs:long:ll.weights=nvfp4` | 1280×704×125 | 47.0 | sha-abab87a |
| `longlive2-rs:long:ll.weights=nvfp4-a16` | 1280×704×125 | 48.7 | sha-abab87a |
| `longlive2-rs:long:ll.attn8=qk8` | 1280×704×125 | 42.1 | sha-abab87a |
| `longlive2-rs:long:ll.attn8=pv8` | 1280×704×125 | 42.7 | sha-abab87a |
| `longlive-rs-1.0:long:ll.weights=mxfp8` | 832×480×237 | 54.4 | sha-abab87a |
| `longlive-rs-1.0:long:ll.weights=nvfp4` | 832×480×237 | 34.6 | sha-abab87a |
| `longlive-rs-1.0:long:ll.weights=nvfp4-a16` | 832×480×237 | 37.4 | sha-abab87a |
| `longlive-rs-1.0:long:ll.attn8=qk8` | 832×480×237 | 34.4 | sha-abab87a |
| `longlive-rs-1.0:long:ll.attn8=pv8` | 832×480×237 | 32.7 | sha-abab87a |
| `ltx25-rs:t2v:ltx.weights=int8` | 832×480×49 | 447.0 | sha-ba8e521 |
| `ltx25-rs:t2v:ltx.weights=mxfp8` | 832×480×49 | 413.0 | sha-ba8e521 |
| `ltx25-rs:t2v:ltx.weights=mxfp8-fp4ffn` | 832×480×49 | 421.9 | sha-ba8e521 |
| `ltx25-rs:t2v:ltx.attn8=qk8` | 832×480×49 | 423.9 | sha-ba8e521 |
| `ltx25-rs:t2v:ltx.attn8=pv8` | 832×480×49 | 411.6 | sha-ba8e521 |
| `fasth3-v2:t2v` | 480×272×124 | 134.1 | sha-ba8e521 |
| `fasth3-v1:t2v` | 480×272×124 | 177.1 | sha-ba8e521 |
| `h3-plug4:t2v` | 480×272×124 | 112.3 | sha-ba8e521 |
| `h3-plug4:fl2v` | 480×272×124 | 8.9 | sha-ba8e521 |
| `h3-plug4:ref2v` | 480×272×124 | 284.3 | sha-ba8e521 |
| `h3-turbo4:t2v` | 480×272×124 | 173.3 | sha-ba8e521 |
| `h3-turbo4:fl2v` | 480×272×124 | 59.9 | sha-ba8e521 |
| `h3-turbo4-ref:ref2v` | 480×272×124 | 258.5 | sha-ba8e521 |
| `h3-turbo8:t2v` | 480×272×124 | 172.7 | sha-ba8e521 |
| `h3-turbo8:fl2v` | 480×272×124 | 60.1 | sha-ba8e521 |
| `h3-turbo8-ref:ref2v` | 480×272×124 | 230.5 | sha-ba8e521 |
| `h3:t2v` | 480×272×124 | 99.5 | sha-ba8e521 |
| `h3:fl2v` | 480×272×124 | 18.7 | sha-ba8e521 |
| `h3:ref2v` | 480×272×124 | 442.8 | sha-ba8e521 |
| `h3-cfg:t2v` | 480×272×124 | 172.0 | sha-ba8e521 |
| `h3-cfg:fl2v` | 480×272×124 | 61.8 | sha-ba8e521 |
| `fasth3-omni:ref2v` | 480×272×124 | 221.1 | sha-ba8e521 |
| `fasth3-trim:t2v` | 480×272×124 | 68.9 | sha-ba8e521 |
| `pika-flex:fl2v` | 832×480×124 | 132.8 | sha-ba8e521 |
| `pika-flex:ref2v` | 832×480×124 | 441.7 | sha-ba8e521 |
| `fastwan-1.3b:t2v` | 480×272×17 | 111.7 | sha-ba8e521 |
| `self-forcing-1.3b:long` | 480×272×165 | 24.8 | sha-ba8e521 |
| `fasth3-4step-vsa:t2v` | 480×288×107 | 131.6 | sha-ba8e521 |
| `fasth3-4step-vsa:i2v` | 480×288×107 | 10.3 | sha-ba8e521 |
| `fasth3-4step-vsa:fl2v` | 480×288×107 | 9.0 | sha-ba8e521 |
| `sol-h3:t2v` | 480×288×107 | 95.3 | sha-ba8e521 |
| `sol-h3:i2v` | 480×288×107 | 8.9 | sha-ba8e521 |
| `sol-h3:fl2v` | 480×288×107 | 8.7 | sha-ba8e521 |
| `fasth3-4step-vsa-480p-taeh3:t2v` | 480×288×107 | 64.5 | sha-ba8e521 |
| `fasth3-4step-vsa-480p-taeh3:i2v` | 480×288×107 | 8.6 | sha-ba8e521 |
| `fasth3-4step-vsa-480p-taeh3:fl2v` | 480×288×107 | 8.5 | sha-ba8e521 |
| `h3-ref2v-turbo:ref2v` | 480×288×107 | 170.7 | sha-ba8e521 |
| `h3-ref2v-max:ref2v` | 480×288×107 | 168.7 | sha-ba8e521 |
| `fasth3-trim-nvfp4:t2v` | 480×288×107 | 129.5 | sha-ba8e521 |
| `fasth3-v2-nvfp4:t2v` | 480×288×107 | 109.4 | sha-ba8e521 |
| `h3-lightx2v-turbo:t2v` | 480×288×107 | 155.6 | sha-ba8e521 |
| `h3-lightx2v-turbo:i2v` | 480×288×107 | 11.1 | sha-ba8e521 |
| `h3-lightx2v-turbo:fl2v` | 480×288×107 | 9.0 | sha-ba8e521 |
| `ltx25-distill-sol:t2v` | 832×512×49 | 163.4 | sha-ba8e521 |
| `ltx25-distill-sol:i2v` | 832×512×49 | 10.8 | sha-ba8e521 |
| `ltx25-distill-sol:fl2v` | 832×512×49 | 8.9 | sha-ba8e521 |
| `ltx25-distill-sol:a2v` | 832×512×49 | 6.6 | sha-ba8e521 |
| `ltx25-distill-sol:extend` | 832×480×97 | 11.1 | sha-ba8e521 |
| `ltx25-distill-sol:retake` | 832×480×41 | 6.3 | sha-ba8e521 |
| `ltx25-distill-dense:t2v` | 832×512×49 | 91.0 | sha-ba8e521 |
| `ltx25-distill-dense:i2v` | 832×512×49 | 8.4 | sha-ba8e521 |
| `ltx25-distill-dense:fl2v` | 832×512×49 | 8.8 | sha-ba8e521 |
| `ltx25-distill-dense:extend` | 832×480×97 | 11.3 | sha-ba8e521 |
| `ltx25-distill-dense:retake` | 832×480×41 | 6.1 | sha-ba8e521 |
| `ltx25-distill-sol-nvfp4-taehv:t2v` | 832×512×49 | 17.9 | sha-ba8e521 |
| `ltx25-distill-sol-nvfp4-taehv:i2v` | 832×512×49 | 5.9 | sha-ba8e521 |
| `ltx25-distill-sol-nvfp4-taehv:fl2v` | 832×512×49 | 6.7 | sha-ba8e521 |
| `ltx25-distill-sol-nvfp4-taehv:a2v` | 832×512×49 | 6.7 | sha-ba8e521 |
| `ltx25-distill-sol-nvfp4-taehv:extend` | 832×480×97 | 10.9 | sha-ba8e521 |
| `ltx25-distill-sol-nvfp4-taehv:retake` | 832×480×41 | 6.4 | sha-ba8e521 |
| `ltx25-ref2v:ref2v` | 1280×768×49 | 44.8 | sha-ba8e521 |
| `ltx25-a2v-guided:a2v` | 832×512×49 | 209.6 | sha-ba8e521 |
| `fastwan22-ti2v-5b:t2v` | 832×480×49 | 96.0 | sha-ba8e521 |
| `fastwan22-ti2v-5b:i2v` | 832×480×49 | 6.0 | sha-ba8e521 |
| `wan22-ti2v-5b:t2v` | 832×480×49 | 115.3 | sha-abab87a |
| `wan22-ti2v-5b:i2v` | 832×480×49 | 22.9 | sha-abab87a |
| `fastwan22-ti2v-5b-taehv:t2v` | 832×480×49 | 39.5 | sha-ba8e521 |
| `fastwan22-ti2v-5b-taehv:i2v` | 832×480×49 | 3.7 | sha-ba8e521 |
| `wan14b-plug-4step:t2v` | 832×480×33 | 361.1 | sha-ba8e521 |
| `fastwan21-1.3b:t2v` | 832×480×33 | 95.9 | sha-ba8e521 |
| `sfwan21-1.3b:t2v` | 832×480×33 | 92.9 | sha-ba8e521 |
| `regen-2k:regen2k` | 2560×1440×121 | 465.2 | sha-ba8e521 |

Every output was checked as an MP4 with the requested frame count, size and rate (ffprobe on the
LongLive and ltx-rs clips: 125 at 1280×704 24 fps, 237 at 832×480 16 fps, 49 at 832×480 24 fps), and
a frame of each new engine's clip and Wan2.2-5B's after the fix was looked at: a clean fox in snow in
all four.

## Notes

- The CLI engines report no phase timings (`load_s`, `denoise_s` … all 0, `total_s` ≈ the wall) for
  ltx-rs and LongLive alike: the worker does not parse `ltx generate` / `longlive long` output. Each
  ltx-rs job took 410–447 s, most of it loading the 22B checkpoint from the volume, since the CLI runs
  once per job; LongLive 2.0's cold job 99.6 s, its knob jobs 42–49 s, LongLive 1.0's 33–56 s.
  Fixed afterwards: `run_cli` reads both CLIs' load / encode / denoise / decode lines (and
  ltx-rs's `\rstep i/n` progress).
- `scripts/runpod/pod.py` puts the account's `RUNPOD_API_KEY` into the pod's env; this run left it
  out so the pod used the pod-scoped key RunPod injects (the serve's self-termination needs only
  that) and kept a local backstop that deleted each pod.
- The two hidden models (History Forcing, LongLive 1.3B on fv-serve) are not on the volume and were
  not run, as before.
