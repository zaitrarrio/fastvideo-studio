# Serverless denoising investigation

The original FastWan 2.2 5B TAEHV warm request reported **19.429 s denoising** within **23.380 s** of client wall time. A fresh Serverless worker completed the same denoising workload in **2.449 s**. This is a worker-specific comparison with only one successful new Serverless sample. A platform-wide multiplier cannot be inferred.

## What the controls establish

| Measurement | Serverless first | Pod first | Pod warm |
|---|---:|---:|---:|
| Model residency (s) | 110.627 | 83.539 | already resident |
| DMD step 1 (ms) | 865 | 608 | 525 |
| DMD step 2 (ms) | 785 | 523 | 532 |
| DMD step 3 (ms) | 796 | 531 | 533 |
| Engine denoise (s) | 2.449 | 1.665 | 1.593 |
| TAEHV decode kernel (ms) | 87 | 68 | 51 |
| Engine generation log (ms) | 3340 | 2471 | 1938 |

The Serverless and pod first requests returned **byte-identical native MP4s**. Their SHA-256 is `bdea201077c3416fad32ac40316caab8aa9f7097aa94a862b658c94964a25b20`. Both logged 832×480, 121 frames, the same latent shape, three DMD steps, SM 120 Cubin, BF16 GEMM, dense attention, CUDA residency and NVFP4 off. The GPU model, EU-RO-1 region, driver 595.112.07 and Studio image sha-48a270a matched. Physical hosts were different. The pod reported a 600 W limit. No matched Serverless power reading was available.

The three Serverless steps together took 784 ms longer than the pod’s first denoise pass. HTTP status polling happens outside those step timers. On the same pod, the [earlier controlled API test](../direct-sync-2026-12-18/README.md) measured a 0.972 s difference in mean client wall time and less than a millisecond difference in mean denoising. This separates polling delay from compute time.

## Why the old result remains unresolved

- [Earlier measurements](../five-second-2026-12-17/jobs.csv) record 19.509 s first and 19.429 s warm on the same worker with no repeat load. Queue delay on the repeat was 0.136 s. Neither model load nor external queue time accounts for the old denoising figure.
- During that batch RunPod worker metrics show one running worker and zero flagged as throttled. These counts cannot establish GPU frequency, thermal limits or competing work on the physical host.
- The new matched first request spent 2.694 s waiting and 116.753 s in RunPod execution, including 110.627 s model load. Its follow-up moved to a Server Edition worker and exceeded its 65-second execution timeout. It is excluded from warm comparisons. A further retry was blocked by automatic budget review.
- Clocks, power limits, thermal throttling, host contention and exact previous hardware remain unverified. No production routing or configuration was changed. Capture per-step GPU clocks, utilization, power draw and cap, throttle reasons, worker ID, image digest, resolved recipe and driver on future worker launches. Match worker ID and require zero repeat load before labeling a sample warm.

[Raw control evidence](serverless-control.json) · [API calls](api.md)
