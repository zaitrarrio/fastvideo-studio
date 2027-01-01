# Live, segments and story after the fixes (2026-12-30)

One RTX PRO 6000 Blackwell Server Edition (RunPod secure, US-PA-1, $2.69/h, no network volume, weights from
R2), worker image `sha-55ebb3a` (this branch's first commit; fv-serve `cuda-sha-d110d88`). About 14 minutes.
Driver, power limit and clocks were not recorded: the times below are not benchmark numbers.
Streams published over WHIP to throwaway Cloudflare live inputs, deleted after the run. Playback was not
watched over WHEP: "publishing" and the pacer's counters are fv-serve's own status.

| test | result |
| --- | --- |
| live, `ltx25-distill-sol`, asked 832×480, opening prompt only | went out at 832×512, first frame 11.1 s, publishing. One 5 s clip, then nothing more was built: the last picture holds |
| live, the same, three clips enqueued, `continuity: anchor_last_frame` | 4 clips of 4 played, playout ran dry 3 times (`starved`) |
| live, `fastwan22-ti2v-5b-taehv`, 832×480, five clips enqueued, anchored | first frame 2.5 s, 6 clips (30.25 s) with no `starved` event |
| segments, `ltx25-distill-sol`, 3 × 5 s | 18.2 / 11.5 / 11.2 s; `anchor_diff` 3.7 and 6.2 of 255; the picture carries on (frames looked at) |
| story, `ltx25-distill-sol`, stopped in segment 6 | 7 answers of 7 from the LLM, no fallback; a finished clip every 20–28 s for 5 s of film; the character holds (frames looked at); the beat of segment 5 came back in segment 6 |

The repeated beat is why the retry was changed after this image (it no longer shows the model the old text and
gives it a turn to take). That version ran only against llama-server on a CPU (Qwen3-VL-4B Q4_K_M, not the
pod's Q8): 12 segments, none failed, 11 with a beat of their own; segment 11 was still flagged as close to
segment 10 after both retries. The first version, on the same model, had repeated itself in segments 5 and 6.
