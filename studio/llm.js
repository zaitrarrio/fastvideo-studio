// The writers' room's language models (bible.js): one structured call per
// provider, longlive-studio's `llm.js` cut to the writer role.
//   anthropic: the Anthropic SDK (the Worker's one npm dependency), adaptive
//     thinking, refusal fallbacks on, output_config.format (JSON Schema).
//   openai: plain fetch to Chat Completions, response_format json_schema strict.
//   groq: plain fetch to its OpenAI-compatible API: strict json_schema on the
//     models Groq lists for it, json_object with the schema in the prompt on the
//     others.
// Keys are Worker secrets (ANTHROPIC_API_KEY, OPENAI_API_KEY, GROQ_API_KEY);
// the pod never sees them. `env.__fetch` replaces fetch in tests; otherwise
// globalThis.fetch is taken at call time so a test's fake is seen.
import Anthropic from "@anthropic-ai/sdk";

export const MODEL = "claude-opus-5-5";
// Refusal fallbacks are on: a request the model declines is re-run on the
// model Anthropic recommends for that category, inside the same call.
const BETAS = ["server-side-fallback-2026-07-01"];

export class LLMError extends Error {
  constructor(message, status = 502) { super(message); this.status = status; }
}

export const PROVIDERS = {
  anthropic: { label: "Claude (Anthropic)", key: "ANTHROPIC_API_KEY", model: MODEL },
  openai: { label: "OpenAI", key: "OPENAI_API_KEY", base: "https://api.openai.com/v1", baseVar: "OPENAI_BASE_URL", model: "gpt-6.2-sol" },
  groq: { label: "Groq", key: "GROQ_API_KEY", base: "https://api.groq.com/openai/v1", baseVar: "GROQ_BASE_URL", model: "openai/gpt-oss-120b" },
};
/** Groq models with strict (constrained) structured outputs; others get best-effort JSON. */
const GROQ_STRICT = new Set(["openai/gpt-oss-20b", "openai/gpt-oss-120b", "qwen/qwen3.8-27b", "meta-models/muse-spark-open"]);
/** The order `auto` tries: the first provider with a key writes. */
const ORDER = ["anthropic", "openai", "groq"];
const CALL_MS = 180_000;
const MODEL_RE = /^[A-Za-z0-9._:/@-]{1,100}$/;

export const hasKey = (env, p) => !!(PROVIDERS[p]?.key && env[PROVIDERS[p].key]);

/**
 * Who writes: `{provider, model, why}` or `{off: true, why}`. `choice` is
 * `{provider?: auto | anthropic | openai | groq, model?}` from a request or the
 * Worker's WRITER_PROVIDER / WRITER_MODEL variables; a provider named without
 * its key is off, never silently another one.
 */
export function resolve(env, choice = {}) {
  const provider = String(choice.provider || env.WRITER_PROVIDER || "auto");
  const model = choice.model || env.WRITER_MODEL || null;
  if (model != null && !MODEL_RE.test(String(model))) throw new LLMError("model: 1 to 100 letters, digits and . _ : / @ -", 400);
  if (provider !== "auto") {
    if (!PROVIDERS[provider]) throw new LLMError(`provider is one of auto, ${Object.keys(PROVIDERS).join(", ")}`, 400);
    return hasKey(env, provider) ? { provider, model: model || PROVIDERS[provider].model, why: "chosen" } : { off: true, why: `${PROVIDERS[provider].key} is not set on this Worker` };
  }
  const p = ORDER.find((x) => hasKey(env, x));
  return p ? { provider: p, model: model || PROVIDERS[p].model, why: `auto → ${p}` } : { off: true, why: "no writer has a key (ANTHROPIC_API_KEY, OPENAI_API_KEY or GROQ_API_KEY)" };
}

const fetchOf = (env) => env.__fetch || ((...a) => globalThis.fetch(...a));
const effortOf = (e) => (["low", "medium", "high"].includes(e) ? e : "medium");

/** The model's JSON answer: code fences and surrounding prose tolerated. */
export function parseJson(text) {
  let t = String(text || "").trim();
  const fence = /```(?:json)?\s*([\s\S]*?)```/.exec(t);
  if (fence) t = fence[1].trim();
  try { return JSON.parse(t); } catch {}
  const a = t.indexOf("{"), b = t.lastIndexOf("}");
  if (a >= 0 && b > a) { try { return JSON.parse(t.slice(a, b + 1)); } catch {} }
  throw new LLMError("the model's answer was not valid JSON");
}

/**
 * A client for one provider and model: `structured({system, user, schema,
 * name, effort, maxTokens})` answers `{value, usage}`.
 */
export function client(env, { provider, model }) {
  if (provider === "anthropic") return anthropicClient(env, model);
  if (provider === "openai" || provider === "groq") return compatClient(env, provider, model);
  throw new LLMError(`no client for ${provider}`, 500);
}

function anthropicClient(env, model) {
  if (!env.ANTHROPIC_API_KEY) throw new LLMError("ANTHROPIC_API_KEY is not set on this Worker", 503);
  const opts = { apiKey: env.ANTHROPIC_API_KEY, maxRetries: 2, timeout: CALL_MS, fetch: fetchOf(env) };
  // A local end-to-end test points the writer at a fake API (never in production).
  if (env.ALLOW_LOCAL_HOSTS === "1" && env.ANTHROPIC_BASE_URL) opts.baseURL = env.ANTHROPIC_BASE_URL;
  const sdk = new Anthropic(opts);
  return {
    provider: "anthropic", model,
    async structured({ system, user, schema, effort = "high", maxTokens = 16000 }) {
      let msg;
      try {
        msg = await sdk.beta.messages.create({
          model,
          max_tokens: maxTokens,
          betas: BETAS,
          fallbacks: "default",
          thinking: { type: "adaptive" },
          output_config: { effort, format: { type: "json_schema", schema } },
          system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
          messages: [{ role: "user", content: user }],
        });
      } catch (e) {
        if (e instanceof Anthropic.APIError) throw new LLMError(`Claude answered ${e.status ?? "an error"}: ${e.message}`, e.status === 429 ? 429 : 502);
        throw new LLMError(`Claude is unreachable: ${e?.message || e}`);
      }
      if (msg.stop_reason === "refusal") throw new LLMError(`Claude declined this request${msg.stop_details?.explanation ? `: ${msg.stop_details.explanation}` : ""}`, 422);
      if (msg.stop_reason === "max_tokens") throw new LLMError("Claude ran out of room before finishing; try again");
      const text = (msg.content || []).filter((b) => b.type === "text").map((b) => b.text).join("");
      try { return { value: JSON.parse(text), usage: msg.usage }; }
      catch { throw new LLMError("Claude's answer was not valid JSON"); }
    },
  };
}

function compatClient(env, provider, model) {
  const P = PROVIDERS[provider];
  if (!env[P.key]) throw new LLMError(`${P.key} is not set on this Worker`, 503);
  const base = (env.ALLOW_LOCAL_HOSTS === "1" && env[P.baseVar]) || P.base;
  return {
    provider, model,
    async structured({ system, user, schema, name = "answer", effort = "medium", maxTokens = 16000 }) {
      const body = { model, max_completion_tokens: maxTokens };
      if (provider === "openai") {
        body.messages = [{ role: "developer", content: system }, { role: "user", content: user }];
        body.response_format = { type: "json_schema", json_schema: { name, strict: true, schema } };
        body.reasoning_effort = effortOf(effort);
      } else if (GROQ_STRICT.has(model)) {
        body.messages = [{ role: "system", content: system }, { role: "user", content: user }];
        body.response_format = { type: "json_schema", json_schema: { name, strict: true, schema } };
      } else {
        body.messages = [{ role: "system", content: system }, { role: "user", content: `${user}\n\nAnswer with one JSON object that follows this JSON Schema:\n${JSON.stringify(schema)}` }];
        body.response_format = { type: "json_object" };
      }
      if (provider === "groq" && model.startsWith("openai/gpt-oss")) body.reasoning_effort = effortOf(effort);
      let r;
      try {
        r = await fetchOf(env)(`${base}/chat/completions`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json", Authorization: `Bearer ${env[P.key]}` }, body: JSON.stringify(body), signal: AbortSignal.timeout(CALL_MS) });
      } catch (e) { throw new LLMError(`${P.label} is unreachable: ${e?.name === "TimeoutError" ? "timed out" : e?.message || e}`); }
      const t = await r.text();
      let data; try { data = t ? JSON.parse(t) : {}; } catch { data = { raw: t.slice(0, 200) }; }
      if (!r.ok) {
        const msg = data.error?.message || (typeof data.error === "string" ? data.error : "") || data.raw || "";
        throw new LLMError(`${P.label} answered ${r.status}${msg ? `: ${String(msg).slice(0, 300)}` : ""}`, r.status === 429 ? 429 : 502);
      }
      const choice = data.choices?.[0] || {};
      if (choice.message?.refusal) throw new LLMError(`${P.label} declined this request: ${String(choice.message.refusal).slice(0, 300)}`, 422);
      if (choice.finish_reason === "length") throw new LLMError(`${P.label} ran out of room before finishing; try again`);
      return { value: parseJson(choice.message?.content), usage: data.usage };
    },
  };
}
