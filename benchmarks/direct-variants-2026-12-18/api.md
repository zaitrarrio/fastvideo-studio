# FastVideo benchmark API reference

This run uses one private GPU pod for direct generation and the existing Studio endpoint for a Serverless control. No public MCP endpoint is in the timed path. Never publish the pod’s unauthenticated loopback listener. Use a server-side RunPod credential for queue calls and keep signed object URLs out of logs.

## Direct synchronous generation

| Method and URL | Role | Result |
|---|---|---|
| POST http://127.0.0.1:8000/v1/videos/sync | Direct fv-serve, one resident variant, JSON body | MP4 body with request and timing headers, or JSON error |
| POST http://127.0.0.1:8000/v1/audio-to-video | LTX-specific synchronous adapter for the audio-guided case | MP4 if supported by the image and model, otherwise record the error |
| POST http://127.0.0.1:8000/fv/v1/jobs | Native job control from the preceding resident comparison | JSON job ID |
| GET http://127.0.0.1:8000/fv/v1/jobs/{id} | Native control status, one-second polling | Status, metrics and output.url on success |
| GET output.url | Local artifact retrieval for a completed native job | MP4 |

The direct pod has no exposed ports. The benchmark launches fv-serve with a single resident model. Wait for the process’s FV-SERVE READY log and verify the selected model. A listening socket can still return HTTP 503 while loading. This setup uses one fresh process per variant, then reuses it for repeats. The local sync handler uses an internal scheduler. Its HTTP client never polls.

### Text-to-video example

```bash
curl --fail-with-body -sS --max-time 330 \
  -D headers.txt -o native.mp4 \
  -H 'Content-Type: application/json' \
  http://127.0.0.1:8000/v1/videos/sync \
  -d '{"model":"fastwan22-ti2v-5b-taehv","prompt":"A small red sailboat glides across a turquoise mountain lake at sunrise, gentle ripples spreading behind it, mist over the water, smooth cinematic tracking shot.","width":832,"height":480,"num_frames":121,"fps":24,"seed":7}'
```

H3 uses 124 frames at 24 fps. Wan 2.1 uses 81 at 16 fps. Wan 2.2 and LTX use 121 at 24 fps. Most requests use 832×480. LTX reference uses 1280×720. For H3 reference requests add `"task":"ref2va"` and `"image_reference":[{"image_url":"data:image/jpeg;base64,…"}]`. The reference comes from [paired-sailboat.b64](../paired-sailboat.b64). LTX rejects explicit H3 task names. Adapter-specific attempts are recorded separately from successful measurements.

The LTX audio-to-video test uses a 5.05-second 330 Hz modulated WAV. Its request uses `model` = `ltx-2-5-pro`, `audio_uri` as a data URI, `resolution` = `1280x720`, `fps` = 24 and the same prompt. The LTX adapter infers length from audio.

### Timing fields

- Engine load comes from the model resident log. Weight caches differ, so this is not a full cold GPU boot.
- First and warm wall times start at the local request and end after reading the native MP4 body. The repeat shares the same process, model, seed and prompt.
- X-Stage-Durations is a JSON map of seconds. Read denoise, text, video_decode, audio_decode and encode where available. Missing fields are unknown. X-Inference-Time-S can describe denoising alone. X-FV-Recipe identifies the resolved recipe.
- ffprobe validates native dimensions, frames and duration. ffmpeg trims to 5.000 seconds, retaining audio where present. Validation, trimming, R2 upload and remote download are outside local timing. SHA-256 is recorded separately for native and delivered bytes.

## RunPod Serverless control

Base URL `https://api.runpod.ai/v2/wusgagr2t5am6d`. Use `Authorization: Bearer $RUNPOD_API_KEY` server-side.

| Method and path | Use |
|---|---|
| GET /health | Queue depth and worker counts |
| POST /run | Submit the JSON below |
| GET /status/{job_id} | Poll until terminal and read executionTime and delayTime in milliseconds, workerId, output.worker, output.timings and output.video_url |
| POST /cancel/{job_id} | Deadline cleanup in the earlier queue benchmark |
| GET output.video_url | Fetch the signed Studio R2 object before expiry |

```json
{
  "input": {
    "op": "generate",
    "engine": "fastvideo",
    "model": "fastwan22-ti2v-5b-taehv",
    "task": "t2v",
    "prompt": "A small red sailboat glides across a turquoise mountain lake at sunrise, gentle ripples spreading behind it, mist over the water, smooth cinematic tracking shot.",
    "width": 832,
    "height": 480,
    "frames": 121,
    "seed": 7
  },
  "policy": {
    "executionTimeout": 215000,
    "ttl": 240000
  }
}
```

The Studio Rust worker sends POST /fv/v1/jobs on 127.0.0.1:8010, polls GET /fv/v1/jobs/{id}, fetches the result and writes to R2. The inner body uses size = 832x480 and num_frames = 121. RunPod /runsync would still invoke that worker and its inner polling loop. Only compare a warm pair if the worker ID matches and repeat load is zero.

## Benchmark media on Maximal

Base URL https://fv-sync-clips-dec18.maximalize.workers.dev. Private bucket `fv-sync-bench-dec18`. Read links are bearer capabilities. Anyone with a link can view benchmark media through the expiry. The gallery and object names contain no RunPod credentials.

| Method and path | Scope |
|---|---|
| PUT /upload/{variant}-{first or warm}.mp4 | Temporary benchmark uploader with a separate bearer token and X-Sha256 checksum. Disabled after collection |
| GET /{view-token}/index.html | Clip gallery and per-variant timings |
| GET or HEAD /{view-token}/{variant}-{first or warm}.mp4 | MP4 playback and download, including byte ranges |
| GET /{view-token}/serverless-first.mp4 | Matched Serverless control |

The collector verifies the delivered bytes by downloading each object and comparing SHA-256. The read capability expires 2027-01-18 04:00 UTC. R2 objects remain private after expiration.

[Studio adapter](../../worker-rs/src/engines/fastvideo.rs) · [Original queue harness](../five.mjs) · [Prior resident control](../direct-sync-2026-12-18/compare.sh)
