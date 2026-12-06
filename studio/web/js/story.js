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

// Script beats, one per line; a leading `! ` marks a beat used as the prompt as written.
export function parseScript(text) {
  return String(text || "").split("\n").map((l) => l.trim()).filter(Boolean).map((l) => (l.startsWith("! ") ? { text: l.slice(2).trim(), upsample: false } : { text: l }));
}

// The POST /api/story body, or {error}.
export function storyBody(f) {
  const premise = String(f.premise || "").trim();
  if (!premise) return { error: "Write the premise (the world bible) first." };
  const cast = parseCast(f.cast);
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
  if (!v) return "No story. Write the premise, list the cast and press Start story: the next segment is planned while the last renders, and each one continues the last frame.";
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
