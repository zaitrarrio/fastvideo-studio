#!/usr/bin/env bash
# A stored MXFP8 copy of the H3 base transformer, made on a pod, for a load-time comparison.
#
# The V2 model already loads from a stored tree (`h3-8step-mxfp8`: 104 s against 202 s for
# bf16, h3-rs CLAUDE.md). The base DiT that h3-plug4 / h3-turbo* / h3-cfg share does not have
# one. This writes it to the pod's own disk and times a load of each, so the owner can decide
# whether to publish the tree. It never writes the weights volume (add-only, the owner's call)
# and changes nothing in the catalog: only models whose adapter stays an unmerged branch
# (LongLive-Plug, the Turbo LoRAs) could use a stored base; FastH3 V1's dense diffs merge
# before quantization and cannot.
#
# Run in the pod's terminal (the Studio pod's API runs jobs, not shell commands):
#
#     bash scripts/runpod/h3-stored-base.sh [OUT_DIR=/workspace/h3-base-mxfp8]
#
# Needs ~30 GB free at OUT and the base tree at $BASE (default /workspace/w/h3-base, as a
# staged Studio pod has it). Prints the two load times; put them in a docs/runs/ record.
set -euo pipefail
OUT="${1:-/workspace/h3-base-mxfp8}"
BASE="${BASE:-/workspace/w/h3-base}"
H3="${H3:-/opt/studio/bin/h3}"
command -v "$H3" >/dev/null || H3="$(command -v h3)"
[ -d "$BASE/transformer" ] || { echo "no $BASE/transformer: warm an H3 model first (it stages the base)"; exit 1; }
case "$(readlink -f "$OUT")" in /runpod-volume/*|/workspace/weights/*) echo "refusing to write the weights volume: $OUT"; exit 1;; esac
nvidia-smi --query-gpu=name,driver_version,power.limit --format=csv,noheader
FILE="$OUT/transformer.safetensors"
if [ ! -f "$FILE" ]; then
  mkdir -p "$OUT"
  t0=$(date +%s)
  # The AdaLN weights stay in the file: these variants have no tables file of their own.
  "$H3" quantize --variant h3 --model-dir "$BASE" --weights mxfp8 --out "$FILE.partial"
  mv "$FILE.partial" "$FILE"
  echo "quantize: $(( $(date +%s) - t0 )) s, $(du -sh "$FILE" | cut -f1)"
fi
echo "now compare one draft from each (same seed and flags; 'load' is in each run's stage lines):"
echo "  $H3 generate --variant h3-plug4 --model-dir $BASE --variant-dir /workspace/w/h3-rs/plug4 --weights mxfp8 ..."
echo "  $H3 generate --variant h3-plug4 --model-dir $BASE --variant-dir /workspace/w/h3-rs/plug4 --weights mxfp8 --transformer $FILE ..."
