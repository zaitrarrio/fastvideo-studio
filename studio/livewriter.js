// The hosted writer of live streams (docs/pod-mode.md): an OpenAI-compatible
// `/chat/completions` in front of Claude, for the director inside the pod's fv-serve. The pod
// calls it with its own per-pod token; the model key stays on this Worker (llm.js's rule).
// It answers the director's calls only: one system message, one user message (text), a strict
// JSON Schema or plain text.
// Not routed yet: worker.js does not serve it and pods keep their own writer.
import Anthropic from "@anthropic-ai/sdk";
import { LLMError } from "./llm.js";

/** The alias the pod sends as `model`; what really writes is `LIVE_WRITER_MODEL`. */
export const ALIAS = "studio-live-writer";
export const DEFAULT_MODEL = "claude-haiku-5-5";
/** A segment is due within seconds: give up before the director does (its timeout is 10 s). */
const CALL_MS = 9_000;
const MAX_BODY = 200_000;
/** Thinking, where a model always thinks, counts towards max_tokens: room for it beside the answer. */
const THINKING_ROOM = 3_000;
const MODEL_RE = /^claude-[a-z0-9-]{1,60}$/;

/** Who writes live streams: `{model}`, or `{off: true, why}` (then the pod's own writer does). */
export function resolve(env) {
  const want = String(env.LIVE_WRITER_MODEL || "").trim();
  if (want === "local") return { off: true, why: "LIVE_WRITER_MODEL is local" };
  if (!env.ANTHROPIC_API_KEY) return { off: true, why: "ANTHROPIC_API_KEY is not set on this Worker" };
  if (want && !MODEL_RE.test(want)) return { off: true, why: "LIVE_WRITER_MODEL is not a Claude model id" };
  return { model: want || DEFAULT_MODEL };
}

/**
 * The schema as Claude's structured outputs take it: no `maxLength` / `maxItems` (refused there),
 * each told in the field's description instead.
 */
export function claudeSchema(s) {
  if (Array.isArray(s)) return s.map(claudeSchema);
  if (!s || typeof s !== "object") return s;
  const { maxLength, maxItems, ...rest } = s;
  const out = {};
  for (const [k, v] of Object.entries(rest)) {
    out[k] = k === "properties" ? Object.fromEntries(Object.entries(v).map(([n, p]) => [n, claudeSchema(p)])) : k === "items" ? claudeSchema(v) : v;
  }
  const limit = maxLength != null ? `At most ${maxLength} characters.` : maxItems != null ? `At most ${maxItems} items.` : "";
  if (limit) out.description = [out.description, limit].filter(Boolean).join(" ");
  return out;
}

/** The chat-completions body, checked: `{system, user, schema, maxTokens}`. */
export function parseRequest(b) {
  const bad = (m) => { throw new LLMError(m, 400); };
  if (!b || typeof b !== "object" || Array.isArray(b)) bad("the body must be a JSON object");
  if (b.stream) bad("stream is not supported");
  const m = b.messages;
  if (!Array.isArray(m) || m.length !== 2 || m[0]?.role !== "system" || m[1]?.role !== "user") bad("messages must be one system and one user message");
  if (m.some((x) => typeof x.content !== "string" || !x.content.trim())) bad("message content must be text");
  if (m[0].content.length + m[1].content.length > MAX_BODY) bad("the messages are too long");
  const schema = b.response_format?.json_schema?.schema ?? null;
  if (b.response_format && (b.response_format.type !== "json_schema" || !schema || typeof schema !== "object")) bad("response_format must be a json_schema");
  const n = Number(b.max_tokens);
  return { system: m[0].content, user: m[1].content, schema, maxTokens: Number.isInteger(n) && n > 0 ? Math.min(n, 4_000) : 2_000 };
}

/** One completion, in the chat-completions shape. */
export async function complete(env, body) {
  const who = resolve(env);
  if (who.off) throw new LLMError(who.why, 503);
  const q = parseRequest(body);
  const opts = { apiKey: env.ANTHROPIC_API_KEY, maxRetries: 0, timeout: CALL_MS, fetch: env.__fetch || ((...a) => globalThis.fetch(...a)) };
  if (env.ALLOW_LOCAL_HOSTS === "1" && env.ANTHROPIC_BASE_URL) opts.baseURL = env.ANTHROPIC_BASE_URL;
  const haiku = who.model.startsWith("claude-haiku-");
  const output = { ...(haiku ? {} : { effort: "low" }), ...(q.schema ? { format: { type: "json_schema", schema: claudeSchema(q.schema) } } : {}) };
  const t0 = Date.now();
  let msg;
  try {
    msg = await new Anthropic(opts).messages.create({
      model: who.model,
      max_tokens: q.maxTokens + (haiku ? 0 : THINKING_ROOM),
      ...(haiku ? { thinking: { type: "disabled" } } : {}),
      ...(Object.keys(output).length ? { output_config: output } : {}),
      system: [{ type: "text", text: q.system, cache_control: { type: "ephemeral" } }],
      messages: [{ role: "user", content: q.user }],
    });
  } catch (e) {
    if (e instanceof Anthropic.APIConnectionTimeoutError) throw new LLMError("the live writer timed out", 504);
    if (e instanceof Anthropic.APIError) throw new LLMError(`Claude answered ${e.status ?? "an error"}: ${e.message}`.slice(0, 300), e.status === 429 ? 429 : 502);
    throw new LLMError(`Claude is unreachable: ${e?.message || e}`);
  }
  if (msg.stop_reason !== "end_turn") throw new LLMError(`the live writer stopped early (${msg.stop_reason})`, msg.stop_reason === "refusal" ? 422 : 502);
  const content = (msg.content || []).filter((b) => b.type === "text").map((b) => b.text).join("");
  return {
    object: "chat.completion", model: who.model, studio_ms: Date.now() - t0,
    choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content } }],
    usage: { prompt_tokens: msg.usage?.input_tokens ?? 0, completion_tokens: msg.usage?.output_tokens ?? 0, cached_tokens: msg.usage?.cache_read_input_tokens ?? 0 },
  };
}
