## WORK ORDER: Conversational avatar — pipeline spike and model track (research, not a product)

### Objective
Establish, with measurements, how far we are from a real-time conversational
character like Vivix's `vivix-a1-stream`: a session where a user speaks, the
character listens, answers in its voice and moves while it talks, with
interruption. The deliverable is a working **pure-rendering** pipeline on the
existing duplex session plumbing (audio in → talking video out, no dialogue
model) with its latency measured end to end, a Realtime-style event protocol
exercised against a fake engine, and a written go / no-go on the model
options. No public route ships from this order.

### Acceptance criteria (executable)
- [ ] `cd studio && node --test tests/*.test.mjs` exits 0 (the protocol tests below are added under `studio/tests/`)
- [ ] Test `tests/realtime-protocol.test.mjs` exists and passes against a fake engine: `session.update`, `conversation.item.create`, `response.create`, `response.cancel` client events; `session.updated`, `input_audio.speech_started | speech_stopped`, `response.created`, `response.render.started | stopped`, `response.done`, `session.closed`, `error` server events, with `response.cancel` during a render producing `response.render.stopped {reason:"cancelled"}` within one tick.
- [ ] A measured run under `docs/runs/<date>-avatar-realtime-spike/README.md` on the pod: the fv-serve duplex session (`/console/live`, WHIP ingest) driving the pure-rendering path with a pre-recorded 10 s speech WAV streamed as microphone input, output over WHEP; table of: time from first audio byte to first rendered frame, steady-state real-time factor, frame size, GPU, driver, power limit; for each candidate renderer tried.
- [ ] `docs/research/realtime-avatar-options.md`: the candidate table (below) filled from sources read during the order (URLs and dates), each row marked **measured**, **DOC**, **INFERRED** or **UNVERIFIED**, and a one-paragraph recommendation.

### Context
- What exists: fv-serve duplex sessions (`crates/fastvideo-serve/src/{ingest,whip,rtc,reactor}.rs`, console `/console/live` and `/console/avatar`; `docs/serve/console.md` §4b) with WHIP ingest of camera / microphone and the loopback `fv-echo` model as the only duplex model; the Reactor runtime's avatar mode runs an LTX "script avatar" in overlapping windows (clip-rate, seconds of latency); stream outputs to Cloudflare Stream / WHEP (`docs/serve/stream-outputs.md`). Causal real-time generators we run: LongLive 1.0 at 20.8 fps 480p, LongLive 2.0 at 13 fps 704p, Self-Forcing at 12.9 fps on a 4090 (longlive-rs, fastwan-rs), none audio-driven.
- fastvideo-rs `docs/serve/research-avatar-v2v.md` (2026-09-28): recommends WebRTC ingest first (done), then LTX a2v, a script-driven LTX talking photo, causal V2V on SF-Wan 1.3B, and names MagiHuman (15B joint audio+video, Apache-2.0, FastVideo has a port) and a "Wan2.1-1.3B causal talking-head model" as the real-time avatar candidate. Re-read it; it is the starting bibliography.
- Vivix's shape (its docs, 2026-12-08): REST `sessions` (create from image + persona + voice, or from a saved `character_id`; `pipeline_config{tts_config, asr_config, llm_config, a2a_config (pure rendering), tag_audio_enabled}`; response `control.url`, `control.client_secret`, `delivery.media` for TRTC / Agora), a control WebSocket with OpenAI-Realtime-style events (`session.update`, `conversation.item.create`, `response.create`, `response.cancel`; `input_audio.speech_started`, `response.render.started`, `response.output_text.delta` …), voices (upload, clone, design), characters CRUD. Their model is one native full-duplex network; no open weights do that today.
- Vivix publishes no latency figures.

### Interfaces & contracts (pinned — do not redesign)
Event vocabulary for the fake-engine tests, native, modelled on the Realtime style (names fixed here so WO-006's and this order's protocols stay distinct): client `session.update {persona?, voice_id?, render:{resolution}}`, `input_audio.append {audio: base64 pcm16 20 ms}` (test transport only; the real transport is WHIP), `conversation.item.create {text}`, `response.create {}`, `response.cancel {}`, `session.close {}`; server as listed in the acceptance criteria plus `response.output_text.delta {delta}`. Every message `{"type", "seq", …}`.

Candidate table columns (fill, do not invent): renderer | input | first-frame latency | RTF at 480p | GPU | licence | open weights (y/n) | status. Rows to evaluate: LTX-2.5 a2v in 2 s windows on the Reactor contract; SF-Wan 1.3B causal V2V with audio-derived conditioning (INFERRED feasibility only unless a checkpoint exists); MagiHuman clip queue; InfiniteTalk; any audio-driven causal talking-head released after 2026-09 found during the order; a dedicated 2-D lip-sync post-process on a still (MuseTalk-class) over a looping idle clip as the latency floor.

### Steps
1. Protocol tests with a fake engine in `studio/tests/` (pure JS state machine in `studio/realtime.js`, no Worker routes mounted).
2. On a pod with fv-serve: run the duplex session with the WAV as microphone input against (a) `fv-echo` for the transport floor, (b) the LTX script-avatar / a2v window path; record the latency table.
3. Read the sources for the candidate table; fill it; write the recommendation and the two cheapest next steps.
4. Gates.

### Non-goals
Any public `/v1` route; ASR, dialogue LLM or TTS integration (the pure-rendering mode makes them the customer's problem, as Vivix's `a2a_config` does); TRTC / Agora (ours is WebRTC: Cloudflare Realtime or LiveKit, to be decided later); training a model; voice cloning; buying GPU time beyond one pod round with a cap.

### Decision points — STOP and ask
- Spending a GPU round on this before WO-001 to WO-004 ship (recommended: after).
- Any download of new weights for a candidate (large downloads need the owner's approval under the repos' rules; licences differ).
- Whether to pursue the model track at all after the report; it is quarters of work or a wait for open weights.

### Verification
Gates as above; the run report and the research doc are the deliverables. Everything about candidate models is UNVERIFIED until the doc cites a source read during the order. Rollback: nothing ships.

### Decision log entry (proposed)
2026-12-08 — Conversational avatar is tracked as research: pure-rendering spike on the duplex plumbing with measured latency, a Realtime-style protocol pinned against a fake engine, and a sourced model-options report; no product route until the owner reads the report.
