# runpod-6000s-qad-ab-omni (2026-12-16)

The FastWan-QAD quality question raised by `2026-12-15-runpod-6000s-new-models`,
where `fastwan-qad-1.3b`'s 9-frame clip came out as noise and the other two
QAD variants looked unlike FastWan 2.1. This record also has the first FastH3 Omni
clips through this worker.

## Setup

- One RunPod pod: NVIDIA RTX PRO 6000 Blackwell Server Edition, driver
  595.112.07 (as the worker reports them; power limit not read), EU-RO-1
  with the EU volume.
- Image `ghcr.io/zaitrarrio/fastvideo-studio-worker:sha-4d230c0` (fv-serve
  tools-v0.1.107), engine slots 1.
- About 40 minutes of pod time.
- Every job: 832×480, seed 7, through `POST /jobs` (a script over
  `scripts/runpod/pod.py`).
- `ab/records.json` and `ab/records-frames.json` hold the jobs' timings.
- Each `ab/*.jpg` row shows frames 0, the middle frame and the last frame of one clip.

## 1. The gold workload: no regression

fastvideo-rs's gold run of these variants
(`docs/runs/2026-12-14-runpod-pro6000-fastwan-qad` there: the same card and
driver, its runpod-matrix prompt of a man talking in a living room, 81 frames,
seed 7) ran its engine directly. The served path here produced the same
frames:

| variant | denoise s here | denoise s there | PSNR of frames 0/40/80 vs that run's |
|---|---|---|---|
| fastwan-qad-1.3b | 2.18 | 2.22 | 39.8 dB |
| fastwan-qad-1.3b-sa2 | 2.20 | 2.11 | 41.0 dB |
| fastwan-qad-fp8-1.3b | 2.44 | 2.36 | 39.3 dB |

Both sides are JPEG strips from different encodes, so about 40 dB is the
same picture. The frames are in `ab/gold-81.jpg`. Neither the served
pipeline nor the tools-v0.1.107 binaries changed the output.

## 2. Short clips break the fastwan-qad-1.3b checkpoint

The fox prompt (`ab/fox-9-81.jpg`, `ab/qad-1.3b-13-17-33-49.jpg`; clips in
`clips/fastwan-qad-1.3b-fox-*.mp4`):

| frames (latent frames) | fastwan-qad-1.3b | for comparison |
|---|---|---|
| 9 (3) | noise in every frame | fastwan21-1.3b: clean |
| 13 (4) | heavy coloured speckle | |
| 17 (5) | speckle on fur and trees | |
| 33 (9) | nearly clean, slight grain | |
| 49 (13) | clean | |
| 81 (21) | clean | fastwan-qad-1.3b-sa2 and fastwan21-1.3b: clean |

- The breakage is gradual. 13 frames already fills whole 4-frame tiles in
  time and is still bad, so it is not the partial-tile edge of the 4×4×4
  VSA cubes.
- Upstream FastVideo does the same, without our kernels or even FP4 (§2a):
  the checkpoint itself does not hold below about 33 frames. It was trained
  at 81 frames.
- The other two QAD checkpoints ran only at 81 frames here, so their
  short-clip behaviour is untested.
- Changed here: the catalog's minimum for `fastwan-qad-1.3b` is 49 frames
  (choices 49 / 81 / 129).

### 2a. Upstream FastVideo on the same prompt

A second pod (the same card and driver, EU-RO-1) ran FastVideo's own harness
for this checkpoint, `examples/inference/optimizations/qad_fp4_ab.py` at
FastVideo main 4c41c99 (2026-12-08). It used torch 2.12 cu130 and
fastvideo-kernel built for sm_120a with `ATTN_QAT_INFER` (the
SageAttention3 FP4 attention), from the image
`ghcr.io/zaitrarrio/fastvideo-rs-upstream-fastvideo-qad:sha-65f8a94`
(fastvideo-rs branch `claude/upstream-qad-1797424859`).

Each run used the full `FastVideo/FastWan-QAD-1.3B` repository as the model, the fox
prompt, seed 7, 832×480, 3 steps, guidance 1 and the full Wan VAE (not
TAEHV). There was no torch.compile, and each run was one cold process.
The harness's arms separate the two quantised parts:

| arm | linears | attention | frames run |
|---|---|---|---|
| D | NVFP4 (FlashInfer) | ATTN_QAT_INFER (FP4) | 9, 13, 17, 33, 49, 81 |
| B | bf16 | ATTN_QAT_INFER (FP4) | 9, 17 |
| C | NVFP4 | SDPA (bf16) | 9 |
| A | bf16 | SDPA (bf16) | 9 |

Each log names the backend it selected (`upstream/logs/`).

- `upstream/qad-upstream-vs-ours.jpg`: arm D against our worker's clips,
  middle frame, 9 to 81 frames. Both break up below 33 frames in the same
  way, noise at 9 and speckle at 13–17, and are clean at 49 and 81. The
  scenes differ because torch's noise is not ours.
- `upstream/qad-upstream-arms.jpg`: the four arms at 9 frames, and B and D
  at 17. **Arm A, with no FP4 anywhere, is as broken as D at 9 frames.**
  The FP4 attention adds some speckle at 17 frames (B against D), on top of
  what the checkpoint already does.

So it is the checkpoint's behaviour, not a fault in our port. No engine fix
is needed in fastvideo-rs, only the catalog floor. Clips are in
`upstream/clips/qad-*.mp4`. Upstream timings are not compared: eager, full
VAE, one cold run each.

The sa2 and FastWan 2.1 clips at 81 frames show some duplicated fox parts
(an extra head, a second tail). That is the 3-step 1.3B models' own
inconsistency on this prompt, seen in the baseline too, not a QAD defect.

## 3. FastH3 Omni through the worker

`measure.py --ref ref.png` (the fox frame from h3-rs's F32 AdaLN run as the
reference), 107 frames at 1344×768:

| model | load s | cold wall s | first job s | second job s | denoise s |
|---|---|---|---|---|---|
| fasth3-omni-8step-taeh3 | 93.6 | 341.9 | 118.1 | 119.9 | 83.2 / 83.4 |
| fasth3-omni-8step | 88.6 | 92.3 | 122.4 | 122.5 | 83.2 / 83.2 |

- Both clips are clean: the reference's fox trotting through birches at
  dawn (`clips/fasth3-omni-8step*-mid.jpg`).
- The full-VAE clip is sharper than the TAEH3 one.
- The job total on the pod is 115.6 s with TAEH3 and 118.6 s without.
- `records/` holds measure.py's records.

## 4. FastH3 against upstream MiniMax-H3 base

The same upstream pod (§2a), with the EU volume's `h3-base` mounted through
fastvideo-rs's `overlay.py` (MiniMaxAI/MiniMax-H3 @ bfc8ed0), ran FastVideo
@ e90be59 (the `fastvideo` stack of fastvideo-rs's upstream images). It used
`bench_fastvideo.py --recipe base`:

- the base example's engine config, dense attention (FlashAttention 2 is not
  installed, so Torch SDPA), no torch.compile;
- 50 steps with CFG, the fox prompt, seed 7, 1344×768, 124 frames, one cold run.

`upstream/h3-t2v-base-vs-qad-v2.jpg` shows frames 0, 61 and 123 of it
(`upstream/clips/h3-base-t2v-124.mp4`) against our `fasth3-qad-v2` clip,
8 steps, from `2026-12-15-runpod-6000s-new-models`:

- Both are clean, coherent clips of a fox in snow among birches at dawn.
  Neither shows artefacts, and the fox's fur and the light are of the same
  quality.
- They are different samples of the prompt (the noise differs): upstream's
  is a wide shot with the fox crossing, ours a closer one with the fox
  walking toward the camera.
- Upstream base: 541.9 s wall, 521.5 s of it denoising, 79.2 GB peak
  (`upstream/logs/h3-base-t2v.json`).
- fasth3-qad-v2 on the worker: 8 steps of about 3.04 s each.
- These are different recipes on different stacks, so this is the
  distilled model's cost against the base model's, not a speed comparison
  between stacks.

The Ref2VA run (`--recipe ref2va`, `ref.png`) was refused on that pod:
upstream H3 accepts 124–362 frames, and it was asked for 107 to match the
Omni clips (`upstream/logs/h3-base-ref2va-107-refused.*`).
A third pod reran Ref2VA at 124 frames, upstream's minimum: the same image, card and driver, EU-RO-1, with the
same `ref.png` (SHA-256 443913b3…). The command was the T2V one with `--recipe ref2va --reference ref.png`.
`upstream/h3-ref2va-base-vs-omni.jpg` shows the reference, then frames
from upstream base Ref2VA (`upstream/clips/h3-base-ref2va-124.mp4`) and our
two Omni clips from §3 (107 frames, the Omni minimum):

- All three are clean, a fox trotting through snow at dawn, with no
  artefacts.
- Upstream base is a close tracking shot of the fox, and its fur is greyer, like the
  reference's fox. Ours is a wider side-on shot of a redder fox among
  birches.
- None of the three copies the reference's spruce composition: the
  reference steers the subject and the light, not the framing.
- Upstream base Ref2VA: 876.6 s wall, 849.3 s of it denoising, 79.3 GB peak;
  339 s to load (`upstream/logs/h3-base-ref2va-124.json`).
- fasth3-omni-8step: 83.2 s of denoising at 107 frames.
- As with T2V, these are different recipes and frame counts, so this is no
  speed comparison between the stacks.

## Cost

| pod | time (UTC) | cost |
|---|---|---|
| upstream `3y9cdkmdils7sw` (QAD sweep, H3 T2V, Ref2VA refused) | 13:03 to about 13:47 | ≈ $2.00 |
| upstream `iqkipndt7hm55h` (Ref2VA at 124 frames) | 23:28 to about 23:58 | ≈ $1.35 |

Both were deleted. A launch in between found no capacity and created no pod.
