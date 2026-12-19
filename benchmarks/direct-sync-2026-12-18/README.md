# Resident FastWan 2.2 5B draft · December 18, 2026 (Central)

**2.057 s mean synchronous vs 3.029 s with native jobs polled once a second.** The two APIs returned identical MP4 bytes within each of ten paired prompts. These are localhost measurements. No public network, RunPod queue, Studio adapter or MCP round trip is included.

[All 27 measurements and SHA-256 hashes](measurements.csv) · [Replay script](compare.sh) · [Previous Serverless results](../five-second-2026-12-17/jobs.csv)

## Controlled comparison

One NVIDIA RTX PRO 6000 Blackwell Workstation Edition, 96 GB, Secure Cloud EU-RO-1, image ghcr.io/zaitrarrio/fastvideo-studio-worker:sha-48a270a. The embedded fastvideo-rs fv-serve ran on loopback with the packaged config reduced to one resident model, fastwan22-ti2v-5b-taehv, and FV_WEIGHTS pointing to the mounted weights directory. Recipe fastwan22-ti2v-5b-dmd3-taehv, 3 DMD steps, seed 7, 832×480, 121 frames at 24 fps. Model loading took 93.719 s after engine startup. HTTP was reachable before readiness and returned 503 during loading.

First, the original red sailboat prompt ran four sync requests then three jobs. The first post-load call took 2.590 s with 505 ms of text processing. The next three sync calls averaged 2.033 s. The seven red outputs matched. For the main comparison the sailboat color varied across ten prompts, alternating which API ran first. Requests were sequential. Every output was probed at 5.041667 s. One red sample was trimmed and checked at 120 frames and 5.000 s. Trimming is outside the latency measurement. MP4s were ephemeral. Run bash compare.sh against an already ready, trusted local instance with Bash 5, GNU utilities and ffprobe to retain paired samples. The consolidated replay script was syntax checked. The run used its component scripts.

| Mean in milliseconds | Synchronous | Native jobs |
|---|---:|---:|
| Request to MP4 saved | 2057.4 | 3029.2 |
| Server queue | unavailable | 0.25 |
| Server run | unavailable | 2052.7 |
| Text | 7.3 | 6.6 |
| Denoising | 1629.5 | 1630.1 |
| Video decode | 306.1 | 305.5 |
| Encode | 77.0 | 77.6 |
| Local delivery | 2.2 | 7.4 |
| Submit and polling overhead | — | 968.9 |

Stage numbers are reported by the engine. Sync delivery starts after response headers, jobs delivery starts when the successful poll returns. Poll overhead is elapsed time to observed success minus server queue and run time. A one-second interval can add almost zero or almost a full second depending on when generation finishes. Sync ranged from 2.015 to 2.090 s. The native scheduler is shared, but sync exposes no separate queue metric. This unloaded test does not measure contention.

The earlier Serverless warm request took 23.380 s with 19.429 s of reported denoising. The new paired test isolates about 0.972 s of API latency. The larger difference in denoising remains unexplained. Exact worker GPU, contention and effective execution settings were not captured together for that earlier job. Do not extrapolate to other variants or use 2.057 s as a hosted SLA.

At $2.79 per GPU hour, warm sync wall time costs about $0.00159 per clip under continuous use. The single temporary pod was deleted after roughly four minutes (about $0.20 estimated compute including setup). Billing had not posted at report time. No production route changed.
