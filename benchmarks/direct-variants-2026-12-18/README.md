# Direct FastVideo benchmarks · December 18, 2026 Central

**37 of 44 registered variants returned a validated video.** 32 have both first and repeat measurements. 32 pairs have identical native MP4 SHA-256 hashes. The remaining entries and any partial measurements are listed below. No standalone engine was substituted for a fastvideo-rs variant.

[API reference](api.md) · [Raw measurements](measurements.csv) · [Serverless investigation](serverless.md) · [Matched GPU logs](serverless-control.json)

![Warm latency sorted by request time](warm-latency.svg)

## How to read these results

One RTX PRO 6000 Blackwell Workstation Edition (96 GB, driver 595.112.07, EU-RO-1). One process per variant. The first nine successful variants ran fv-serve 0.1.87 from the deployed Studio image. The extended run used 0.1.111, git af01917, extracted from the fastvideo-rs CUDA image at digest sha256:475606da79e09aadd52e50dd8b3fa43eb8986d782220759e664b78e56bd291d7. The direct path bypasses the public MCP network, Studio, and RunPod queue. These are individual measurements under no deliberate concurrent inference, not service guarantees or quality scores.

- Load is engine model residency time. Cache state varied across network volume, RAM and temporary local disk. The process was restarted between models. This does not measure provisioning or a fresh GPU boot.
- First starts after model readiness. Warm repeats the prompt on the same process with model and text caches available. For long runs the harness prioritized breadth and skipped some repeats. No imputed measurements.
- Five seconds refers to delivered output. Native frames are on each model’s temporal grid. Most outputs are 832×480. Check the CSV for task, canvas and frame count. Warm cost estimates one busy request at $2.79/h, excluding fixed load, external network, idle, disk and storage. 
- Matched FastWan Serverless denoising was 2.449 s vs 1.665 s on the first pod request and 1.593 s on the repeat. Original 19.429 s historical warm denoising remains unexplained. The fresh Serverless sample included loading. See the separate investigation before inferring a general speedup.
- The LTX audio-guided call used /v1/audio-to-video and its own media-driven timing, without an explicit seed or stage headers. The first request includes deferred setup. Other direct calls used /v1/videos/sync.
- The private Maximal R2 bucket fv-sync-bench-dec18 contains trimmed MP4s named in the CSV and serverless-first.mp4. The gallery capability was delivered privately. The CSV omits bearer links. Every listed object was downloaded again and its SHA-256 compared to local bytes.

## Measurements

Variant | Task | fv-serve | Load s | First s | Warm s | Warm denoise s | Warm USD
---|---|---|---:|---:|---:|---:|---:
fastwan22-ti2v-5b-taehv | t2v | 0.1.87 | 83.54 | 2.55 | 2.02 | 1.59 | 0.00156
fastwan-qad-1.3b-sa2 | t2v | 0.1.111 | 29.84 | 2.85 | 2.49 | 1.91 | 0.00193
fastwan-qad-1.3b | t2v | 0.1.111 | 20.81 | 2.98 | 2.55 | 2.09 | 0.00198
fastwan-qad-fp8-1.3b | t2v | 0.1.111 | 31.64 | 3.01 | 2.59 | 2.13 | 0.00201
fastwan21-1.3b-taehv | t2v | 0.1.111 | 21.31 | 3.54 | 3.12 | 2.66 | 0.00242
ltx25-distill-sol-nvfp4-taehv | t2v | 0.1.87 | 10.30 | 6.84 | 3.87 | 2.98 | 0.00300
sfwan21-1.3b | t2v | 0.1.87 | 25.56 | 5.10 | 4.50 | 3.84 | 0.00349
fastwan22-ti2v-5b | t2v | 0.1.111 | 91.26 | 5.62 | 4.74 | 1.61 | 0.00368
fastwan21-1.3b | t2v | 0.1.87 | 21.52 | 5.39 | 4.78 | 1.85 | 0.00370
ltx25-distill-sol | t2v | 0.1.87 | 10.11 | 9.41 | 5.15 | 3.78 | 0.00399
ltx25-distill-dense | t2v | 0.1.87 | 14.77 | 8.12 | 5.31 | 3.91 | 0.00412
fasth3-4step-vsa-nvfp4-taeh3 | t2v | 0.1.111 | 10.24 | 6.19 | 6.21 | 5.28 | 0.00481
fasth3-4step-vsa-480p-taeh3 | t2v | 0.1.87 | 26.33 | 7.93 | 7.63 | 6.81 | 0.00591
fasth3-4step-vsa-nvfp4 | t2v | 0.1.111 | 11.39 | 7.64 | 7.65 | 5.24 | 0.00593
fasth3-4step-vsa-taeh3 | t2v | 0.1.111 | 4.96 | 8.05 | 7.97 | 7.06 | 0.00618
sol-h3 | t2v | 0.1.87 | 54.12 | 9.52 | 9.26 | 6.63 | 0.00717
fasth3-4step-vsa | t2v | 0.1.87 | 60.32 | 9.62 | 9.50 | 6.81 | 0.00737
ltx25-distill-inplace | t2v | 0.1.111 | 90.94 | 11.92 | 9.53 | 7.82 | 0.00739
fasth3-trim-nvfp4-fast | t2v | 0.1.111 | 10.19 | 10.02 | 9.98 | 7.75 | 0.00773
h3-lightx2v-turbo | t2v | 0.1.111 | 27.11 | 11.19 | 11.20 | 8.40 | 0.00868
h3-lightx2v-turbo-v01 | t2v | 0.1.111 | 26.86 | 11.25 | 11.29 | 8.46 | 0.00875
fasth3-trim-nvfp4 | t2v | 0.1.111 | 12.71 | 11.40 | 11.40 | 9.20 | 0.00884
fasth3-v2-nvfp4-taeh3 | t2v | 0.1.111 | 10.24 | 11.97 | 11.98 | 11.10 | 0.00928
h3-plug-4step | t2v | 0.1.111 | 15.53 | 12.23 | 12.30 | 9.49 | 0.00953
h3-ref2v-turbo | ref2v | 0.1.111 | 17.40 | 12.83 | 12.84 | 9.10 | 0.00995
fasth3-v2-nvfp4 | t2v | 0.1.111 | 10.59 | 13.23 | 13.30 | 10.89 | 0.01031
fasth3-trim-8step | t2v | 0.1.111 | 12.44 | 15.05 | 15.09 | 12.84 | 0.01170
h3-larry-turbo | t2v | 0.1.111 | 22.23 | 15.47 | 15.56 | 12.73 | 0.01206
pika-h3-flex | t2v | 0.1.111 | 12.96 | 17.16 | 17.29 | 14.43 | 0.01340
fasth3-8step-dense | t2v | 0.1.111 | 161.63 | 20.60 | 20.85 | 18.03 | 0.01616
wan14b-plug-4step | t2v | 0.1.111 | 170.96 | 22.07 | 22.01 | 20.34 | 0.01706
vdn-h3-8step | t2v | 0.1.111 | 45.25 | 29.14 | 29.51 | 26.66 | 0.02287
vdn-h3 | t2v | 0.1.111 | 34.04 | 171.17 | — | — | —
fasth3-omni-8step | ref2v | 0.1.111 | 11.53 | 89.00 | — | — | —
fasth3-omni-8step-taeh3 | ref2v | 0.1.111 | 8.63 | 87.65 | — | — | —
pika-h3-flex-ref2va | ref2v | 0.1.111 | 13.02 | 70.87 | — | — | —
ltx25-a2v-guided | a2v | 0.1.111 | 0.62 | 81.41 | — | — | —

## Coverage limits

Variant | Status
---|---
h3-plug-cfg | Not reached before the budget cutoff.
vdn-h3 | First only. Repeat omitted to preserve budget.
h3-ref2v-max | Stopped early. At 5.7 s per step the remaining 47 steps required about 268 s with only 212 s before the hard stop.
fasth3-omni-8step | First only. Repeat omitted to preserve budget.
fasth3-omni-8step-taeh3 | First only. Repeat omitted to preserve budget.
pika-h3-flex-ref2va | First only. Repeat omitted to preserve budget.
h3-regen-2k | Requires a draft video and native regeneration workflow. The direct sync protocol does not accept the regeneration task.
ltx25-ref2v | HTTP 400. A single image_reference was normalized as image-to-video and rejected. This does not establish that every adapter fails.
ltx25-a2v-guided | First only. Repeat omitted to preserve budget.
wan22-ti2v-5b | Not reached before the budget cutoff.
longlive-1.3b | Excluded under prior noncommercial weight restriction.
history-forcing-1.3b | Excluded under prior missing-license restriction.

The initial attempt at fastwan22-ti2v-5b encountered a loopback port still in use. The trim NVFP4 alias initially pointed to the wrong weight tree. Both were corrected and rerun. Only successful verified measurements are in the CSV.

## Cost accounting

Estimated additional RunPod compute was $2.29. The pod ran approximately 45 minutes at $2.79/hour ($2.10). The two Serverless attempts ran for 116.753 and 67.447 s at the earlier $3.69/hour estimate ($0.19 combined). RunPod confirmed the pod was stopped. A request to delete the temporary pod was declined by automatic review, which preferred Stop to preserve its container disk. A proposed trial reorder was also declined under the budget guard. No replacement pod was started.

Estimated cumulative spend is $18.83. This uses $16.33 of Studio endpoint charges across Dec 17–18 UTC, $0.21 estimated for the previous short resident pod and $2.29 for this run. This is a conservative baseline for those two endpoint days, which include other Studio work. It excludes unrelated Dec 19 UTC activity outside the benchmark window. Billing reports lag and showed no posted charges yet for either benchmark pod. Storage, startup, idle and final invoice adjustments remain unverified. The $20 cap was not used as a target for additional work.
