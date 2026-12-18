# Five-second FastVideo measurements · 17 Dec 2026

56 RunPod submissions across 32 of 45 Studio catalog entries yielded 47 validated clips and 23 complete pairs. Of those pairs, 15 ran through fastvideo-rs, six through h3-rs and two through fastwan-rs. This measures the deployed Studio worker snapshot. It does not establish coverage of every upstream Rust registry entry.

![First and warm wall time](latency.svg)

## Method

RunPod Serverless BLACKWELL_96, RTX PRO 6000 96 GB pool, FlashBoot, zero to one worker, five-second idle timeout. GitHub Actions submitted directly to the queue. The fastvideo-rs adapter polls the native fv-serve job API. Timings exclude the public MCP gateway and media download. Wall seconds include queueing and status polling. Execution estimates use $3.69 per GPU hour. All attempts including failures total $11.73 estimated execution, about $13.92 with earlier tests. Final billing is unverified and can include startup, idle and storage.

Fixed sailboat prompt and seed 7 with task-specific inputs. Native frame grids vary. Outputs were trimmed to five seconds and checked with ffprobe and SHA-256. A warm pair requires two valid outputs, the same worker and zero reported model load on repeat. Sixteen first requests reported positive load. Seven reported zero. No forced fresh GPU boots. One pair per variant cannot establish typical latency, tail latency or visual quality. Compare like inputs and resolutions.

[Job metrics and hashes](jobs.csv) · [Initial batches](https://github.com/zaitrarrio/fastvideo-studio/actions/runs/50216296284) · [Final batch](https://github.com/zaitrarrio/fastvideo-studio/actions/runs/50241477202). Batch links require repository access and expire with Actions artifact retention.

## Verified pairs

Variant | Engine | Task | Size | First s | First load s | Warm s | Speedup | First USD | Warm USD | Batch
---|---|---|---|---:|---:|---:|---:|---:|---:|---:
ltx25-ref2v | fastvideo-rs | ref2v | 1280×720 | 277.358 | 141.201 | 19.526 | 14.20× | 0.2768 | 0.0191 | [6](https://github.com/zaitrarrio/fastvideo-studio/actions/runs/50216296284/artifacts/17194846804)
fastwan22-ti2v-5b-taehv | fastvideo-rs | t2v | 832×480 | 137.976 | 110.153 | 23.38 | 5.90× | 0.1370 | 0.0230 | [7](https://github.com/zaitrarrio/fastvideo-studio/actions/runs/50216296284/artifacts/17194528865)
fastwan-1.3b | fastwan-rs | t2v | 832×480 | 127.379 | 16.517 | 28.212 | 4.52× | 0.1287 | 0.0275 | [2](https://github.com/zaitrarrio/fastvideo-studio/actions/runs/50216296284/artifacts/17193260450)
ltx25-a2v-guided | fastvideo-rs | a2v | 832×480 | 230.499 | 0 | 39.925 | 5.77× | 0.2336 | 0.0399 | [6](https://github.com/zaitrarrio/fastvideo-studio/actions/runs/50216296284/artifacts/17194846804)
ltx25-distill-sol-nvfp4-taehv | fastvideo-rs | t2v | 832×480 | 175.054 | 126.695 | 44.662 | 3.92× | 0.1761 | 0.0436 | [0](https://github.com/zaitrarrio/fastvideo-studio/actions/runs/50216296284/artifacts/17192295987)
fastwan21-1.3b | fastvideo-rs | t2v | 832×480 | 82.026 | 31.046 | 46.798 | 1.75× | 0.0812 | 0.0476 | [2](https://github.com/zaitrarrio/fastvideo-studio/actions/runs/50216296284/artifacts/17193260450)
ltx25-distill-sol | fastvideo-rs | t2v | 832×480 | 186.833 | 0 | 52.842 | 3.54× | 0.1892 | 0.0527 | [1](https://github.com/zaitrarrio/fastvideo-studio/actions/runs/50216296284/artifacts/17192746554)
sfwan21-1.3b | fastvideo-rs | t2v | 832×480 | 171.126 | 113.139 | 53.947 | 3.17× | 0.1724 | 0.0548 | [1](https://github.com/zaitrarrio/fastvideo-studio/actions/runs/50216296284/artifacts/17192746554)
self-forcing-1.3b | fastwan-rs | long | 832×480 | 147.9 | 0 | 58.072 | 2.55× | 0.1503 | 0.0590 | [11](https://github.com/zaitrarrio/fastvideo-studio/actions/runs/50216296284/artifacts/17198037659)
ltx25-distill-dense | fastvideo-rs | t2v | 832×480 | 73.468 | 9.554 | 59.061 | 1.24× | 0.0725 | 0.0599 | [0](https://github.com/zaitrarrio/fastvideo-studio/actions/runs/50216296284/artifacts/17192295987)
fasth3-4step-vsa-480p-taeh3 | fastvideo-rs | t2v | 832×480 | 244.951 | 167.234 | 73.194 | 3.35× | 0.2486 | 0.0743 | [8](https://github.com/zaitrarrio/fastvideo-studio/actions/runs/50216296284/artifacts/17195159450)
fastwan22-ti2v-5b | fastvideo-rs | t2v | 832×480 | 108.988 | 0 | 73.918 | 1.47× | 0.1093 | 0.0753 | [7](https://github.com/zaitrarrio/fastvideo-studio/actions/runs/50216296284/artifacts/17194528865)
fasth3-v1 | h3-rs | t2v | 832×480 | 299.743 | 130.169 | 94.087 | 3.19× | 0.3064 | 0.0957 | [4](https://github.com/zaitrarrio/fastvideo-studio/actions/runs/50216296284/artifacts/17192554099)
fasth3-4step-vsa | fastvideo-rs | t2v | 832×480 | 290.98 | 0 | 94.482 | 3.08× | 0.2959 | 0.0959 | [8](https://github.com/zaitrarrio/fastvideo-studio/actions/runs/50216296284/artifacts/17195159450)
sol-h3 | fastvideo-rs | t2v | 832×480 | 284.268 | 0 | 95.757 | 2.97× | 0.2887 | 0.0968 | [9](https://github.com/zaitrarrio/fastvideo-studio/actions/runs/50216296284/artifacts/17195783177)
fasth3-trim-nvfp4 | fastvideo-rs | t2v | 832×480 | 190.316 | 0 | 112.121 | 1.70× | 0.1944 | 0.1143 | [20](https://github.com/zaitrarrio/fastvideo-studio/actions/runs/50241477202/artifacts/17203765132)
h3-plug4 | h3-rs | t2v | 832×480 | 252.749 | 124.183 | 113.83 | 2.22× | 0.2519 | 0.1155 | [5](https://github.com/zaitrarrio/fastvideo-studio/actions/runs/50216296284/artifacts/17194251474)
h3-lightx2v-turbo | fastvideo-rs | t2v | 832×480 | 449.872 | 328.929 | 117.103 | 3.84× | 0.4578 | 0.1194 | [20](https://github.com/zaitrarrio/fastvideo-studio/actions/runs/50241477202/artifacts/17203765132)
h3-turbo4 | h3-rs | t2v | 832×480 | 356.16 | 125.695 | 157.344 | 2.26× | 0.3626 | 0.1603 | [9](https://github.com/zaitrarrio/fastvideo-studio/actions/runs/50216296284/artifacts/17195783177)
fasth3-v2 | h3-rs | t2v | 832×480 | 288.222 | 44.046 | 158.205 | 1.82× | 0.2924 | 0.1616 | [5](https://github.com/zaitrarrio/fastvideo-studio/actions/runs/50216296284/artifacts/17194251474)
fasth3-trim | h3-rs | t2v | 832×480 | 270.334 | 34.036 | 203.21 | 1.33× | 0.2663 | 0.2078 | [10](https://github.com/zaitrarrio/fastvideo-studio/actions/runs/50216296284/artifacts/17197511382)
h3-turbo8 | h3-rs | t2v | 832×480 | 366.972 | 111.649 | 240.405 | 1.53× | 0.3737 | 0.2460 | [10](https://github.com/zaitrarrio/fastvideo-studio/actions/runs/50216296284/artifacts/17197511382)
wan14b-plug-4step | fastvideo-rs | t2v | 832×480 | 679.88 | 424.17 | 254.016 | 2.68× | 0.6950 | 0.2589 | [12](https://github.com/zaitrarrio/fastvideo-studio/actions/runs/50216296284/artifacts/17199448188)

## Incomplete coverage

Absent means missing from the deployed worker. Unsupported refers to standalone engine routing. License exclusions were conservative pending commercial clearance. Failed calls have no verified root cause. The valid first wan22-ti2v-5b output took 810.227 seconds.

Variant | Engine | Task | Outcome | Attempts | Batch
---|---|---|---|---:|---:
h3-turbo4-ref | h3-rs | ref2v | First job failed | 1 | [13](https://github.com/zaitrarrio/fastvideo-studio/actions/runs/50216296284/artifacts/17201237113)
h3-turbo8-ref | h3-rs | ref2v | First job failed | 1 | [13](https://github.com/zaitrarrio/fastvideo-studio/actions/runs/50216296284/artifacts/17201237113)
h3 | h3-rs | t2v | Budget limited | 0 | —
h3-cfg | h3-rs | t2v | Budget limited | 0 | —
fasth3-omni | h3-rs | ref2v | First job failed | 1 | [14](https://github.com/zaitrarrio/fastvideo-studio/actions/runs/50216296284/artifacts/17202106688)
fasth3-qad-v2 | h3-rs | t2v | Absent from image | 1 | [11](https://github.com/zaitrarrio/fastvideo-studio/actions/runs/50216296284/artifacts/17198037659)
pika-flex | h3-rs | fl2v | Budget limited | 0 | —
regen-2k | h3-rs | regen2k | Budget limited | 0 | —
history-forcing-1.3b | fastwan-rs | long | License restriction | 0 | —
h3-ref2v-turbo | fastvideo-rs | ref2v | Budget limited | 0 | —
h3-ref2v-max | fastvideo-rs | ref2v | Budget limited | 0 | —
fasth3-omni-8step | fastvideo-rs | ref2v | Absent from image | 0 | —
fasth3-omni-8step-taeh3 | fastvideo-rs | ref2v | Absent from image | 0 | —
fasth3-v2-nvfp4 | fastvideo-rs | t2v | First job failed | 1 | [20](https://github.com/zaitrarrio/fastvideo-studio/actions/runs/50241477202/artifacts/17203765132)
wan22-ti2v-5b | fastvideo-rs | t2v | Repeat failed | 2 | [12](https://github.com/zaitrarrio/fastvideo-studio/actions/runs/50216296284/artifacts/17199448188)
fastwan-qad-1.3b | fastvideo-rs | t2v | Absent from image | 1 | [3](https://github.com/zaitrarrio/fastvideo-studio/actions/runs/50216296284/artifacts/17193096045)
fastwan-qad-1.3b-sa2 | fastvideo-rs | t2v | Absent from image | 1 | [3](https://github.com/zaitrarrio/fastvideo-studio/actions/runs/50216296284/artifacts/17193096045)
fastwan-qad-fp8-1.3b | fastvideo-rs | t2v | Absent from image | 1 | [4](https://github.com/zaitrarrio/fastvideo-studio/actions/runs/50216296284/artifacts/17192554099)
longlive-1.3b | fastvideo-rs | t2v | License restriction | 0 | —
longlive2-rs | longlive-rs | long | Unsupported engine | 0 | —
longlive-rs-1.0 | longlive-rs | long | Unsupported engine | 0 | —
ltx25-rs | ltx-rs | t2v | Unsupported engine | 0 | —
