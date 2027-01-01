// The hosted writer of live streams (studio/livewriter.js) against a fake Claude.
import { test } from "node:test";
import assert from "node:assert/strict";
import { resolve, claudeSchema, parseRequest, complete, DEFAULT_MODEL } from "../livewriter.js";
import { LLMError } from "../llm.js";

const SCHEMA = { type: "object", additionalProperties: false, required: ["action", "ids", "maxLength"], properties: {
  action: { type: "string", maxLength: 400 }, ids: { type: "array", maxItems: 8, items: { type: "string", maxLength: 40 } }, maxLength: { type: "string" } } };
const BODY = { model: "x", max_tokens: 1000, temperature: 0.8, response_format: { type: "json_schema", json_schema: { name: "segment", strict: true, schema: SCHEMA } },
  messages: [{ role: "system", content: "You direct." }, { role: "user", content: "Next." }] };
const fake = (answer, seen = [], status = 200) => async (url, init) => {
  seen.push({ url: String(url), body: JSON.parse(init.body) });
  return new Response(JSON.stringify(answer), { status, headers: { "content-type": "application/json" } });
};
const said = (over = {}) => ({ id: "m", type: "message", role: "assistant", content: [{ type: "text", text: '{"action":"runs"}' }], stop_reason: "end_turn", usage: { input_tokens: 9, output_tokens: 5, cache_read_input_tokens: 7 }, ...over });

test("who writes: off without the key, when set to local, or on an id that is not Claude's", () => {
  assert.equal(resolve({}).off, true);
  assert.equal(resolve({ ANTHROPIC_API_KEY: "k", LIVE_WRITER_MODEL: "local" }).off, true);
  assert.equal(resolve({ ANTHROPIC_API_KEY: "k", LIVE_WRITER_MODEL: "gpt" }).off, true);
  assert.deepEqual(resolve({ ANTHROPIC_API_KEY: "k" }), { model: DEFAULT_MODEL });
});

test("length limits leave the schema for the descriptions; a property of that name stays", () => {
  const s = claudeSchema(SCHEMA);
  assert.deepEqual(s.properties.action, { type: "string", description: "At most 400 characters." });
  assert.deepEqual(s.properties.ids, { type: "array", items: { type: "string", description: "At most 40 characters." }, description: "At most 8 items." });
  assert.deepEqual(s.properties.maxLength, { type: "string" });
  assert.deepEqual(s.required, SCHEMA.required);
});

test("only the director's calls are taken", () => {
  const no = (over) => assert.throws(() => parseRequest({ ...BODY, ...over }), (e) => e instanceof LLMError && e.status === 400);
  no({ stream: true }); no({ messages: [BODY.messages[1]] }); no({ response_format: { type: "json_object" } });
  no({ messages: [BODY.messages[0], { role: "user", content: [{ type: "image_url" }] }] });
  no({ messages: [BODY.messages[0], { role: "user", content: "x".repeat(200_001) }] });
  assert.equal(parseRequest({ ...BODY, max_tokens: 1e9 }).maxTokens, 4000);
});

test("one call, in the chat-completions shape: no sampling, the system prompt cached", async () => {
  const seen = [];
  const v = await complete({ ANTHROPIC_API_KEY: "k", __fetch: fake(said(), seen) }, BODY);
  assert.equal(v.choices[0].message.content, '{"action":"runs"}');
  assert.deepEqual(v.usage, { prompt_tokens: 9, completion_tokens: 5, cached_tokens: 7 });
  const b = seen[0].body;
  assert.equal(seen.length, 1);
  assert.equal(b.model, DEFAULT_MODEL);
  assert.equal("temperature" in b, false);
  assert.deepEqual(b.thinking, { type: "disabled" });
  assert.equal(b.system[0].cache_control.type, "ephemeral");
  assert.equal(b.output_config.format.schema.properties.action.maxLength, undefined);
});

test("a model that always thinks gets low effort and room for it", async () => {
  const seen = [];
  await complete({ ANTHROPIC_API_KEY: "k", LIVE_WRITER_MODEL: "claude-sonnet-5-6", __fetch: fake(said(), seen) }, BODY);
  assert.equal(seen[0].body.output_config.effort, "low");
  assert.equal("thinking" in seen[0].body, false);
  assert.equal(seen[0].body.max_tokens, 4000);
});

test("failures keep a status and never answer half a segment", async () => {
  const env = (a, s) => ({ ANTHROPIC_API_KEY: "k", __fetch: fake(a, [], s) });
  await assert.rejects(complete(env(said({ stop_reason: "max_tokens" })), BODY), { status: 502 });
  await assert.rejects(complete(env(said({ stop_reason: "refusal" })), BODY), { status: 422 });
  await assert.rejects(complete(env({ type: "error", error: { type: "rate_limit_error", message: "slow" } }, 429), BODY), { status: 429 });
  await assert.rejects(complete({}, BODY), { status: 503 });
});
