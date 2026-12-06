# Story streams

A **story stream** is an endless (or scripted) video made one segment at a time from a
**world bible**, with directions that can change it while it plays. It is the Studio's
counterpart of unreel-cloudflare's control plane (`StreamSession` / `StreamEngine`), built
into `studio-worker serve` in Rust and reusing the pod's job queue, its h3 engine and its
llama-server sidecar. Where the pieces come from:

| piece | here | from |
| --- | --- | --- |
| world bible, entity registry, ledger, showrunner prompt and JSON schema, prompt assembly (prose and H3 Context-IR, trim by priority) | `director.rs` | fastvideo-rs `crates/fastvideo-upsampler` (`director.rs`, `assemble.rs`), the owner's TypeScript spec |
| `opening` (restate the motion in progress) and `cut` (scene jump) | `director.rs` | unreel-cloudflare `src/stream/upsampler.ts` |
| direction queue, moderation, merge into one direction per segment | `steer.rs` | unreel-cloudflare `src/stream/steering.ts` |
| the loop: poll, submit, plan ahead, pause, events | `story.rs` | unreel-cloudflare `src/stream/engine.ts` |
| chaining on the last frame (`fl2v` on the h3 engine) | `h3seg.rs`, `serve.rs` | this repo (fv-serve's H3 segments do not keep their anchor: docs/runs/2026-12-05-runpod-6000s-every-model) |

## The loop (one thread per stream, on the pod)

1. **poll** the renders in flight; a finished clip is `segment.ready` (its MP4 is mirrored to
   R2 with the audio edges faded, like every segment);
2. **submit** the first planned segment. With `last_frame` continuity a clip is conditioned
   on the last frame of the one before, so one is in flight at a time; the first segment, a
   segment the LLM marked `cut`, and the segment after a failed one render from text
   (`continuity.reanchor`);
3. **plan** the next segment while the last renders (`lookahead`, default 2): the queued
   directions merge into ONE direction (the owner's win; crowd directions are grouped by
   text and voted), the showrunner writes the segment as a strict JSON object of entity
   **ids** plus opening / action / camera / lighting / audio / music / dialogue / cut, and
   code splices each entity's canonical descriptor in word for word. The LLM never writes
   appearance, so faces and wardrobe do not drift. A failed or timed-out LLM call (two hedged
   requests, 30 s) falls back to the direction's text, else the last prompt, else the
   premise: the stream never waits on the LLM, and the fallback is recorded as such.

The stream **pauses** while `bufferSegments` (default 2) finished clips are unwatched: the
page tells the pod how many it has played (`ack`), so a closed tab does not spend the GPU.
It stops itself after 900 s without a request (`STUDIO_STORY_IDLE_S`) and ends at
`maxSegments` (default 60).

## API (pod, and `/api/story…` on the Worker with the same bodies)

```http
POST   /story                      create (201: the stream)
GET    /story                      the streams on this pod
GET    /story/{id}                 state, world (the registry as it grew), segments, queue length
GET    /story/{id}/events?since=N  {events, last}: the event log from sequence N
POST   /story/{id}/directions      {text (≤ 500), channel?: api|web|sms|whatsapp|email, sender?} → 202
POST   /story/{id}/ack             {watched: N}   segments the page has played
DELETE /story/{id}                 stop; the stream and its segments are dropped
```

```json
{
  "title": "Harbor Lights",
  "world": {
    "premise": "Noir thriller. Mara has one night to smuggle her brother out of a rain-soaked port.",
    "style": "35mm film, anamorphic, sodium-vapour light, heavy rain.",
    "entities": [
      {"id": "mara", "kind": "character", "name": "Mara", "descriptor": "a wiry woman in her thirties, cropped silver hair, oil-stained green flight jacket"},
      {"id": "harbor", "kind": "location", "name": "the harbor", "descriptor": "a rain-slick stone harbor at night, fishing boats knocking together"}
    ]
  },
  "generation": {"model": "h3-plug4", "continuity": "last_frame", "segmentSeconds": 5, "lookahead": 2,
                 "bufferSegments": 2, "maxSegments": 60, "upsample": true, "resolution": "480p",
                 "aspectRatio": "16:9", "seed": 7, "memory": 12}
}
```

`script: [{text, upsample?}]` with `onScriptEnd: stop | loop | continue` plays beats instead of
a director stream (a beat with `upsample: false` is the prompt as written; steering is refused
in script mode). Events: `stream.started`, `direction.queued`, `direction.rejected`,
`direction.accepted {directionId, segmentIndex}` (it reached the generator), `segment.expanded
{by: llm | fallback | script | raw, prompt, summary, cut}`, `segment.expansion_failed`,
`entity.added`, `segment.submitted`, `segment.ready {videoUrl}` (play it), `segment.failed`,
`continuity.reanchor`, `stream.paused`, `stream.resumed`, `stream.ended`, `stream.stopped`.

Models: an h3-engine model that does text to video and first-frame to video (`h3-plug4`,
`h3-turbo4`, `h3-turbo8`, `h3`, `h3-cfg`). A segment is at least 124 frames (5.2 s). Clips are
rendered tens of seconds each, slower than playback: `lookahead` and `bufferSegments` hide it
only once the stream is ahead.

## Not built (what the same design has elsewhere)

- **The page.** There is no Story mode in the Studio page yet; the API is complete and the
  existing Segments player (two `<video>` elements alternating) is what plays `segment.ready`
  URLs. Nothing in the page calls `/api/story` yet.
- **Other renderers.** Only the h3-engine chain. fv-serve models (`native` continuity, causal
  rollouts), `overlap` (video context), keyframe planning and the drift guard are unreel's and
  are not here. The renderer is a trait (`story::Renderer`).
- **The premise digest** (fastvideo-rs condenses a premise over the LLM's context into a series
  bible): here the premise is cut at a paragraph to 24 000 characters. **Tokenizer limits** (characters here).
- **Crowd channels** (SMS, WhatsApp, email intake and the `JOIN code` grammar), Llama Guard and the
  LLM merge of several crowd candidates: `steer.rs` takes `channel` and `sender` and merges
  deterministically; the blocklist is `STUDIO_STORY_BLOCKLIST` (empty by default).
- **State is in memory**: a pod restart ends its streams. No streamer container: the page plays the
  clips back to back (holds, slow-down and WHIP publishing are unreel's streamer).
- **Not run on a pod with real weights.** The engine, the showrunner and the routes are tested
  (unit tests with a fake LLM and renderer, an HTTP test through the real pod server with no
  engine); the llama sidecar's JSON-schema answers and the h3 chain through the engine have
  each been run on a pod (docs/runs), together they have not.
