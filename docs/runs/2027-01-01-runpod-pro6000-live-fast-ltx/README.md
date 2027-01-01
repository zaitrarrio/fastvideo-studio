# Live: the four-step LTX, a kept text encoder, a faster writer (2027-01-01)

Two pods, one after the other: RTX PRO 6000 Blackwell Server Edition (RunPod secure, $2.69/h, no network volume,
weights from R2; driver 595.112.13 on the first, not read on the second). Worker image of d09ff1b on fv-serve
`cuda-sha-cf5917e` (before) and `cuda-sha-43417e3` (after), both fastvideo-rs#310. Power limit and clocks were not
recorded: the times are not benchmark numbers. The scene, cards, seed and directions of
`docs/runs/2026-12-31-runpod-pro6000-live-director`; 480p, 5 s chunks, RTMPS to Cloudflare live inputs (deleted
afterwards). The runs called the pod directly, not the Worker; WHEP playback in a browser was not checked.

"Before" is the 2026-12-31 run for the two existing models and the first pod for the new one. Frozen seconds are
`freezedetect` (-60 dB, 0.3 s) on the recording of the second pod.

| model | chunk, before | chunk, after | writer, after | ran dry | frozen |
| --- | --- | --- | --- | --- | --- |
| `ltx25-distill-graph-nvfp4` | 7.3-7.8 s | 6.0-6.3 s | 2.8-7.6 s | 8 in 9 chunks | 16 of 62 s |
| `ltx25-distill-sol` | 13-17 s | 9.5-10.1 s | 2.1-8.8 s | 5 in 6 | 30 of 60 s |
| `fastwan22-ti2v-5b-taehv` | 2.4 s | 2.2-3.7 s | 2.8-5.9 s | **0 in 14** | **0 of 68 s** |

The first two chunks are slower (graph capture, loading the encoders) and are left out of the LTX times.

## Where a chunk's seconds went

- **Two-stage LTX, before:** 7-11 s of text in 14-18 s. The encoder was read in again for every chunk, because 854x480
  is generated as 896x512 and the limit for keeping it was lower; then all 49 hidden states were normalised on one CPU
  thread.
- **Four-step LTX, before:** text 1.4 s, the last frame through the image encoder 1.2 s (loaded each time), steps
  3.3 s, decode 0.7 s. **After:** text 0.5 s, image 0.2 s, steps 3.6 s, decode 0.8 s.
- **What is left is the GPU shared with the writer.** A step takes 0.65 s alone and 0.88 s while the writer writes, and
  the writer's 2.8 s becomes 5-7.6 s. Together they need more than 5 s for 5 s of film, so the four-step LTX still runs
  dry. The next section moves
  the writer off it.

## The writer off the GPU

A third pod of the same kind and image, with llama-server on the host's CPU (no device visible, `-ngl 0`, 48 threads;
256 CPUs seen). The hosted times are ten segments of a noir story, or what fitted in 100 s, through
`studio/livewriter.js` with the director's own loop, called from a cloud container: not from a pod, not beside a stream.

| | on the GPU | writer on the CPU |
| --- | --- | --- |
| `ltx25-distill-graph-nvfp4`, seconds per chunk | 6.0-6.3 | **4.4-4.9** |
| `ltx25-distill-sol`, seconds per chunk | 9.5-10.1 | 6.6-7.1 |

| writer | seconds per segment |
| --- | --- |
| Qwen3-VL-4B on the GPU, beside a render | 5-8 once the stream runs |
| Qwen3-VL-4B on the CPU (21 tokens/s) | 9-15 |
| `claude-haiku-5-5`, no thinking | 2.2-3.9 (one answer asked again: 5) |
| `claude-sonnet-5-6`, low effort | 2.8-5.5 |
| `claude-opus-5-6`, low effort | 5.0-6.4 |

- With the GPU to itself the four-step LTX makes 5 s of film in under 5 s. Two-stage LTX does not, whoever writes.
- The CPU is too slow for this writer: both streams ran dry waiting for prompts.
- A hosted writer and the four-step LTX should keep up together, with little to spare. That pair has not run on a pod.

## The picture

- Scene and cast carry over the seams on both LTX models; "the lights go out" shows on the four-step one. It drew Mara
  as a man on the first pod and as a woman on the second.
- FastWan drifts to harsh colours within a minute, as before.
- The writer repeats itself: FastWan's segments 5 and 6, and 10 and 12, have the same summary. With nothing queued a
  repeated beat is no longer asked for again (fastvideo-rs ADR-0026, decision 6): that is the price of no gaps.
