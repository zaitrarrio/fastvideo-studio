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

## Round 2 and 3 (the fixes; pods on `sha-7ed32a2` and `sha-ee34cd2`, 500 GB container disk)

Only the 15 jobs that failed in round 1 were rerun (the 10 passes were
kept). Seven passed on `sha-7ed32a2`, four needed more fixes.

| job | result | wall |
|---|---|---|
| h3-turbo4 T2V, FL2V | ok (the adapter fetched from the Hub, SHA-256 checked) | 224.8 / 59.3 s |
| h3-turbo8 T2V, FL2V | ok | 140.6 / 52.7 s |
| h3-cfg T2V, FL2V (8 steps) | ok | 154.8 / 56.4 s |
| fasth3-omni Ref2V | ok (the disk-full failure gone) | 200.7 s |
| pika-flex FL2V, Ref2V | ok | 124.5 / 417.2 s |
| fastwan-1.3b T2V | ok (29 GB from R2 on first use) | 172.5 s |
| self-forcing-1.3b long, 165 frames | ok (checkpoint from the public bucket) | 107.8 s |
| fasth3-trim T2V | **fail** on `sha-7ed32a2`: the volume's tree has no `diffusion_models/…nvfp4.safetensors` | 24.9 s |
| regen-2k | **fail**: the test draft had 48 frames, Regen-2K needs 121 (found after a 75 s load) | 145.3 s |
| fasth3-4step-vsa T2V, I2V | **fail**: `H3 height and width must be positive multiples of 32, got 272x480` | 123.9 / 4.9 s |

Fixes for those four, rerun on `sha-ee34cd2` (the same RTX PRO 6000 Server
Edition, driver 595.112.07):

| job | result | wall |
|---|---|---|
| fasth3-trim T2V 480×272×124 | ok (ComfyUI NVFP4 from R2, 11.9 GB) | 372.6 s |
| regen-2k 2560×1440×121 from a 132-frame draft | ok | 505.4 s |
| fasth3-4step-vsa T2V 480×288×107 | ok | 193.7 s |
| fasth3-4step-vsa I2V 480×288×107 | ok | 14.9 s (warm) |

- **Trim.** The volume's `fasth3-trim-8step-nvfp4` was replaced on 2026-12-03
  by a diffusers-layout tree (`transformer/nvfp4_weights.safetensors`);
  the ComfyUI file h3-rs loads survives only in
  `fasth3-trim-8step-nvfp4.broken-2026-12-03` (complete, manifest revision
  f66c13dc). `fasth3-trim` now fetches the R2 tree of that revision under
  the link name `fasth3-trim-8step-nvfp4-comfy`; `fasth3-trim-nvfp4`
  (fv-serve) keeps the volume tree.
- **Canvases.** fv-serve takes exact multiples of 32 for H3. Every fv-h3
  model listed 480×272 / 272×480 (16 sizes); they are 480×288 / 288×480,
  H3's small tier, with a test in both workers.
- **Regen-2K draft.** The worker now refuses a draft under 121 frames
  before the stage and the load.

## The shared volume (inventory, growth and fill, 2026-12-05)

A read-only CPU pod listed `bz0ofkfx45` (EU-RO-1): 23 trees adding up to
about 990 GB of its 1000 GB, so nothing more fitted. On the owner's go-ahead the volume was
**grown to 1300 GB** (`PATCH /v2/network-volumes/bz0ofkfx45`, +300 GB, about
$21 a month) and filled, add-only, by one CPU pod (`python:3.12-slim`, 8 vCPU,
$0.24/h, EU-RO-1; fastvideo-rs's `r2-fetch.py --add-only --full-hash` and
`compare-dir` for the R2 trees, the same writer pod for the rest; the repo's rule of one pod on the volume
at a time held). Logs: `volume-fill/`.

| tree (under `weights/`) | size | from | check |
|---|---:|---|---|
| `fastwan21-1.3b` | 29.2 GB | R2 | every part and file against the manifest, then `compare-dir` |
| `fastwan22-ti2v-5b` | 24.2 GB | R2 | same |
| `wan22-ti2v-5b` | 34.2 GB | R2 | same |
| `wan21-t2v-14b` | 80.4 GB | R2 | same |
| `longlive-plug/wan21-t2v-14b-few-step`, `-cfg` | 1.2 / 2.5 GB | R2 | same |
| `sfwan21-1.3b` | 28.9 GB | R2 | same |
| `longlive-plug/minimax-h3-cfg` (the h3-cfg adapter) | 2.8 GB | R2 | same |
| `h3-turbo-fl2v/` (Turbo FL2V 4-step v1.0 768p, 8-step v1.2 768p) | 2.9 GB | Hub, pinned revisions | SHA-256 and size |
| `fastwan-public/self-forcing-1.3b-f16.safetensors` | 2.8 GB | the public bucket | SHA-256 and size (recorded from one download) |
| `fasth3-trim-8step-nvfp4-comfy/` (the ComfyUI Trim NVFP4) | 11.9 GB | a copy inside the volume of the file in `fasth3-trim-8step-nvfp4.broken-2026-12-03` | SHA-256 against the one the R2 manifest recorded |

Every tree that was on the volume before has the same size as in the
inventory: nothing was moved, replaced or removed. Not added: History
Forcing (no stated licence) and LongLive 1.3B (non-commercial).

**R2.** The store's key the pods carry (`fv_r2_*`) is read-only; the write
key is on the owner's machine, and none of the RunPod secrets holds one. Not
done, and why: publishing to `fv-weights` needs it. What R2 lacks that the Studio serves
from the volume: `fasth3-omni-8step-v1` (70.1 GB), `h3-8step-mxfp8`
(25.6 GB), `open-h3-regenerate-2k` (20.9 GB), `pika-h3-flex` (5.5 GB),
`h3-turbo-fl2v` (2.9 GB), the diffusers-layout `fasth3-trim-8step-nvfp4`
now on the volume (11.9 GB), and `fasth3-v1-bf16` (70.1 GB, no `.complete`).

Two notes for whoever owns the volume: `fasth3-v1-bf16` is written but not
in the catalog and has no markers; and the 2026-12-03 swap of the Trim tree
broke h3-rs's Trim recipe for anyone reading it from the volume.

## Rounds 4 to 7: the 75 jobs that never ran, and what they found

With the volume filled, a pod on `sha-1d0c044` ran everything not yet passed on its current
configuration: 84 jobs, **56 passed, 28 failed**. The failures, by cause:

| failures | cause | fix |
|---|---|---|
| 22 (all eight LTX models, every task) | fv-serve refused to start: `ltx25-distill-sol-nvfp4-taehv` needs the process-wide `FASTVIDEO_NVFP4=static_6` and shared a process with models that need none | the NVFP4 model has its own process |
| 2 (h3-ref2v-turbo, h3-ref2v-max) | the worker sent `reference_strength`, which fv-serve takes for LTX only | knob removed from the two H3 models |
| 1 (fasth3-trim-nvfp4) | fv-serve 0.1.87 reads `fasth3-trim-8step-nvfp4/diffusion_models/…`, the layout the 2026-12-03 swap removed | volume trees take a link name: the ComfyUI tree is linked under that name |
| 2 (h3-plug4 `upscale`, `preview`) | the worker checked once at start whether the Real-ESRGAN and TAEH3 files exist, before any tree was linked, so on a fresh pod they never did; and the Real-ESRGAN file was never in `h3-rs/assets` (it is in the public bucket) | both are linked at start; the Real-ESRGAN file is on the volume at `weights/fastwan-public` (SHA-256 checked) |
| 1 (wan14b-plug-4step) | the sidecar was killed loading its 57 GB DiT on a 94 GB pod (host memory 93–96 %); RunPod hands out 94, 188 or 283 GB hosts | the Studio's pods ask for `gpu.minRamPerGpu` 150; the worker refuses the model with a reason when its RAM is below `min_ram_gib` |

Rerun on the fixed images, **all passed**: the 28 failures on `sha-c838b5a` (26) and `sha-2297c52`
(upscale), and Wan 14B on a 283 GB pod (394 s, again 398.5 s on `sha-48a270a`). A last pass on
`sha-48a270a` (fastwan-1.3b 150 s, self-forcing 39 s, ltx25-distill-sol 235 s, wan14b 399 s, h3-plug4
upscale 214 s) found nothing new. **Final tally: every one of the 100 planned jobs (34 models, every
task and knob) has completed on a fixed configuration.**

### Live streams (the three `POST /api/streams` 503s in the Worker's logs)

A stream or a segment session on a cold model held the pod's request while the trees staged and the
model loaded, longer than RunPod's 120 s proxy limit (a 524, the Worker's 503): `ltx25-distill-sol`
died at the proxy on the first probe. The pod now has `POST /warm {model}` (answers at once, loads on a
thread) and `GET /warm/<model>`; the Worker warms and polls before it opens the stream or the segment.
On `sha-48a270a`: `/warm` answered in 0.7 s while the LTX load took 130 s in the background; with the
Studio's Cloudflare secrets (`fv_cf_account_id`, `fv_cf_stream_api_token`) a stream on `sfwan21-1.3b`
opened a real Cloudflare Stream live input (WHEP and iframe URLs, `output_state: connecting`) 87 s
after the warm-up started. The earlier "no Cloudflare Stream account" answer came from a test pod
created without those two variables; the Worker passes them to every pod it creates.

### R2 (`fv-weights`)

A bucket-scoped token (Object Read & Write on `fv-weights` only, expiring 2026-12-12) was minted
and stored as the RunPod secrets `fv_r2_rw_access_key_id` / `fv_r2_rw_secret_access_key`. Published
add-only and deep-verified by CPU pods (`r2-publish/`): `h3-turbo-fl2v` (2.9 GB), `fasth3-omni-8step-v1`
(70.1 GB, 24 files), `pika-h3-flex` (5.5 GB), `open-h3-regenerate-2k` (20.9 GB) and
`h3-8step-mxfp8` (25.6 GB). Not published: the diffusers-layout `fasth3-trim-8step-nvfp4` that replaced
the ComfyUI one on the volume and `fasth3-v1-bf16` (70 GB): neither has a recorded source or revision.

## Segment seams and continuity (pod on `sha-48a270a`, 480p, 16:9, 4 s segments)

Method: a session of three or four segments with the same prompt (and one prompt change), the MP4 of
each downloaded from the pod's presigned URL, then measured with ffmpeg: the mean absolute luma
difference between the last frame of a segment and the first of the next (0–255, on 224×126 frames),
set against the median frame-to-frame difference inside the two segments (the clip's own motion), the
PSNR, the shift of the colour means, and for audio the sample step across the join and the level step of
the 50 ms either side. A control joins the end of a clip to an independent clip (a true hard cut).
fv-serve's own `seam.anchor_diff` is the same quantity (mean luma difference between the anchor and the
build's first frame, 0–255), which matches the pixels.

| model (path) | seam luma jump | × the clip's motion | PSNR across the seam | colour / brightness | audio at the join | generation per 4 s segment |
|---|---:|---:|---:|---|---|---|
| `sfwan21-1.3b` (causal rollout) | 1.9 – 5.8 | 0.4 – 1.5 | 26 – 34 dB | ≤ 0.4 | no audio | 1.6 – 4.2 s |
| `ltx25-distill-sol` (clip, image anchor) | 12.6 – 18.2 (anchor 3.7 – 4.2) | 0.7 – 1.2 | 18 – 21 dB | ≤ 2.7 | step 415 – 546× typical, level 13 – 16 dB | 12 – 17 s |
| `h3-lightx2v-turbo` (clip) | 38 – 45 (anchor 41 – 45) | 16 – 17 | 13 – 14 dB | up to 25 on a channel | level 7 – 13 dB | 12 – 17 s |
| `sol-h3` (clip) | 45 – 49 (anchor 50 – 52) | 10 | 12 – 13 dB | up to 39 on a channel | level 8 – 15 dB | 13 – 17 s |
| `fasth3-4step-vsa-480p-taeh3` (clip) | 64 – 75 (anchor 63 – 76) | 9 – 10 | 8.5 – 10 dB | up to 25, brightness −24 – +14 | level −2 – +28 dB, step 57 – 123× | 10 – 15 s |
| a hard cut (control) | 78 – 108 | 18 – 35 | 6 – 9 dB | 43 – 111 on every channel | | |
| `fasth3-v2-nvfp4` | refused: "can neither stream causally nor build image-anchored clips" | | | | | |

- The causal model is **seamless**: consecutive segments are one rollout, as smooth as the motion inside
  them, and generate faster than playback.
- **LTX keeps the picture**: the build reproduces its anchor to within 4 grey levels and the seam is as
  smooth as ordinary motion. Its **audio is not continuous**: the join steps are hundreds of times a
  normal sample step, with a 13 – 16 dB level jump (a click).
- **The H3 clip models do not continue the picture**: the build reproduces little of its anchor (an
  anchor difference of 40 – 76 of 255), so the next segment is nearly a new scene with the same
  subject (9 – 17 times the motion of the clip, 8 – 14 dB PSNR, against 6 – 9 dB for a hard cut).
  The first run's "51.2 dB" was this number misread as decibels. The page presents these as segments that
  "continue the last"; for H3 they are a chain of related clips.
- **The H3 engine does honour a first frame; fv-serve's H3 build does not** (`h3-plug4`, `fl2v`, 832x480, 124
  frames, the same anchor image, through the Studio's own `h3` engine on the pod): the first frame differs from
  the anchor by 4.2 grey levels (fv-serve's H3 segments: 40 - 76; LTX's: <= 4), and by frame 5 the clip has moved
  (25.0, against a frame-to-frame median of 7.6), so it is a continuation, not a frozen frame. So a picture-
  continuous H3 chain is possible on the Studio side (last frame of segment i as `first_image` of segment i+1
  through the h3 engine), at the H3 engine's cost (frames floor 124 = 5.2 s per segment, tens of seconds each,
  slower than playback) and not through fv-serve's `/fv/v1/segments`. Built (`h3seg.rs`, pod routes `/segments` for h3-engine models, the page's segment picker): a
  segment is a job on the pod's queue, so the page polls it like any segment.
  **Run on a pod** (`sha-0732b23`, RTX PRO 6000 Server Edition, `h3-plug4`, 832x480, 124 frames = 5.2 s a segment,
  3 segments, one seed): segment 0 188.7 s (weights staged and loaded), segment 1 20.7 s, segment 2 about 16 s.
  Picture seams (last frame of segment i against the first of i + 1; the clip's own frame-to-frame median is the floor):

  | seam | luma diff | x floor | PSNR |
  | --- | --- | --- | --- |
  | 0 -> 1 | 22.2 | 2.3 | 16.2 dB |
  | 1 -> 2 | 4.2 | 0.5 | 32.6 dB |
  | fv-serve H3 segments (earlier rounds) | 38 - 49 | 9 - 17 | 8 - 14 dB |
  | a hard cut (control) | 75.9 | 8.1 | 8.5 dB |

  So the chain keeps the picture far better than fv-serve's H3 segments (one seam as smooth as ordinary motion, the
  other a visible but small jump), but **one chain, two seams: not a distribution**, and seam 0 -> 1 is not seamless.
  Audio: the join step is 1.2x the typical sample step where the mirrored (faded) MP4 is used; seam 1 -> 2 reads 12.8x
  only because segment 2 was read from its job's output (unfaded) after my driver lost a poll to a proxy reset.
- **Audio fade (pod on `sha-c51470a`, `ltx25-distill-sol`, 3 segments of 4 s):** with the 20 ms fade at each edge
  of a mirrored segment the join step is 1.1× and 2.0× the typical sample step (it was 545× and 415×); the picture
  seams are unchanged (luma ratio 1.48 and 0.99, anchor_diff 2.2 / 2.1). The 50 ms level step stays a poor
  measure there (-34 dB and +19.5 dB): each window now contains the fade and the quiet ends of the clips, so it
  reports the clip's own dynamics, not a click. The fade removes the click; it does not match levels across
  segments.
- All the audio-carrying models join with an audible level step, because the segment MP4s are cut
  independently (`Continuity::Crossfade` exists for streams only).
- Frame counts are exact (continuations are one frame shorter: the anchor is dropped, 106 against 107 at 24 fps;
  4.0 s of 64 frames at 16 fps for the causal model), the frame rate is constant and every MP4 plays
  back to back without a gap.
- The Studio offers Live and Segments for every fastvideo model, but fv-serve only takes causal models and clip
  models that can anchor on an image: `fasth3-v2-nvfp4` is refused with that message.
- A `stream_id` with a dot passed the Worker's check and failed in fv-serve (`[A-Za-z0-9_-]`); the Worker
  now refuses it first.

## Live streams: they never publish

Opening a stream works (the Cloudflare live input is created, the WHIP exchange answers `201`, H264
negotiated in about 2 s) but **the WebRTC connection to Cloudflare Stream never completes**:
`output_state` stays `connecting`, no frame is sent, and after 30 s fv-serve closes the stream with
`whip peer closed: NegotiationTimeout`. Meanwhile the pod keeps producing: the causal model's pacer held 15.2 fps
(of 16) with no underrun and no repeated frame for 30 s. A clip-queue stream (`fasth3-4step-vsa-480p-taeh3`,
anchored continuity) made its first clip (first frame at 6.3 s) and then repeated that frame 604 times: with no
connected output, playout never starts and the later clips are never made. So **stream seams cannot be measured:
no stream has ever reached playback from a pod**. The earlier "WHEP playback answers" in `docs/pod-mode.md`
was a plan, not a measurement.

### Root cause (found 2026-12-06): Cloudflare's candidate lines are dropped by str0m

`GET /netcheck/whip` (new) does a real WHIP exchange with the same Cloudflare live input and then sends one
authenticated ICE check to the candidate in the answer: Cloudflare answers it (`binding success`, about 200 ms,
twice), so the network, the NAT, the credentials and the Studio's request are all fine. fv-serve's own peer is
the one that never sends: `selected_candidate_pair: None`, `peer_bytes_tx: 0`, and no `str0m::ice` line at all.

The answer's candidate is `candidate:513273236 1 udp 2130648831 141.101.90.0 1473 typ host ufrag <64 hex>
generation 0` (and a component 2 twin). str0m 0.24's SDP grammar takes the extensions in a fixed order
(`raddr`, `tcptype`, `generation`, `network-id`, `ufrag`, `network-cost`); a line with `ufrag` before `generation`
is **dropped without an error**, so `accept_answer` succeeds, the agent has no remote candidate and no check is ever
sent. A local str0m offerer against a str0m ICE-lite answerer, with only the candidate line rewritten
(`ice-candidate-order/litetest-main.rs`):

| answer's candidate line | checks sent |
| --- | --- |
| `typ host` | 2 |
| `typ host generation 0` | 2 |
| `typ host ufrag <= a=ice-ufrag>` | 2 |
| `typ host generation 0 ufrag <= a=ice-ufrag>` | 2 |
| `typ host ufrag <= a=ice-ufrag> generation 0` (Cloudflare's order) | **0** |
| `typ host ufrag <not a=ice-ufrag>` (Cloudflare's ufrag is not its `a=ice-ufrag`) | **0** |

The first hypothesis of this round (the candidate does not parse) was refuted with `Candidate::from_sdp_string`,
which accepts every order: it is the SDP-level parser that drops the line, which that test did not exercise.

The fix is in fastvideo-rs's `fastvideo-webrtc` (`Sdp::normalize_candidates`, called in `accept_answer`: str0m's
order, `ufrag` dropped, component 2 dropped). `ice-candidate-order/fastvideo-rs-ice-candidate-order.patch` is the
patch against fastvideo-rs `bdd412e`, with a regression test (`connects_when_the_answer_writes_candidates_like_cloudflare`:
the mock endpoint answers in Cloudflare's shape and cannot start checks itself, so the publisher must find the
candidate in the answer; **fails after 10 s without the fix, passes with it**) and a unit test; the whole
`fastvideo-webrtc` suite (61 tests) passes, `cargo fmt` and clippy `-D warnings` are clean. **Verified on a pod (2026-12-06, docs/runs/2026-12-06-runpod-6000s-story/stream-cloudflare-fixed.log):** on
`fastvideo-rs-serve:cuda-sha-7bb3555` (the fix) a stream to Cloudflare Stream goes `connecting` -> `publishing` at 1.7 s and
holds for 70 s (1 048 frames, NVENC, no stalls). The Studio's pod image has to be built on that base to get it
(`worker-image` with `fv_serve_image`; the Dockerfile no longer needs cuDNN, which fastvideo-rs dropped).

## Not done

- The Cloudflare credential this environment injects for `api.cloudflare.com` stopped working
  after the first Worker deploy (every call answers `Authentication failed`), so the final
  Worker (`sha-48a270a`, `/warm`, `POD_MIN_RAM_GB`) is **not deployed**: the live Worker still
  creates pods on `sha-ee34cd2` and warms nothing. `studio/wrangler.toml` is ready; `npx wrangler@4 deploy`
  from `studio/` deploys it (`keep_vars` keeps the dashboard variables). The serverless endpoint is on
  `sha-48a270a` already.
- A serverless endpoint cannot ask for a RAM floor: Wan 14B there fails with the worker's refusal
  on a 94 GB host.
- History Forcing and LongLive 1.3B (hidden, no licence / non-commercial) stay off the volume.
