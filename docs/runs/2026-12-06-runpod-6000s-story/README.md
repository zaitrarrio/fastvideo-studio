# A story stream on a pod (2026-12-06)

RTX PRO 6000 Blackwell Server Edition on RunPod EU-RO-1, 150 GB+ host RAM, image `sha-6a7f9fb` (the first
story engine: `worker-rs/src/{director,steer,story}.rs`, docs/story-streams.md). `h3-plug4` (LongLive-Plug 4
steps, MXFP8 + `--pv8`), 480p 16:9 (832×480, 124 frames = 5.2 s a segment), seed 7, the world of
`story1.json` (a noir premise, a style, two entities), `maxSegments` 4, `lookahead` 2, the prompt model
Qwen3-VL-4B-Instruct (llama-server sidecar) on the same GPU, one direction sent through the API as segment 0
started rendering. Driver: `story_run.py` (scratchpad; `POST /story`, `GET /story/{id}[/events]`).

## What happened

- The story ended on its own at `maxSegments`: 4 segments, all `succeeded`, no failed render.
- Segment 0 expanded by the LLM in 32.6 s (the sidecar's first load), then rendered from text (188 s including
  the h3 sidecar's weights load); segment 1 expanded in 4.9 s and rendered from the **last frame of segment 0**
  (an `fl2v` job on the h3 engine), segments 2 and 3 likewise.
- **Segments 2 and 3 were planned by the fallback**, not the LLM: two hedged 30 s calls timed out while the
  h3 engine was rendering on the same GPU, so the direction (`Mara hears the gates and runs for the lighthouse…`)
  went into segment 2 as the prompt as written (the stream did not stall: that is the fallback's job).
  Fixed in `a91df89`: no hedge (two calls double the load on a contended GPU) and a 120 s timeout, fastvideo-rs's
  local-sidecar defaults (`STUDIO_STORY_LLM_TIMEOUT_S`). Not re-run since; the next run checks it.
- Audio is the model's (the clip's own track): the join step is 0.1–0.6× the typical sample step with the
  mirrored (20 ms faded) MP4s.

## Seams (`story1-seams.json`; `seams_analyze.py`, luma on 224×126 grey, vs the clips' own frame-to-frame median)

| seam | luma diff | × the clip's own motion | PSNR | audio join step |
| --- | --- | --- | --- | --- |
| 0 → 1 | 5.94 | 1.49 | 27.6 dB | 0.6× |
| 1 → 2 | 5.93 | 1.20 | 23.8 dB | 0.1× |
| 2 → 3 | 5.90 | 1.66 | 25.4 dB | 0.2× |
| an earlier 3-segment chain (`sha-0732b23`) | 22.2 / 4.2 | 2.29 / 0.51 | 16.2 / 32.6 dB | |
| fv-serve's H3 segments (2026-12-05 rounds) | 38 – 49 | 9 – 17 | 8 – 14 dB | |
| a hard cut (control) | 57 – 76 | 8.1 – 23.8 | 8.5 – 10.5 dB | |

Five seams in two runs, one model, one scene: the last-frame chain keeps the picture (1.2 – 2.3× the clip's own
motion against 9 – 17× through fv-serve), but a seam is still a visible small step, not none (that needs a
backend that keeps its state: LTX through fv-serve, a causal model). It is not a distribution.

## Runs 2 – 5 on the finished engine (image `sha-fca0c42`, then `sha-f98e0e3`, which carries fastvideo-rs's `cuda-sha-7bb3555` fv-serve)

Each run found something only a pod shows; each is fixed and has a regression test.

| run | what it found | fix |
| --- | --- | --- |
| a live stream to Cloudflare Stream (`stream-cloudflare-fixed.log`) | with the str0m candidate-order fix (fastvideo-rs#279) the stream goes `connecting` -> `publishing` at 1.7 s and holds: 70 s, 1 048 frames, 66 keyframes, NVENC, 15.15 fps, no underruns, no repeats, no stalls (before: `connecting` for 30 s, then `NegotiationTimeout`, every time) | the fix, verified on the real Cloudflare from a RunPod pod. A viewer decoding the feed was **not** checked: Cloudflare's HLS answers 500 for a WHIP input and WHEP needs a UDP-capable WebRTC client |
| story 2, `h3-plug4` | every render failed: `prompt is over 2000 characters (validate)`: the H3 family's budget is 3 200, a job takes 2 000 | `story_prompt_limit` (h3: at most `PROMPT_MAX_CHARS`) |
| story 3, `ltx25-distill-sol` | `GET /story/{id}` hung for the minutes a model loads: the loop held the story's lock while the renderer's submit loaded LTX; then every render failed: `the prompt is longer than 800 characters` (fv-serve's segment API: fastvideo-rs's fast-h3 contract) | the loop never holds the lock across a renderer call (`renders_in_flight` / `apply_poll`, `next_submit` / `apply_submit`); fastvideo-rs prompts capped at 800 |
| story 1 (above) | two hedged 30 s LLM calls timed out under a render | no hedge, 120 s |

**Story 4, `h3-plug4`, last-frame chain** (`story4-h3.json`, `story4-h3-seams.json`): 4 segments, all planned by the
LLM (no fallback; the first expansion took 64 s for the sidecar's load, the rest 7 – 24 s beside a render), all
rendered; the direction (`Mara hears the gates and runs for the lighthouse…`) went into segment 2 and
`direction.accepted` said so. Seams: 2.01 / 1.38 / 2.74 × the clips' own motion, 19.2 / 20.8 / 18.3 dB (a hard cut
in the same run: 9.2×, 12.7 dB); audio join steps 0.0 – 0.3× typical. A busier scene than story 1, a bigger step:
the chain keeps the picture, it does not hide the seam.

**Story 5, `ltx25-distill-sol`, native continuity** (`story5-ltx.json`, `story5-ltx-seams.json`): 3 segments of 5 s
with audio, 854×480, all by the LLM; the model loaded for the first submit (120 s after the start), then segments 1
and 2 were submitted while 0 was still rendering (fv-serve keeps the state), the direction went into segment 1,
the whole story took 235 s. Seams **0.53× and 0.42×** the clips' own motion, **30.9 / 31.5 dB**, audio join step
0.6× typical: seamless, as fastvideo-rs measured for LTX (docs/serve/segments.md).

| model, continuity | seams (× own motion) | PSNR |
| --- | --- | --- |
| LTX-2.5, native (fv-serve session) | 0.42 – 0.53 | 31 dB |
| `h3-plug4`, last-frame chain (h3 engine `fl2v`), 3 stories | 1.2 – 2.7 | 18 – 28 dB |
| fv-serve's H3 segments (anchor not kept) | 9 – 17 | 8 – 14 dB |
| a hard cut | 8 – 24 | 8.5 – 12.7 dB |

Eight H3 seams in three stories, three LTX seams in one: enough to see the order, not a distribution.

## Not covered by any run

Snapshots and resume, the page against the real Worker, crowd steering over Twilio and the premise digest are
tested (unit and HTTP tests with fakes; a headless-browser flow against a mock pod) and not run on a pod, a Worker or
Twilio. A viewer playing a published stream was not checked.
