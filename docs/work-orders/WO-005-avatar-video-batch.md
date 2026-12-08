## WORK ORDER: Avatar video (batch) — LTX audio-to-video, TTS dialogue, voices, segments

### Objective
A developer sends a first-frame image plus either an audio file or a
dialogue string with a voice, optionally as up to 20 ordered segments, and
gets one MP4 of the character speaking it, the way Vivix's `vivix-a1` batch
model works. The video comes from the LTX-2.5 audio-to-video path already in
the catalog; speech synthesis is a provider behind the Worker; segments are
rendered one by one and chained so the character and scene hold across them.

### Acceptance criteria (executable)
- [ ] `cd studio && node --test tests/*.test.mjs` exits 0
- [ ] `cd worker-rs && cargo test --locked` exits 0
- [ ] Test `tests/v1-avatar.test.mjs` exists and passes, covering: a single-segment request with `audio` maps to one `a2v` job on `ltx25-a2v-guided` with the image as `first_image` and the audio as `inputs.audio`; `dialogue` + `voice_id` calls the fake TTS, stores the WAV as a file and then maps as above; `dialogue` without `voice_id` → 400; both `audio` and `dialogue` → 400; a request with `segments` and a root-level `audio` → 400; 21 segments → 400; a silent segment with `duration_ms` renders `a2v` with a generated silence WAV of that length; segments render in order and segment n ≥ 1 uses segment n−1's last frame as `first_image`; the final job concatenates the segment MP4s (fake ffmpeg) and reports `video_duration_ms` as the sum.
- [ ] Test `worker-rs/tests/serve.rs` gains the chained-segment case on the fake engine: a `POST /avatar` session of two segments produces two `a2v` jobs, the second anchored on the first's last frame (reusing `h3seg.rs`'s last-frame extraction on the LTX output).
- [ ] `GET /v1/voices` lists the workspace's voices from D1; the provider's catalogue voices are listed with `"source": "provider"`.
- [ ] A quality gate under `docs/runs/<date>-avatar-batch/README.md`: three real clips on the pod (one 6 s single segment from a WAV, one from dialogue, one 3-segment script), each judged by eye for lip motion following the speech, identity hold across segments, and seams; plus the per-segment timings. The owner signs off before the model is listed in `/v1/models`.

### Context
- Catalog: `ltx25-a2v-guided` (`a2v`, 24 fps, frames `8n+1` 9–481, sizes include 1280×704 and 832×480, audio true) and `ltx25-distill-sol` (also `a2v`, faster) run on fv-serve's `ltx` process group; the `a2v` task takes `inputs.audio` and (per the fal surface `lightricks/ltx-2.5/audio-to-video`) an `image_url` as `first_image`. fastvideo-rs's `docs/serve/research-avatar-v2v.md` ranks LTX-2.5 a2v first for batch avatars, then MagiHuman, then InfiniteTalk.
- Chaining: the story engine (`worker-rs/src/h3seg.rs`, `story.rs`) already renders segments one at a time and anchors segment n on segment n−1's last frame for the h3 engine, and mirrors MP4s to R2 with faded audio edges; seams measured 24–28 dB on H3 (`docs/runs/2026-12-06-runpod-6000s-story`). LTX also has `extend` (`inputs.video`), an alternative anchor.
- Speech: no TTS exists in any of the ten repos (only research notes). Vivix defaults to ElevenLabs (`tts_provider`, `tts_model_id` such as `eleven_v3`, cloned `voice_…` ids).
- Vivix's shape, for reference only: `POST /v1/videos/generations {model, prompt, first_frame_image, dialogue, voice_id, audio | audio_data, tts_config{vol,seed,speed,stability,tts_model_id,tts_provider}, segments[{mode: a2v|ta2v, prompt, first_frame_image?, audio_url|audio_data|dialogue, voice_id, duration_ms}], resolution: 480p|720p, video_ratio}`.

### Interfaces & contracts (pinned — do not redesign)

`POST /v1/videos/avatar`:
```json
{"model": "avatar-ltx", "first_frame_image": "<file or https url>", "resolution": "480p|720p", "aspect_ratio": "16:9|9:16",
 "prompt": "…", "audio": {"url": "…"} , "dialogue": {"text": "…", "voice_id": "…", "speed": 1.0},
 "segments": [{"prompt": "…", "first_frame_image": "…", "audio": {"url": "…"}, "dialogue": {"text": "…", "voice_id": "…"}, "duration_ms": 6000}]}
```
Rules: exactly one of `audio`, `dialogue`, `segments` at the root; a segment has at most one of `audio`, `dialogue`; a segment with neither is silent for `duration_ms` (default 6000, > 0); `segments` 1–20; `first_frame_image` required at the root and inherited by segments; `720p` = 1280×704 / 704×1280, `480p` = 832×480 / 480×832; frames per segment = the smallest `8n+1` ≥ audio seconds × 24, capped at 481 (an audio longer than 20 s → 400 `invalid_argument`); `model` is the alias `avatar-ltx` → `ltx25-a2v-guided` (an `avatar-ltx-fast` alias → `ltx25-distill-sol`). Response 202 as `/v1/videos/jobs` with `"segments": n`. Status: the job shape of WO-001 plus `"video_duration_ms"` and `"segments":[{"index","status","seconds"}]`.

Pod session: `POST /avatar` on `studio-worker serve` `{model, image, segments:[{prompt, audio_r2_key, frames, anchor: "first_image"|"extend"}], width, height}` → 202 `{id}`; `GET /avatar/{id}`; the session runs each segment as an `a2v` job on the LTX process group, extracts the last frame of segment n (the `h3seg.rs` extractor, made engine-neutral), feeds it as `first_image` of n+1, concatenates with ffmpeg (`-c copy` after a re-encode to one GOP structure; audio from each segment's own track, 20 ms fades at the joins as the story engine does), uploads `video.mp4` and `thumb.jpg`.

TTS: `studio/tts.js` with one interface `synthesize({text, voice_id, speed}) → {wav: ArrayBuffer, seconds}`; the first provider is ElevenLabs over HTTPS (`ELEVENLABS_API_KEY` secret; the request shape is UNVERIFIED until read from ElevenLabs' docs at implementation time, and must be recorded in `docs/api/v1.md`). Output is stored as a WO-001 file (`file_type: audio`) so the job is reproducible from the file.

D1 migration `studio/d1/0003_voices.sql`:
```sql
CREATE TABLE voices (id TEXT PRIMARY KEY, workspace_id TEXT, provider TEXT NOT NULL, provider_voice_id TEXT NOT NULL,
  name TEXT NOT NULL, created_at INTEGER NOT NULL);
```
`GET /v1/voices` → `{"voices":[{"voice_id","name","source":"provider|workspace","provider"}]}`. Cloning (`POST /v1/voices/clone`) is **not** in this order.

### Steps
1. Failing tests (Worker fakes for TTS and ffmpeg; worker-rs fake engine case).
2. worker-rs: `avatar.rs` session over the existing `a2v` job path; generalise the last-frame extractor; the ffmpeg concat; `docs/jobs.md` and `docs/pod-mode.md` entries.
3. Worker: `studio/avatar.js` (validation, TTS, segment plan, submit to the pod `/avatar`, status), `studio/tts.js`, voices table and route; `v1.js` mounts them.
4. The quality gate on a pod; the run report with thumbnails and seam measurements (`seams_analyze.py` from the story run).
5. Catalog: `avatar-ltx` / `avatar-ltx-fast` aliases on the two LTX models, `pricing` for them (WO-002's table), `hidden: true` until the owner signs off the gate.
6. Full gates.

### Non-goals
Voice cloning or voice design; a real-time avatar (WO-007); a dedicated avatar model (MagiHuman, InfiniteTalk: a later order in fastvideo-rs); lip-sync metrics by tool (SyncNet is Python and UNVERIFIED in this image; judge by eye and record it); the h3 engine's `a2v`-like paths.

### Decision points — STOP and ask
- The TTS provider (ElevenLabs passthrough as pinned, or an open-weight model served on the pod). A new external dependency and a per-character cost.
- Segment anchoring: `first_image` from the last frame (pinned, matches the story engine) or LTX `extend` (keeps motion, costs the extend path's time). Measure both in the gate if time allows; the owner picks.
- The quality bar: the owner views the three gate clips before `avatar-ltx` is unhidden.

### Verification
Gates as above; the run report is the quality verification. UNVERIFIED: ElevenLabs request / response shapes and limits; ffmpeg concat behaviour across segments with different GOPs (re-encode is the safe path). Rollback: the aliases stay hidden; the pod `/avatar` route is additive.

### Decision log entry (proposed)
2026-12-08 — Batch avatar video is LTX-2.5 audio-to-video with provider TTS and last-frame segment chaining; listed only after an owner-viewed quality gate.
