// The writers' room (studio/bible.js, studio/llm.js): the bible's shape, the request's checks,
// who writes, and one development against a fake Anthropic API and a fake OpenAI API.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { normalizeBible, entitiesOf, checkDevelopBody, writers, develop, DEVELOP_SCHEMA, LLMError } from "../bible.js";
import { resolve, parseJson, MODEL } from "../llm.js";

const DEV = {
  title: "Harbor Lights", logline: "One night to get her brother out.", synopsis: "Mara...\n\nThe port...", style: "35mm film, sodium-vapour light",
  cast: [{ id: "Mara", name: "Mara", descriptor: "a wiry woman in her thirties, cropped silver hair, oil-stained green flight jacket", notes: "The smuggler." },
    { id: "mara", name: "Tom", descriptor: "a gaunt young man, shaved head, a grey blanket over his shoulders", notes: "Her brother." },
    { id: "", name: "", descriptor: "", notes: "nothing" }],
  locations: [{ id: "the harbor!", name: "the harbor", descriptor: "a rain-slick stone harbor at night, fishing boats knocking together", notes: "" }],
  props: [{ id: "mara", name: "the ledger", descriptor: "a water-stained red ledger", notes: "" }],
};

describe("the bible", () => {
  test("normalised: ids slugged and unique across kinds, kinds set, empty cards dropped, text bounded", () => {
    const b = normalizeBible({ ...DEV, title: "  Harbor\n Lights  ", synopsis: "x".repeat(7000) });
    assert.equal(b.title, "Harbor Lights");
    assert.equal(b.synopsis.length, 6000);
    assert.deepEqual(b.cast.map((c) => [c.id, c.kind, c.name]), [["mara", "character", "Mara"], ["mara-2", "character", "Tom"]]);
    assert.deepEqual(b.locations.map((c) => c.id), ["the-harbor"]);
    assert.deepEqual(b.props.map((c) => c.id), ["mara-3"]);
    assert.equal(b.cast[0].notes, "The smuggler.");
    // The engine's entities: the four fields it takes, in cast, locations, props order.
    assert.deepEqual(entitiesOf(b)[2], { id: "the-harbor", kind: "location", name: "the harbor", descriptor: DEV.locations[0].descriptor });
    assert.equal(entitiesOf(b).length, 4);
    assert.deepEqual(normalizeBible({}).cast, []);
    assert.equal(normalizeBible({ cast: [{ descriptor: "a man" }] }).cast[0].name, "character 1");
  });

  test("the schema is strict: every field required, no extras", () => {
    assert.equal(DEVELOP_SCHEMA.additionalProperties, false);
    assert.deepEqual(DEVELOP_SCHEMA.required, ["title", "logline", "synopsis", "style", "cast", "locations", "props"]);
    assert.deepEqual(DEVELOP_SCHEMA.properties.cast.items.required, ["id", "name", "descriptor", "notes"]);
  });

  test("the request: a premise, optional genre / tone / style, provider and model as a choice", () => {
    assert.throws(() => checkDevelopBody(null), /JSON object/);
    assert.throws(() => checkDevelopBody({ premise: " " }), /premise is required/);
    assert.throws(() => checkDevelopBody({ premise: "x".repeat(50_001) }), /over 50,000/);
    assert.throws(() => checkDevelopBody({ premise: "x", genre: 5 }), /genre must be a string/);
    assert.throws(() => checkDevelopBody({ premise: "x", style: "s".repeat(601) }), /style is over 600/);
    assert.deepEqual(checkDevelopBody({ premise: " Noir. ", tone: "dry" }), { premise: "Noir.", genre: "", tone: "dry", style: "" });
    assert.deepEqual(checkDevelopBody({ premise: "x", provider: "openai" }).choice, { provider: "openai", model: undefined });
  });

  test("who writes: auto takes the first key in order; a named provider without its key is off, never another", () => {
    assert.deepEqual(writers({}), { available: false, why: "no writer has a key (ANTHROPIC_API_KEY, OPENAI_API_KEY or GROQ_API_KEY)" });
    assert.deepEqual(writers({ GROQ_API_KEY: "g", OPENAI_API_KEY: "o" }), { available: true, provider: "openai", model: "gpt-6.2-sol", why: "auto → openai" });
    assert.equal(writers({ ANTHROPIC_API_KEY: "a", OPENAI_API_KEY: "o" }).model, MODEL);
    assert.equal(resolve({ OPENAI_API_KEY: "o" }, { provider: "anthropic" }).off, true);
    assert.deepEqual(resolve({ OPENAI_API_KEY: "o", WRITER_PROVIDER: "openai", WRITER_MODEL: "gpt-x" }), { provider: "openai", model: "gpt-x", why: "chosen" });
    assert.throws(() => resolve({}, { provider: "bing" }), /provider is one of/);
    assert.throws(() => resolve({}, { model: "bad model name" }), /model: 1 to 100/);
    assert.deepEqual(parseJson("Here you go:\n```json\n{\"a\":1}\n```"), { a: 1 });
    assert.throws(() => parseJson("nope"), LLMError);
  });

  test("develop on Claude: the Anthropic Messages API with structured output, the answer normalised", async () => {
    const calls = [];
    const fetch = async (url, init) => {
      calls.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ id: "msg_1", type: "message", role: "assistant", model: MODEL, stop_reason: "end_turn", stop_details: null,
        content: [{ type: "thinking", thinking: "" }, { type: "text", text: JSON.stringify(DEV) }], usage: { input_tokens: 900, output_tokens: 400 } }), { status: 200, headers: { "Content-Type": "application/json" } });
    };
    const env = { ANTHROPIC_API_KEY: "sk-ant-test", __fetch: fetch };
    const out = await develop(env, checkDevelopBody({ premise: "Noir thriller. Mara has one night to smuggle her brother out of a rain-soaked port.", genre: "noir" }));
    assert.equal(out.provider, "anthropic");
    assert.equal(out.model, MODEL);
    assert.deepEqual(out.usage, { input: 900, output: 400 });
    assert.equal(out.bible.title, "Harbor Lights");
    assert.equal(out.bible.cast.length, 2);
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /^https:\/\/api\.anthropic\.com\/v1\/messages/);
    const h = new Headers(calls[0].headers);
    assert.ok([h.get("x-api-key"), h.get("authorization")].includes("sk-ant-test") || h.get("authorization") === "Bearer sk-ant-test", "the key goes in the request's auth header");
    assert.match(h.get("anthropic-beta"), /server-side-fallback-2026-07-01/);
    const b = calls[0].body;
    assert.equal(b.model, MODEL);
    assert.equal(b.fallbacks, "default");
    assert.deepEqual(b.thinking, { type: "adaptive" });
    assert.equal(b.output_config.effort, "high");
    assert.deepEqual(b.output_config.format, { type: "json_schema", schema: DEVELOP_SCHEMA });
    assert.match(b.system[0].text, /splices each card's "descriptor"/);
    assert.match(b.messages[0].content, /^Premise: Noir thriller/m);
    assert.match(b.messages[0].content, /^Genre: noir$/m);
  });

  test("develop on Claude: a refusal is 422, no cast is a 502, no key is 503", async () => {
    const refusal = async () => new Response(JSON.stringify({ type: "message", role: "assistant", stop_reason: "refusal", stop_details: { type: "refusal", category: null, explanation: "no" }, content: [], usage: {} }), { status: 200, headers: { "Content-Type": "application/json" } });
    await assert.rejects(develop({ ANTHROPIC_API_KEY: "k", __fetch: refusal }, { premise: "x" }), (e) => e instanceof LLMError && e.status === 422 && /declined/.test(e.message));
    const empty = async () => new Response(JSON.stringify({ type: "message", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify({ ...DEV, cast: [] }) }], usage: {} }), { status: 200, headers: { "Content-Type": "application/json" } });
    await assert.rejects(develop({ ANTHROPIC_API_KEY: "k", __fetch: empty }, { premise: "x" }), (e) => e.status === 502 && /no cast/.test(e.message));
    await assert.rejects(develop({}, { premise: "x" }), (e) => e.status === 503 && /no model/.test(e.message));
    await assert.rejects(develop({ OPENAI_API_KEY: "o" }, { premise: "x", choice: { provider: "anthropic" } }), (e) => e.status === 503 && /ANTHROPIC_API_KEY is not set/.test(e.message));
  });

  test("develop on OpenAI: Chat Completions with a strict json_schema; a 429 keeps its status", async () => {
    const calls = [];
    const fetch = async (url, init) => {
      calls.push({ url: String(url), auth: init.headers.Authorization, body: JSON.parse(init.body) });
      if (calls.length > 1) return new Response(JSON.stringify({ error: { message: "slow down" } }), { status: 429 });
      return new Response(JSON.stringify({ choices: [{ finish_reason: "stop", message: { role: "assistant", content: `\`\`\`json\n${JSON.stringify(DEV)}\n\`\`\`` } }], usage: { prompt_tokens: 10, completion_tokens: 20 } }), { status: 200 });
    };
    const env = { OPENAI_API_KEY: "sk-o", __fetch: fetch };
    const out = await develop(env, { premise: "x" });
    assert.equal(out.provider, "openai");
    assert.deepEqual(out.usage, { input: 10, output: 20 });
    assert.equal(calls[0].url, "https://api.openai.com/v1/chat/completions");
    assert.equal(calls[0].auth, "Bearer sk-o");
    assert.deepEqual(calls[0].body.response_format, { type: "json_schema", json_schema: { name: "bible", strict: true, schema: DEVELOP_SCHEMA } });
    assert.equal(calls[0].body.messages[0].role, "developer");
    await assert.rejects(develop(env, { premise: "x" }), (e) => e.status === 429 && /OpenAI answered 429: slow down/.test(e.message));
  });
});
