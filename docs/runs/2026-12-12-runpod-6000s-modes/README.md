# Segments, stories and live streams on every model, RunPod RTX PRO 6000 (2026-12-12)

After the one-shot run (`../2026-12-12-runpod-6000s-every-model`), this run tried the three
multi-clip modes on every model that should support them:

- **segments**: three chained clips over `POST /segments`.
- **story**: a director story of three segments through `/story`, with the writers' room
  expanding each beat and one direction sent while it ran.
- **stream**: a live Cloudflare stream over `/streams`, which passed once it had published for
  20 s with no `output_error`.

The H3 engine has no live streams, so its models ran only segments and stories. Twenty models in
all. **Every supported mode passed.** The four models that fv-serve cannot chain refused segments
and stories, and studio PR #21 stops the page from offering them. One `wan22-ti2v-5b` stream
failed, then passed when run again.

Box: pod `t7n3rgzkcgkpta`.
- RunPod RTX PRO 6000 Blackwell Server Edition, EU-RO-1, $2.69/h, with the EU volume.
- `studio-worker serve` on `sha-abab87a`, the image the one-shot run ended on.
- Up from 03:55 to about 06:15 UTC.

Driven over the pod's HTTP API, one model at a time and one warm-up per model, so each model's
weights loaded once for all its modes. Every request used the prompt "a red fox trots through
fresh snow in a birch forest at dawn…" with seed 7, at 480p and 16:9.

The clips are in a private claude.ai gallery and were not committed. They are 184 clips in all:
the 85 one-shot jobs, 48 segments and 54 story parts, each checked with ffprobe.

## Results

The columns:
- **segments s**: from the first POST until all three segments had succeeded.
- **story parts ready**: seconds after `stream.started` at which each `segment.ready` arrived.
- **stream published**: seconds until the stream reached `streaming` / `publishing`.

Every time includes the first clip's staging, so none of them is a speed measurement.

| model | engine | segments s (continuity) | story parts ready, s | stream published, s |
|---|---|---:|---|---:|
| `h3-plug4` | h3 | 178.9 | 18.0 / 38.2 / 60.7 | no streams on h3 |
| `h3-turbo4` | h3 | 321.3 (none, then last frame) | 62.9 / 129.4 / 197.6 | no streams on h3 |
| `h3-turbo8` | h3 | 320.5 | 69.3 / 142.5 / 216.3 | no streams on h3 |
| `h3` | h3 | 254.8 | 51.3 / 109.9 / 170.8 | no streams on h3 |
| `h3-cfg` | h3 | 369.3 | 232.8 / 343.4 / 453.2 (second try) | no streams on h3 |
| `fasth3-4step-vsa` | fastvideo | 94.9 (text, then anchor) | 28.5 / 47.7 / 65.5 | 108.5 (second try) |
| `fasth3-4step-vsa-480p-taeh3` | fastvideo | 33.7 | 24.1 / 39.3 / 52.5 | 8.4 |
| `sol-h3` | fastvideo | 39.1 | 25.2 / 40.3 / 54.4 | 28.8 |
| `h3-lightx2v-turbo` | fastvideo | 40.0 | 26.1 / 42.7 / 59.0 | 38.5 |
| `ltx25-distill-sol` | fastvideo | 99.1 | 27.9 / 46.5 / 63.3 | 23.3 |
| `ltx25-distill-dense` | fastvideo | 29.2 | 27.3 / 46.1 / 64.5 | 26.1 |
| `ltx25-distill-sol-nvfp4-taehv` | fastvideo | 39.5 | 51.3 / 71.6 / 91.3 | 23.0 |
| `fastwan22-ti2v-5b` | fastvideo | 21.8 | 8.4 / 19.1 / 29.6 | 13.4 |
| `fastwan22-ti2v-5b-taehv` | fastvideo | 15.8 | 6.5 / 13.8 / 21.5 | 5.6 |
| `wan22-ti2v-5b` | fastvideo | 139.1 | 47.5 / 95.9 / 144.4 | failed, then 156.4 on a manual retry |
| `sfwan21-1.3b` | fastvideo | 18.2 (native) | 8.3 / 17.9 / 29.5 | 3.1 |
| `fasth3-trim-nvfp4` | fastvideo | 400, refused | refused | 33.7 |
| `fasth3-v2-nvfp4` | fastvideo | 400, refused | refused | 33.9 |
| `wan14b-plug-4step` | fastvideo | 400, refused | refused | 23.3 |
| `fastwan21-1.3b` | fastvideo | 400, refused | refused | 5.4 |

How the segments are chained:
- **H3**: 5 s segments, each starting from the last frame of the one before.
- **fastvideo**: 4 s segments. The first is text-to-video and the rest are anchored on the
  previous clip by image-to-video.
- **SF-Wan**: chains natively, as a causal model.

Every story had three beats, all three expanded by the LLM, and its one direction accepted.

## What it found

- **Four models cannot chain.**
  - Which: `fasth3-trim-nvfp4`, `fasth3-v2-nvfp4`, `wan14b-plug-4step` and `fastwan21-1.3b`.
  - Segments failed with a 400, and the story with "`<model>` can neither stream causally nor
    build image-anchored clips".
  - Cause: fv-serve's `SegPath::of` (fastvideo-rs `crates/fastvideo-serve/src/segments.rs`)
    accepts a segment only from a causal model or from a clip model with an image-to-video task.
    None of these four is either.
  - Their live streams played.
  - The page offered them for segments and stories anyway, which is fixed in PR #21.
- **`wan22-ti2v-5b`'s first stream failed.**
  - Its first clip, 1248×704×121, takes about 154 s.
  - The WHIP offer went out at 153.6 s and Cloudflare answered `409 Conflict: Live broadcast not
    started yet`. fv-serve does not retry a WHIP answer other than 201, so the stream closed at
    178.8 s.
  - The retry from the driver failed the same way. A manual retry published at 156.4 s.
  - fv-serve creates the live input when the stream starts but sends the offer only after the
    first frame. The guess is that Cloudflare sometimes refuses an offer on a live input that has
    sat unused that long.
  - Not fixed. The likely fix is a WHIP retry in fv-serve (fastvideo-rs
    `crates/fastvideo-webrtc/src/whip.rs`).
- **The first stream of the run**, on `fasth3-4step-vsa`, ended at 75.6 s on a driver bug: the
  driver asked about the stream after the worker had already forgotten it and got a 404. The retry
  took 105.8 s to start publishing, while later streams took 3 to 39 s.
  `records/streams/fasth3-4step-vsa.json` is the retry.
- **A warm-up can kill a story that is still running.**
  - The `h3-cfg` story POST lost its connection (`ECONNRESET`), but the pod had created the story.
  - The driver moved on, and the next model's `/warm` loaded into the same H3 sidecar. That ended
    the story's engine: "h3 sidecar exited … while loading".
  - The story's LLM calls then failed with "Unexpected EOF" and fell back to the plain beats.
  - The story is kept as `records/stories/h3-cfg-collided.json`. A clean retry passed 3/3 in
    456.1 s.
  - Nothing refuses a warm-up while a story or segment session is using the engine. That is a
    possible product fix, not made here.

## Records

`records/` holds the driver's records, with every URL replaced by `<url>`, the Cloudflare live
input IDs by `<id>` and the steering codes by `<code>`:

- `modes.jsonl`: one line per warm-up and mode, with its wall time and error.
- `segments/<model>.json`: each segment's request and final state.
- `stories/<model>.json`: the story request, its final state and every event. `h3-plug4-first`
  is an earlier story run on the same model.
- `streams/<model>.json`: the create response, the state changes with their times, and the last
  status. `wan22-ti2v-5b-retry*.json` is the manual retry.

`modes.jsonl` shows "expanded by None" for every story. That was a bug in the driver, which read
`by` from the wrong level of the event. The events themselves say `"by": "llm"`.
