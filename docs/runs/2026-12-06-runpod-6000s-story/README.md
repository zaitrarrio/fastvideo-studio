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

## Not covered by this run

A story on a fastvideo-rs model (`native` continuity), snapshots / resume, the page, crowd steering and the
premise digest are tested (unit and HTTP tests with fakes, a headless-browser flow against a mock pod) and not
run on a pod.
