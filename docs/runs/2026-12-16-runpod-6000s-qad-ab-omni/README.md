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

## 2. Short clips break fastwan-qad-1.3b's FP4 attention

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
- It is specific to this variant's dense FP4 self-attention (SageAttention3
  recipe, single-level P). The SageAttention2 variants and FastWan 2.1 show
  nothing like it at short lengths.
- The cause inside the kernel or the recipe was not traced. The checkpoint
  was trained and measured at 81 frames.
- Changed here: the catalog's minimum for `fastwan-qad-1.3b` is 49 frames
  (choices 49 / 81 / 129). The engine-side fix belongs in fastvideo-rs.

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
