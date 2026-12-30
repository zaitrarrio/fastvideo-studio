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
   appearance, so faces and wardrobe do not drift. When an answer leaves the ids out, the
   entities its text names are added, and on a take that goes on the last segment's place
   (and cast, when nobody is named) carry over. The LLM sees one line per past segment and
   only the newest one in full; every field and list has a length limit in the schema; an
   answer that tells one of the last six beats again is asked for again (twice at most) with a
   turn to take (someone arrives, another place, something unplanned) and without the old text. A failed or timed-out LLM call (two hedged
   requests, 30 s) falls back to the direction's text (with the descriptors of who and where), else the last prompt, else the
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

The weights come first. On the Worker, `POST /api/story` looks at the model's warm-up
(`GET /warm/<model>` on the pod; `POST /warm` starts one only when the pod has none, and the pod
answers a finished warm-up it still holds rather than starting it again) and answers 503 naming
the phase while the weights are still
downloading, staging or loading, so a story is never opened on a cold model to sit idle through a
130 GB fetch; the page starts the warm-up itself (`POST /api/pod/warm`, polled through
`GET /api/pod/warm/<model>`) and shows "Downloading weights for h3-base: 40 GB of 130 GB, …" until
it is ready, and only then "Starting…" (`docs/pod-mode.md` "Downloading weights is a state").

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
`h3-turbo4`, `h3-turbo8`, `h3`, `h3-cfg`), or a fastvideo-rs model that does text to video and that
fv-serve can chain (its segment session takes a causal model, `sfwan21-1.3b`, marked `causal` in the
catalog, or a clip model that does image to video; fastvideo-rs `SegPath::of`). The text-only clip
models `fasth3-trim-nvfp4`, `fasth3-v2-nvfp4`, `wan14b-plug-4step` and `fastwan21-1.3b` stream live
but do not chain: fv-serve answers 400 "can neither stream causally nor build image-anchored clips"
(seen for all four on an RTX PRO 6000 pod, 2026-12-12; the first three's live streams played), so the page marks them "not causal and no image-to-video task"
(`catalog.js` `segmentsOk`, `studio/tests/modes.test.mjs`). FastH3 V2 / V1 / Trim on the h3 engine are text to video
only and cannot chain: on the page a story or segments mode dims such a card with the reason ("no
first-frame task"), the Start button says "Pick another model (FastH3 V2 · 8 steps: no
first-frame task)", and picking the mode on such a model moves to the family's first model that
fits (2026-12-10, reported as "h3-rs models always disabled"). A segment is at least 124 frames (5.2 s). Clips are
rendered tens of seconds each, slower than playback: `lookahead` and `bufferSegments` hide it
only once the stream is ahead.

## Developing the bible (the Worker, no pod)

The Story form can write the world from a premise. `GET /api/story/writers` says who writes:
`{available, provider, model, why}`, from the Worker's own keys (`ANTHROPIC_API_KEY`, then
`OPENAI_API_KEY`, then `GROQ_API_KEY`; the variables `WRITER_PROVIDER` / `WRITER_MODEL` pick the
default, a request may name its own `provider` / `model`). Without a key the button is off and
the route answers 503.

```http
GET  /api/story/writers              {available, provider?, model?, why}
POST /api/story/bible                {premise (≤ 50 000), genre?, tone?, style?, provider?, model?}
                                     → {bible: {title, logline, synopsis, style, cards: [...]}, provider, model, usage}
```

A card is `{id, kind: character | location | prop, name, descriptor, notes}`. The model is told
what the engine does with it (`studio/bible.js` `DEVELOP_SYSTEM`): the descriptor is spliced after
the name word for word into every segment prompt, so it is 15–40 words of what the camera sees;
`notes` (backstory, arc) are for the writers and never reach the pod; the synopsis never reaches
the video model either. Ids are slugged and unique across kinds, empty descriptors are dropped,
every text is bounded (`LIMITS`), and a bible with no cast is a 502. The model's refusal is a 422,
a cut-off answer a 502, the provider's own status otherwise.

On the page (`studio/web/js/app.js`): premise, genre and tone, **Develop the bible**, then the
logline, the synopsis (foldable, **Add to the premise**), the style, and one editor per card
(name, id, descriptor, notes, Remove) grouped as Cast / Locations / Props with an **Add** per
group; development replaces the cards (**Undo** brings the previous set back). Cards can also be
pasted as `id | kind | name | descriptor` lines. Everything is kept in localStorage
(`studio.story.bible`) and sent to the pod as `world.entities` (four fields, no notes) when the
story starts. The headless flow (`screenshot.cjs --story`) develops a mock bible, edits, removes,
adds and imports cards, reloads, and checks what the mock pod received.

## Also built

- **The premise digest** (`director::digest_premise`, fastvideo-rs's series-bible condensation): a premise over
  24 000 characters is condensed once at the start by the prompt model, piece by piece (30 000 characters) and once
  more over the joined pieces; on a failure the premise's head is cut to the budget (`world.digested` says which).
- **Native continuity** (`generation.continuity: "native"`, the default for a fastvideo-rs model): the story renders
  on fv-serve's segment session (`PodFvRenderer`): not serial (up to `lookahead` in flight), a direction asks for a
  `recache`, a cut for a `reset`, the first segment is a reset, a failed segment does not break the stream, and the
  session closes when the story ends. LTX continues the shot and carries audio; a causal model is one rollout.
  An h3-engine model takes `last_frame` (or `none`).
- **Crowd steering over Twilio** (Worker `POST /api/channels/twilio`, off unless `TWILIO_AUTH_TOKEN` is set;
  `PUBLIC_BASE_URL` is the URL Twilio signs, `STORY_ALLOWED_SENDERS` limits who): `JOIN <code>` binds a sender to
  the stream with that code (its `steering.code`), any text then steers, `<code>: text` steers once, `LEAVE`
  unbinds; the signature is checked (HMAC-SHA1), senders are stored and sent to the pod hashed.
- **Snapshots and resume**: the pod saves `story-snapshots/<id>.json` to the bucket as the stream goes on;
  `GET /story/snapshots` lists them and `POST /story {"resume": id}` starts a new story from one (the world, the
  cast as it grew, the ledger numbered on; the first segment renders from text, the old last frame is gone with
  the pod). The page lists them above the form.
- **The page**: a Story mode (`studio/web/js/story.js`, tests in `studio/tests/story.test.mjs`; a headless-Chromium
  flow against a mock pod: `node studio/tests/screenshot.cjs --story`): the world bible form, steering, the player
  (two `<video>` elements, the next ready segment loads while one plays, `ack` as each ends), the event log, a
  reload follows the story the pod still runs.

## Not built

- **Overlap, keyframes and the drift guard** (unreel's other continuity levels): `overlap` needs a clip model that
  takes video context (the h3 engine's `continue` input is the candidate), keyframes an image model and an end-frame
  renderer, the drift guard a luma check on the last frame. The renderer is a trait (`story::Renderer`): each is a
  renderer or an option, none is built.
- **Tokenizer limits** (the prompt limit is in characters), vision for the opening (the first image).
- **Email and Meta WhatsApp intake**, Llama Guard and the LLM merge of several crowd candidates (`steer.rs` merges
  deterministically; the blocklist is `STUDIO_STORY_BLOCKLIST`, empty by default).
- **A streamer container**: the page plays the clips back to back; no holds, slow-down or WHIP publishing of the
  story as one feed.
- **Run on a pod** (docs/runs/2026-12-06-runpod-6000s-story): the h3 chain with the prompt model (three stories, eleven
  segments) and LTX on native continuity (one story, three segments, seamless) have run; snapshots / resume, the page
  against the real Worker, the Twilio route and the premise digest have not (tests with fakes only).
