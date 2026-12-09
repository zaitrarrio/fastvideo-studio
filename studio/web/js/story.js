// Story mode helpers (docs/story-streams.md): the world-bible form → the request, the segments to
// play, the one-line texts. No DOM here, so tests/story.test.mjs holds them.

const KINDS = ["character", "location", "prop"];

// The cast, one entity per line: `id | kind | name | descriptor` (kind may be left out: character).
// Returns {entities, error}.
export function parseCast(text) {
  const entities = [];
  const seen = new Set();
  for (const [n, raw] of String(text || "").split("\n").entries()) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const parts = line.split("|").map((p) => p.trim());
    let [id, kind, name, ...rest] = parts;
    let descriptor = rest.join(" | ");
    if (parts.length === 3) { [id, name, descriptor] = parts; kind = "character"; }
    else if (parts.length < 3) return { entities: [], error: `Cast line ${n + 1}: id | kind | name | descriptor` };
    if (!/^[a-z0-9_-]{1,40}$/.test(id)) return { entities: [], error: `Cast line ${n + 1}: the id is 1 to 40 of a-z 0-9 _ -` };
    if (!KINDS.includes(kind)) return { entities: [], error: `Cast line ${n + 1}: the kind is character, location or prop` };
    if (!name || !descriptor) return { entities: [], error: `Cast line ${n + 1}: a name and a descriptor are required` };
    if (seen.has(id)) return { entities: [], error: `Cast line ${n + 1}: the id ${id} is used twice` };
    seen.add(id);
    entities.push({ id, kind, name, descriptor });
  }
  return { entities, error: "" };
}

// The bible's cards (the writers' room's answer, or hand-written): `{id, kind, name, descriptor,
// notes?}` each. The engine takes the first four (`world.entities`); `notes` stays on the page.
// Returns {entities, error}, with the same rules as the text form, the error naming the card.
export function castFromCards(cards) {
  const entities = [];
  const seen = new Set();
  for (const [n, c] of (Array.isArray(cards) ? cards : []).entries()) {
    const who = `${KIND_LABEL[c?.kind] || "Card"} ${n + 1}${c?.name ? ` (${c.name})` : ""}`;
    const id = String(c?.id || "").trim(), name = String(c?.name || "").trim(), descriptor = String(c?.descriptor || "").trim();
    if (!id && !name && !descriptor) continue; // an empty card is skipped
    if (!/^[a-z0-9_-]{1,40}$/.test(id)) return { entities: [], error: `${who}: the id is 1 to 40 of a-z 0-9 _ -` };
    if (!KINDS.includes(c.kind)) return { entities: [], error: `${who}: the kind is character, location or prop` };
    if (!name) return { entities: [], error: `${who}: a name is required` };
    if (!descriptor) return { entities: [], error: `${who}: a descriptor is required (what the video model sees)` };
    if (descriptor.length > 600) return { entities: [], error: `${who}: the descriptor is over 600 characters` };
    if (seen.has(id)) return { entities: [], error: `${who}: the id ${id} is used twice` };
    seen.add(id);
    entities.push({ id, kind: c.kind, name, descriptor });
  }
  return { entities, error: "" };
}
const KIND_LABEL = { character: "Character", location: "Location", prop: "Prop" };

// The cards of a developed bible (`POST /api/story/bible`'s answer), cast then locations then props.
export function cardsOf(bible) {
  return [...(bible?.cast || []), ...(bible?.locations || []), ...(bible?.props || [])].map((c) => ({ id: c.id, kind: c.kind, name: c.name, descriptor: c.descriptor, notes: c.notes || "" }));
}

// An id for a card from its name: lowercase, `-` between words, unique among `taken`.
export function idFor(name, taken = []) {
  const base = String(name || "").toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 36) || "card";
  let id = base, k = 2;
  while (taken.includes(id)) id = `${base}-${k++}`;
  return id;
}

// Script beats, one per line; a leading `! ` marks a beat used as the prompt as written.
export function parseScript(text) {
  return String(text || "").split("\n").map((l) => l.trim()).filter(Boolean).map((l) => (l.startsWith("! ") ? { text: l.slice(2).trim(), upsample: false } : { text: l }));
}

// The POST /api/story body, or {error}.
export function storyBody(f) {
  const premise = String(f.premise || "").trim();
  if (!premise) return { error: "Write the premise (the world bible) first." };
  // The cast as cards (the page), or as `id | kind | name | descriptor` lines.
  const cast = Array.isArray(f.cast) ? castFromCards(f.cast) : parseCast(f.cast);
  if (cast.error) return { error: cast.error };
  const body = {
    title: String(f.title || "").trim() || undefined,
    world: { premise, style: String(f.style || "").trim(), entities: cast.entities },
    generation: {
      model: f.model, continuity: f.engine === "h3" ? "last_frame" : "native", segmentSeconds: Number(f.seconds) || 5,
      lookahead: Number(f.lookahead) || 2, bufferSegments: Number(f.buffer) || 2, maxSegments: Number(f.max) || 60,
      upsample: f.upsample !== false,
    },
  };
  if (f.resolution) body.generation.resolution = f.resolution;
  if (f.aspect) body.generation.aspectRatio = f.aspect;
  if (f.seed !== "" && f.seed != null && Number.isFinite(Number(f.seed))) body.generation.seed = Number(f.seed);
  const beats = parseScript(f.script);
  if (beats.length) { body.script = beats; body.onScriptEnd = f.onEnd || "stop"; }
  return body;
}

// The segments to play, in order: finished with a video.
export function playable(view) {
  return (view?.segments || []).filter((s) => s.status === "succeeded" && s.video_url);
}

export function storyText(v) {
  if (!v) return "No story. Write the premise, develop the bible (or write the cards yourself) and press Start story: the next segment is planned while the last renders, and each one continues the last frame.";
  const n = v.segments?.length || 0, ready = v.ready || 0, failed = (v.segments || []).filter((s) => s.status === "failed").length;
  const state = { running: "running", paused: "paused (play what is ready and it goes on)", stopped: "stopped", ended: "ended" }[v.state] || v.state;
  return `${v.title || v.id} · ${v.mode} · ${state}: ${n} segment${n === 1 ? "" : "s"}, ${ready} ready${failed ? `, ${failed} failed` : ""}${v.queued ? `, ${v.queued} direction${v.queued === 1 ? "" : "s"} waiting` : ""}.`;
}

const EVENT_TEXT = {
  "stream.started": () => "Started",
  "direction.queued": (d) => `Direction ${d.directionId} queued (${d.channel})`,
  "direction.rejected": (d) => `Direction refused: ${d.reason}`,
  "direction.accepted": (d) => `Direction ${d.directionId} goes into segment #${d.segmentIndex}`,
  "segment.expanded": (d) => `#${d.segmentIndex} planned${d.by === "fallback" ? " (prompt model unavailable: the direction as written)" : ""}${d.cut ? " · a cut" : ""}: ${String(d.summary || d.prompt || "").slice(0, 90)}`,
  "segment.expansion_failed": (d) => `#${d.segmentIndex}: the prompt model failed (${d.error})`,
  "entity.added": (d) => `New in the cast: ${d.name} (${d.kind})`,
  "segment.submitted": (d) => `#${d.segmentIndex} rendering${d.fromText ? " from text" : " from the last frame"}`,
  "segment.ready": (d) => `#${d.segmentIndex} ready`,
  "segment.failed": (d) => `#${d.segmentIndex} failed: ${d.error}`,
  "continuity.reanchor": (d) => `#${d.segmentIndex} starts afresh (${d.why})`,
  "stream.paused": () => "Paused: the clips ready are not played yet",
  "stream.resumed": () => "Resumed",
  "stream.ended": (d) => `Ended (${d.reason})`,
  "stream.stopped": () => "Stopped",
};

export function eventLine(e) {
  const f = EVENT_TEXT[e.type];
  return f ? f(e.data || {}) : e.type;
}
