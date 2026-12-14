# The H3 AdaLN tables computed on a pod and stored in the job bucket (2026-12-14)

`scripts/runpod/tables.py` from the `pod-tables` workflow (run 49392227579), image
`ghcr.io/zaitrarrio/fastvideo-studio-worker:sha-5db5156`, engine slots 1. Two RunPod pods created by
`scripts/runpod/pod.py` with its defaults (RTX PRO 6000 Blackwell Server Edition requested, EU-RO-1,
the EU volume); the pod's API does not report the card's driver or power limit, so neither is
recorded here and the times below are not speed claims for a named card. About 24 minutes of pods.

## Pod 1: warm every H3 model without a tables file

| model | stage s | load s | warm clip s | wall s | engine |
|---|---|---|---|---|---|
| h3-turbo4 | 65.2 | 207.3 | 30.9 | 307.2 | tables: 9 timesteps in 58.4 s, kept |
| h3-turbo8 | 0.1 | 191.7 | 57.4 | 257.8 | tables: 17 timesteps in 57.4 s, kept |
| h3-cfg | 0.1 | 189.7 | – | 204.0 | tables: 51 timesteps in 53.1 s, kept |
| fasth3-trim | 26.7 | 52.1 | 43.2 | 129.4 | tables: 18 timesteps in 0.5 s, kept |
| h3-turbo4-ref | 28.7 | – | – | 31.4 | weights only: no engine started |
| h3-turbo8-ref | 0.2 | – | – | 2.7 | weights only: no engine started |

Four recipes computed their tables and kept them. The two `-ref` models (Ref2VA only, on
`transformer_ref`, which has its own modulation) are staged by a warm-up but their engine is not
started, so **their tables were not computed**: they are computed and published by the first
Ref2VA job on each. Their record files hold the previous model's engine lines, which is why
`tables.py` printed `computed` for them; that verdict is wrong for those two rows.

## Pod 2: a fresh pod, the same image

| model | stage s | load s | warm clip s | wall s | engine |
|---|---|---|---|---|---|
| h3-turbo4 | 56.8 | 138.6 | 31.3 | 230.7 | no tables computed |

The engine printed no "computing the AdaLN tables" line and loaded in 138.6 s against 207.3 s on
pod 1: the file came from the bucket. That confirms the publish and the fetch for `h3-turbo4`.
The other three recipes were published by the same code on pod 1 but a fetch of each was not
checked, and the bucket was not listed (the workflow has no bucket credentials).

The tables are stored per worker image: a new image computes them once more on its first pod.
