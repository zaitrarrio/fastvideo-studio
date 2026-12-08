# Work orders: a Vivix-class video API on the engines we have

Written 2026-12-08 from the gap analysis against vivix.ai (its public docs
read that day: `docs.vivix.ai`, `vivix.ai/pricing`). Each work order is
self-contained: an executor needs nothing but the file and the repo.

## The analysis in one table

| Vivix line | What Vivix sells | What we have | Gap |
|---|---|---|---|
| W1.2 batch video | Async jobs: prompt + up to 8 ref images, 4 ref audios, 4 ref videos, or first / last frame; 5–15 s; 720p / 1080p / 1440p; 5 aspect ratios; seed; prompt enhancement; speed tiers at one quality; MP4 | Studio Worker `/api/jobs` over 36 catalog models (100 / 100 jobs on an RTX PRO 6000, 2026-12-05); fv-serve with fal / MiniMax / LTX / OpenAI adapters, D1 API keys, edge rate limiting; H3 Omni Ref2VA takes mixed references; prompt upsampling exists | Small: product shell |
| A1 avatar video | First frame + audio or TTS dialogue, up to 20 segments, 480p / 720p, ElevenLabs voices and cloning | LTX-2.5 audio-to-video through fv-serve; a script-avatar console page; segment chaining in the story engine. No TTS, no voices anywhere | Medium: speech stack |
| A1-stream | Full-duplex conversational character: ASR, dialogue LLM, TTS, interruption, full-body motion, TRTC / Agora, Realtime-style WebSocket events, characters and voices CRUD | fv-serve duplex sessions with WHIP ingest and WHEP output; only the loopback echo model. No real-time talking model, no ASR, no dialogue loop, no TTS | Large: the model |
| W1-stream (private beta) | A continuously generated story steered over a control WebSocket | Studio story streams (world bible, directions, last-frame chaining); fv-serve director sessions; longlive-studio productions on LongLive 2.0 at 13 fps | Ahead; needs a public session API |

Cost per 5 s clip on RunPod's RTX PRO 6000 Server Edition ($2.69–3.69 / h),
warm worker, against Vivix's list price for 5 s:

| Tier | GPU time per clip | GPU cost | Vivix |
|---|---|---|---|
| h3-plug4 480p draft | 8.6 s | $0.006–0.009 | $0.025 (720p) |
| LTX-2.5 distilled 832×480 MXFP8 | 5.5 s | $0.004–0.006 | $0.025 (720p) |
| FastH3 V2 1344×768 best recipe | 42.9 s after load | $0.032–0.044 | $0.025 (720p), $0.05 (1080p) |

Cold starts are the gap a paying customer sees first: 150–300 s on the
serverless endpoint, 16 s warm on a pod.

## The orders, in build order

| # | Title | Depends on | Size |
|---|---|---|---|
| [WO-001](WO-001-public-video-api.md) | Public video API: keys, workspaces, `/v1/videos/jobs`, `/v1/files/*`, `/v1/models` | — | 2–3 weeks |
| [WO-002](WO-002-metering-and-credits.md) | Metering, credits ledger, concurrency and usage | WO-001 | 2–3 weeks |
| [WO-003](WO-003-warm-fleet-and-priority.md) | Warm fleet per family and priority tiers | WO-001 | 2–3 weeks + GPU rounds |
| [WO-004](WO-004-canvas-and-resolution-parity.md) | 4:3 / 3:4 canvases, 1080p tier, honest 1440p | — | 1 week + one GPU round |
| [WO-005](WO-005-avatar-video-batch.md) | Avatar video: LTX audio-to-video + TTS + segments | WO-001 | 3–5 weeks |
| [WO-006](WO-006-streaming-world-sessions.md) | Streaming world sessions: REST + control WebSocket over story / streams | WO-001 | 2–4 weeks |
| [WO-007](WO-007-conversational-avatar-spike.md) | Conversational avatar: pipeline spike and model track (research) | WO-005 | quarters; the spike 6–8 weeks |

WO-001 to WO-004 turn what runs today into something a developer can pay
for: about six to eight weeks. WO-005 and WO-006 widen the catalogue.
WO-007 is research to track, not a sprint.

## Decisions the orders stop on (owner)

1. **Where the public API lives.** Recommended: the Studio Worker
   (`studio/worker.js`) gains `/v1/*` beside `/api/*`, borrowing fv-serve's
   `api_keys` table design. Alternative: fv-edge (workers-rs, Durable
   Object queues). Reason for the recommendation: the Studio path is the one
   validated against every model and already fronts uploads, pods, streams
   and stories. ADR-0001 in WO-001.
2. **A D1 database on the Studio Worker** (keys, workspaces, jobs, ledger).
3. **Several readers on the EU volume.** A warm pod per family means more
   than one pod mounting `bz0ofkfx45` at once. The repos' rule is one pod on
   the volume at a time; the alternative is weights from R2 only.
4. **Rate limiting primitive**: D1 window counters, or Cloudflare's
   rate-limit binding (UNVERIFIED on this plan).
5. **TTS provider**: ElevenLabs passthrough (Vivix's own default) or an
   open-weight model. Voice cloning is a further external dependency.
6. **Payments**: Stripe or manual credit grants to start.
7. **Durable Objects** for world sessions (one per session, WebSocket fan-out).

## Open questions, do not guess

- Does Vivix W1.2 generate audio with the video? Its docs take audio
  references but never say. Ours always does on H3 and LTX; the API should
  say so per model.
- Vivix's "same quality, different speed" tiers are most likely priority
  queueing on a larger fleet. Ours are quality tiers today; WO-003 adds
  priority, and the models list must not call a quality tier a speed tier.
- Which models are **licensed** for a paid API: LongLive-1.3B is
  CC BY-NC-SA, History Forcing has no licence, LTX-2.5 and Wan have their
  own terms. A licence column belongs in the catalog before WO-001 ships.
