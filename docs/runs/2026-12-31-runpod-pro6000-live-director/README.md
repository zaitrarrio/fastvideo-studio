# Live as a director session, first GPU runs (2026-12-31)

Three pods, one after the other: RTX PRO 6000 Blackwell Server Edition (RunPod secure, US-NC-1, $2.69/h, driver
595.112.07, no network volume, weights from R2). fv-serve `cuda-sha-8529803` (fastvideo-rs#310) in worker images
`sha-7626524` (pod 1) and `sha-fd8e3d4` (pods 2, 3). Power limit and clocks were not recorded: the times are not
benchmark numbers. One prompt, one seed, 832×480, 5 s chunks, two Story cards, a direction taken at once
(`set_prompt`) and one queued (`append`). Pod 1 published over WHIP, pods 2 and 3 over RTMPS to Cloudflare live
inputs, which record that (WHIP input is not recorded); inputs and recordings were deleted afterwards. WHEP
playback in a browser was not checked, and the runs called the pod directly, not the Worker.

| pod | model | segments written / fallbacks | writer, ms | generation of a 5 s chunk | playout ran dry |
| --- | --- | --- | --- | --- | --- |
| 1 | `ltx25-distill-sol` | 0 / all | not reached | 6.5-6.7 s; 11.1 and 11.3 s for the chunk after a new prompt | 12 in 13 chunks |
| 1 | `fastwan22-ti2v-5b-taehv` | 17 / 0 | 2357-9404 | 2.4 s median | 6 in 16 |
| 1 | `sfwan21-1.3b` (causal) | 4 / 0 | not kept | 12.3-12.7 fps | not kept |
| 2 | `ltx25-distill-sol` | 6 / 0 | 3758-4672 | 13.2-16.7 s | 4 in 5 |
| 2 | `fastwan22-ti2v-5b-taehv` | 13 / 0 | 3052-8293 | 2.4 s median | 3 in 12 |
| 3 | `ltx25-distill-sol`, `FASTVIDEO_LTX2_TEXT=resident` | 6 / 0 | 2345-5735 | 13.9-17.5 s | 4 in 4 |

- **Bug found and fixed.** On pod 1 every LTX segment was the raw prompt: `ensure_serve` made room for the model
  fv-serve already held, read that model's own memory as missing, and stopped the llama-server it had just been
  started beside. Pod 2 has the fix.
- **Directions.** `set_prompt` was in the next segment written, 4-15 s later on Wan, LTX and SF-Wan. `append` came
  up to two segments later on Wan; on LTX and SF-Wan the run ended before it.
- **The picture** (pod 2's recordings, frames looked at): setting and cast carry over the seams; "the lights go
  out" shows on LTX. Wan drifts to saturated colours within a minute. LTX is frozen for about 40 s of 72, Wan for
  about 8 s of 70.
- **Wan's limit is the writer**: 4-5 s an answer beside the video model, about 8 s when a repeated beat is asked
  for again, for 5 s of film.
- **LTX's limit is the text stage.** A chunk takes 13-17 s with a new prompt each time, 6.6 s with an unchanged one.
  `FASTVIDEO_LTX2_TEXT=resident` cannot change it: a two-stage request drops the encoder whatever it says. Timed and
  fixed in `docs/runs/2027-01-01-runpod-pro6000-live-fast-ltx`.
