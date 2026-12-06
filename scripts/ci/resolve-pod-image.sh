#!/usr/bin/env bash
# The worker image a Studio deploy points at: prints it, and writes `ref=<image>` to $GITHUB_OUTPUT.
#
#   IMAGE_TAG   optional: `sha-abc1234` or a whole reference (a manual dispatch's input)
#   otherwise   the image built from this commit when it changed anything the image contains (it
#               waits for the `worker-image` run of this commit), else the newest image `worker-image`
#               built from main
#
# Needs: gh (GH_TOKEN), git, docker (logged in to ghcr), GITHUB_REPOSITORY, GITHUB_SHA.
# Env knobs for the tests: WAIT_MAX_S (default 1800), WAIT_STEP_S (default 20).
set -euo pipefail

REPO_IMAGE="${IMAGE_REPO:-ghcr.io/zaitrarrio/fastvideo-studio-worker}"
WORKFLOW="${IMAGE_WORKFLOW:-worker-image.yml}"
SHA="${GITHUB_SHA:?GITHUB_SHA}"
WAIT_MAX_S="${WAIT_MAX_S:-1800}"
WAIT_STEP_S="${WAIT_STEP_S:-20}"
# What the image is built from (worker-image.yml's paths).
IMAGE_PATHS='^(worker/|worker-rs/|catalog/catalog\.json$|\.github/workflows/worker-image\.yml$)'

log() { echo "resolve-pod-image: $*" >&2; }

ref=""
if [ -n "${IMAGE_TAG:-}" ]; then
  case "$IMAGE_TAG" in
    *:*) ref="$IMAGE_TAG" ;;
    *) ref="$REPO_IMAGE:$IMAGE_TAG" ;;
  esac
  log "given: $ref"
else
  built_here=0
  if [ "${EVENT_NAME:-push}" = push ] && git rev-parse --verify -q "$SHA^" >/dev/null 2>&1; then
    if git diff --name-only "$SHA^" "$SHA" | grep -Eq "$IMAGE_PATHS"; then built_here=1; fi
  fi
  if [ "$built_here" = 1 ]; then
    log "this commit changes the image's inputs: waiting for its $WORKFLOW run"
    waited=0
    while :; do
      row="$(gh run list --repo "$GITHUB_REPOSITORY" --workflow "$WORKFLOW" --commit "$SHA" --limit 1 --json status,conclusion --jq '.[0] | "\(.status) \(.conclusion)"' 2>/dev/null || true)"
      case "$row" in
        "completed success") ref="$REPO_IMAGE:sha-${SHA:0:7}"; break ;;
        completed*) log "the image build for $SHA ended as: $row"; exit 1 ;;
      esac
      if [ "$waited" -ge "$WAIT_MAX_S" ]; then log "no finished $WORKFLOW run for $SHA after ${WAIT_MAX_S}s (last: ${row:-none})"; exit 1; fi
      sleep "$WAIT_STEP_S"; waited=$((waited + WAIT_STEP_S))
    done
  else
    head="$(gh run list --repo "$GITHUB_REPOSITORY" --workflow "$WORKFLOW" --branch main --status success --limit 1 --json headSha --jq '.[0].headSha // empty')"
    [ -n "$head" ] || { log "no successful $WORKFLOW run on main to take an image from"; exit 1; }
    ref="$REPO_IMAGE:sha-${head:0:7}"
    log "newest image built from main: $ref"
  fi
fi

docker manifest inspect "$ref" >/dev/null 2>&1 || { log "$ref is not in the registry"; exit 1; }
log "using $ref"
echo "$ref"
if [ -n "${GITHUB_OUTPUT:-}" ]; then echo "ref=$ref" >> "$GITHUB_OUTPUT"; fi
