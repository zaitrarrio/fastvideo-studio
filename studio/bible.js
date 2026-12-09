// The writers' room of Story mode (docs/story-streams.md "Developing the
// bible"): a premise becomes a world bible the story engine takes, developed
// by a hosted model through llm.js. No DOM, no pod: the Worker runs it
// (`POST /api/story/bible`) and tests/bible.test.mjs holds it.
//
// The engine's world is `{premise, style, entities: [{id, kind, name,
// descriptor}]}` (worker-rs director.rs): the director's prompt model refers
// to entities by id and the Rust code splices "Name: descriptor" into every
// segment the entity is in, word for word. So the bible's cards carry the
// engine's fields plus `notes` (what the card is for the story), which the
// page keeps and the premise carries, and the engine never reads.
import * as L from "./llm.js";

export { LLMError } from "./llm.js";

const str = { type: "string" };
const arr = (items) => ({ type: "array", items });
const obj = (properties) => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false });
const CARD = obj({ id: str, name: str, descriptor: str, notes: str });

export const DEVELOP_SCHEMA = obj({ title: str, logline: str, synopsis: str, style: str, cast: arr(CARD), locations: arr(CARD), props: arr(CARD) });

export const LIMITS = { premise: 50_000, genre: 200, tone: 200, style: 600, title: 200, name: 80, descriptor: 600, notes: 600, logline: 600, synopsis: 6000, cards: 24 };
export const ID_RE = /^[a-z0-9_-]{1,40}$/;

const DEVELOP_SYSTEM = `You are the head writer of a studio whose stories are generated live, segment by segment, by a video model. From a premise you develop the world bible the story engine runs on: a title, a logline, a synopsis, a style line, and the cast, locations and props as cards.

How the engine uses the bible:
- Each segment is a clip of about five seconds, rendered from a prompt that a prompt model writes from the story so far and the viewers' directions. The segments chain: each continues the last frame of the one before.
- The prompt model refers to people, places and props only by their card id. The engine then splices each card's "descriptor" into the prompt word for word, after the card's name ("Mara: a wiry woman in her thirties, cropped silver hair, oil-stained green flight jacket"). The descriptor is the only appearance the video model ever reads, so it must be a complete, concrete visual description in one noun phrase: species or age, build, face, hair, wardrobe and signature features for a character; architecture, materials, time of day and light for a location; what it looks like and its state for a prop. 15 to 40 words, present tense, no name inside it, no backstory, nothing that changes from scene to scene.
- "style" is appended to every segment's prompt as written: the look, lens, palette and light in one line (for example "35mm film, anamorphic, sodium-vapour light, heavy rain"), at most 80 words.
- "notes" is for the writers, not the video model: who the character is to the story, what the place or object means. One or two sentences.
- "synopsis" is the story the prompt model steers by: the situation, what is at stake, how it may unfold. It may be several paragraphs; it never reaches the video model.

Keep the cast small (two to five named characters) and the locations few and visually distinct from one another: the video model keeps people and places consistent best when there are few of them and they look different. Props only where the story turns on them. Ids are short, lowercase, letters, digits, _ and - only, unique across cast, locations and props. Write the whole bible in the premise's language.`;

const slug = (s, fallback) => (String(s || "").toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || fallback);
const text = (s, n) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);
const prose = (s, n) => String(s ?? "").trim().slice(0, n);

/** A developed bible with ids made unique and fields bounded: what the page shows as cards. */
export function normalizeBible(dev) {
  const seen = new Set();
  const uid = (id, fb) => { const base = slug(id, fb); let x = base, k = 2; while (seen.has(x)) x = `${base.slice(0, 36)}-${k++}`; seen.add(x); return x; };
  const cards = (list, kind, p) => (Array.isArray(list) ? list : []).slice(0, LIMITS.cards)
    .map((c, i) => ({ id: uid(c?.id || c?.name, `${p}${i + 1}`), kind, name: text(c?.name, LIMITS.name) || `${kind} ${i + 1}`, descriptor: text(c?.descriptor, LIMITS.descriptor), notes: text(c?.notes, LIMITS.notes) }))
    .filter((c) => c.descriptor);
  return {
    title: text(dev?.title, LIMITS.title), logline: text(dev?.logline, LIMITS.logline), synopsis: prose(dev?.synopsis, LIMITS.synopsis), style: text(dev?.style, LIMITS.style),
    cast: cards(dev?.cast, "character", "c"), locations: cards(dev?.locations, "location", "l"), props: cards(dev?.props, "prop", "p"),
  };
}

/** The engine's `world.entities` for a bible's cards (the page sends these). */
export function entitiesOf(bible) {
  return [...(bible.cast || []), ...(bible.locations || []), ...(bible.props || [])].map((c) => ({ id: c.id, kind: c.kind, name: c.name, descriptor: c.descriptor }));
}

/** The request of `POST /api/story/bible`, checked; throws LLMError(400). */
export function checkDevelopBody(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new L.LLMError("the body must be a JSON object", 400);
  const premise = typeof body.premise === "string" ? body.premise.trim() : "";
  if (!premise) throw new L.LLMError("premise is required", 400);
  if (premise.length > LIMITS.premise) throw new L.LLMError(`premise is over ${LIMITS.premise.toLocaleString("en")} characters`, 400);
  const opt = (k) => {
    const v = body[k];
    if (v == null || v === "") return "";
    if (typeof v !== "string") throw new L.LLMError(`${k} must be a string`, 400);
    if (v.length > LIMITS[k]) throw new L.LLMError(`${k} is over ${LIMITS[k]} characters`, 400);
    return v.trim();
  };
  const out = { premise, genre: opt("genre"), tone: opt("tone"), style: opt("style") };
  if (body.provider != null || body.model != null) out.choice = { provider: body.provider == null ? undefined : String(body.provider), model: body.model == null ? undefined : String(body.model) };
  return out;
}

/** Who would write for this Worker: `{available, provider?, model?, why}` (`GET /api/story/writers`). */
export function writers(env) {
  const r = L.resolve(env);
  return r.off ? { available: false, why: r.why } : { available: true, provider: r.provider, model: r.model, why: r.why };
}

/**
 * Develop a bible from a premise. `req` is `checkDevelopBody`'s answer.
 * Returns `{bible, provider, model}`; throws LLMError (503 with no key, 422 on
 * a refusal, 502 on a failed call).
 */
export async function develop(env, req) {
  const r = L.resolve(env, req.choice || {});
  if (r.off) throw new L.LLMError(`The writers' room has no model: ${r.why}.`, 503);
  const client = L.client(env, r);
  const user = [`Premise: ${req.premise}`, `Genre: ${req.genre || "the premise's own"}`, `Tone: ${req.tone || "the premise's own"}`, `Visual style: ${req.style || "the writer's choice, fitting the premise"}`].join("\n");
  const { value, usage } = await client.structured({ system: DEVELOP_SYSTEM, user, schema: DEVELOP_SCHEMA, name: "bible", effort: "high" });
  const bible = normalizeBible(value);
  if (!bible.cast.length) throw new L.LLMError("the writer returned no cast; try again or rephrase the premise");
  return { bible, provider: r.provider, model: r.model, usage: usage ? { input: usage.input_tokens ?? usage.prompt_tokens, output: usage.output_tokens ?? usage.completion_tokens } : undefined };
}
