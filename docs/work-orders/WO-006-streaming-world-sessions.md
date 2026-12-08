## WORK ORDER: Streaming world sessions — REST sessions and a control WebSocket over story streams

### Objective
A developer opens a world session with a prompt or a world bible, gets a
control WebSocket and a playback URL, sends directions while it plays, and
sees segments arrive as events, the way Vivix's `vivix-w1-stream` private
beta is described. Clip models run the existing story engine (segments
chained on the last frame); causal models run the existing live stream.
Nothing changes in how the pod renders; this order is the public shape and
the fan-out.

### Acceptance criteria (executable)
- [ ] `cd studio && node --test tests/*.test.mjs` exits 0
- [ ] Test `tests/v1-worlds.test.mjs` exists and passes, covering: `POST /v1/worlds/sessions` on a clip model creates a pod story (`POST /story`) and answers the session with `control.url`, `control.client_secret`, `playback.mode: "clips"`; on a causal model it opens a pod stream (`POST /streams`) and answers `playback.mode: "whep"` with `whep_url`; a WebSocket connect without the client secret is refused; `direction.create` is forwarded to `POST /story/{id}/directions` and acknowledged with `direction.accepted`; the pod's events (`segment.ready`, world updates) are relayed as server events in order with increasing `seq`; `session.stop` deletes the pod story / stream and emits `session.closed`; a second connect to the same session resumes from the last `seq` the client names; a session with no connected client and no `GET` for 10 minutes is stopped by the alarm.
- [ ] `node studio/tests/e2e-worlds.cjs` (wrangler dev + the synthetic pod from `worker-rs` `serve --synthetic`, if present, else the fake pod) plays two segments through the session and prints their URLs.
- [ ] A real session on a pod recorded under `docs/runs/<date>-world-sessions/README.md`: four segments on `h3-plug4` 480p with one direction applied, and one causal session on `sfwan21-1.3b` with a prompt switch, each with the event log.

### Context
- Pod API today (`docs/story-streams.md`, `docs/pod-mode.md`): `POST /story` (201, the stream), `GET /story/{id}`, `GET /story/{id}/events?since=N` → `{events, last}`, `POST /story/{id}/directions {text ≤ 500, channel?, sender?}` → 202, `POST /story/{id}/ack {watched}`, `DELETE /story/{id}`; live streams `POST /streams {model, prompt, max_seconds?}` → `playback.whep_url`, `POST /streams/{id}/commands {type, data}`, `DELETE /streams/{id}`; `POST /warm {model}` before either (the 120 s RunPod proxy limit). The Worker proxies them at `/api/story*`, `/api/streams*`, `/api/segments*` with the shared token.
- The Worker is plain fetch handlers; it has no Durable Objects or WebSockets today. longlive-studio's Worker runs one Durable Object per production (`PRODUCTIONS`, SQLite class, a 4 s alarm that follows the engine's job): the pattern to copy for a session object that polls the pod and fans events out to WebSocket clients.
- fv-serve's director protocol (`docs/serve/director-chunks.md`, fal WMA parity: `configure`, `prompt`, `chunk`, `deadline_missed`) is the other existing event vocabulary; this order defines a native one and does not port fal's.
- Quality context for the docs: H3 last-frame chains seam at 24–28 dB (`docs/runs/2026-12-06-runpod-6000s-story`); causal LongLive / SF-Wan drift over long shots.

### Interfaces & contracts (pinned — do not redesign)

`POST /v1/worlds/sessions`:
```json
{"model": "draft|<catalog id>", "prompt": "…", "world": {<story1.json's world bible shape, optional>}, "resolution": "480p|720p", "aspect_ratio": "16:9|9:16",
 "segment_seconds": 5, "max_segments": 12, "lookahead": 2}
```
→ 201 `{"session_id","status":"starting|live|closing|closed","model","playback":{"mode":"clips"|"whep","whep_url":"…"|null},"control":{"url":"wss://<worker>/v1/worlds/control?session=<id>","client_secret":"<random, shown once>"},"created_at"}`. `GET /v1/worlds/sessions/{id}` → the same plus `"segments":[{"index","status","video_url","seconds"}]` and `"last_seq"`. `DELETE /v1/worlds/sessions/{id}` → `{"status":"closing"}`.

Control WebSocket at `control.url` with `Authorization: Bearer <client_secret>` or `?token=` for browsers. Messages are JSON `{"type", "seq"?, …}`.

Client events: `direction.create {text ≤ 500}`; `session.pause {}`; `session.resume {}`; `session.stop {}`; `session.resume_from {seq}` (first message after reconnect).
Server events (every one carries `seq`, increasing): `session.updated {status}`; `direction.accepted {direction_id}`; `direction.applied {direction_id, segment_index}`; `segment.planned {index, prompt}`; `segment.rendering {index}`; `segment.ready {index, video_url, seconds}`; `world.updated {world}`; `session.closed {reason}`; `error {code, message}`.

Durable Object `WorldSession` (one per session, SQLite storage: the session row, the event log, the last pod `since`): an alarm every 2 s while live polls `GET /story/{id}/events?since=N` (clip) or the stream's state (causal), appends events, and broadcasts to connected sockets; `direction.create` → pod `POST /story/{id}/directions` (clip) or `POST /streams/{id}/commands {type:"prompt", data:{prompt}}` (causal); idle rule as in the acceptance criteria.

### Steps
1. Failing tests: Worker tests with a fake pod implementing the story and streams routes, and `miniflare`/`wrangler dev`-style DO tests as longlive-studio's `tests/production.test.mjs` does (copy its harness).
2. `wrangler.toml`: `[[durable_objects.bindings]] name = "WORLDS", class_name = "WorldSession"` + migration — STOP first.
3. `studio/worlds.js`: the DO class, the REST routes, the WebSocket upgrade, the event mapping from the pod's story events (`story.rs` event names: read them from the source, not this file) to the server events above.
4. `v1.js` mounts `/v1/worlds/*`; `docs/api/v1.md` worlds section with a full event example.
5. The e2e script and the real session on a pod; the run report.
6. Full gates.

### Non-goals
Changing the story engine or seams; the page's story UI; Twilio / crowd steering; director protocol parity with fal; recording to R2 beyond what the story engine mirrors; billing of sessions (WO-002 extension: per segment at the model's rate; note it, do not build it here).

### Decision points — STOP and ask
- Durable Objects on the Studio Worker (new Cloudflare resource and a paid feature on some plans: UNVERIFIED).
- Whether causal models are offered in the first release (their playback is WHEP through Cloudflare Stream, which needs the `CF_*` secrets on every pod) or clip models only.
- The idle rule (10 min) and `max_segments` ceiling: cost controls the owner sets.

### Verification
Gates as above. UNVERIFIED: DO WebSocket hibernation API names (read Cloudflare's docs at implementation); the pod event names in `worker-rs/src/story.rs`. Rollback: the DO binding and `/v1/worlds/*` mount are additive.

### Decision log entry (proposed)
2026-12-08 — World sessions are a Durable Object per session fanning the pod's story / stream events to a control WebSocket under a native event vocabulary; the engines are unchanged.
