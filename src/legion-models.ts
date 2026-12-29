/**
 * legion-models.ts — the ONE place the hub talks to any model provider.
 *
 * Wraps env.AI.gateway("legion").run(...) so every provider (Workers AI,
 * Anthropic, OpenAI, Gemini, Groq, Mistral, Replicate) goes through the
 * same gateway. You get caching, logs, rate-limits, and failover for free.
 *
 * Replaces every direct fetch("https://api.anthropic.com/..."),
 * fetch("https://api.openai.com/..."), fetch("https://generativelanguage.googleapis.com/..."),
 * fetch("https://api.groq.com/..."), and bare env.AI.run("@cf/...") call
 * in the hub's existing code.
 *
 * Call sites change from:
 *   const r = await fetch("https://api.anthropic.com/v1/messages", { ... })
 * to:
 *   const r = await runGateway(env, { provider: "anthropic", model: "claude-opus-4-7", messages })
 *
 * ZERO new dependencies. Works in any Worker, uses the native AI binding.
 */

export interface Env {
  AI: Ai;                          // Workers AI binding (standard)
  AI_GATEWAY_SLUG: string;         // "legion" from wrangler.toml [vars]
  AI_GATEWAY_CACHE_TTL_SECONDS: string;
  ANTHROPIC_API_KEY?: string;
  OPENAI_API_KEY?: string;
  GOOGLE_AI_API_KEY?: string;
  GROQ_API_KEY?: string;
  MISTRAL_API_KEY?: string;
  REPLICATE_API_TOKEN?: string;
}

export type Provider =
  | "workers-ai"
  | "anthropic"
  | "openai"
  | "google-ai-studio"   // Gemini
  | "groq"
  | "mistral"
  | "replicate";

export interface RunOpts {
  provider: Provider;
  model: string;                   // provider's own model id
  messages?: Array<{ role: "system" | "user" | "assistant"; content: string }>;
  prompt?: string;                 // for providers/models that want raw prompt
  temperature?: number;
  max_tokens?: number;
  stream?: boolean;
  /** Override default cache TTL for this call (seconds). 0 disables cache. */
  cacheTtl?: number;
  /** Tag the call in gateway logs so you can group by purpose. */
  metadata?: { purpose?: string; role?: string; user?: string };
}

/**
 * Route a call through the AI Gateway.
 *
 * Workers AI goes through directly (no API key); everything else uses the
 * secret for that provider. The gateway stamps provider auth itself — we
 * only hand it the key.
 */
export async function runGateway(env: Env, opts: RunOpts) {
  const gw = env.AI.gateway(env.AI_GATEWAY_SLUG);

  // Per-call cache override (0 to bypass, number to set, undefined to use gateway default)
  const cacheTtl = opts.cacheTtl ?? Number(env.AI_GATEWAY_CACHE_TTL_SECONDS || "3600");

  // Universal body shape — AI Gateway normalizes between providers.
  // For details see https://developers.cloudflare.com/ai-gateway/providers
  const body: Record<string, unknown> = {
    model: opts.model,
    messages: opts.messages,
    prompt: opts.prompt,
    temperature: opts.temperature ?? 0.7,
    max_tokens: opts.max_tokens ?? 2048,
    stream: opts.stream ?? false,
  };
  // Strip undefined so providers don't choke
  for (const k of Object.keys(body)) if (body[k] === undefined) delete body[k];

  const headers: Record<string, string> = { "content-type": "application/json" };
  switch (opts.provider) {
    case "anthropic":
      if (!env.ANTHROPIC_API_KEY) throw new Error("ANTHROPIC_API_KEY not set");
      headers["x-api-key"] = env.ANTHROPIC_API_KEY;
      headers["anthropic-version"] = "2023-06-01";
      break;
    case "openai":
      if (!env.OPENAI_API_KEY) throw new Error("OPENAI_API_KEY not set");
      headers["authorization"] = "Bearer " + env.OPENAI_API_KEY;
      break;
    case "google-ai-studio":
      if (!env.GOOGLE_AI_API_KEY) throw new Error("GOOGLE_AI_API_KEY not set");
      headers["x-goog-api-key"] = env.GOOGLE_AI_API_KEY;
      break;
    case "groq":
      if (!env.GROQ_API_KEY) throw new Error("GROQ_API_KEY not set");
      headers["authorization"] = "Bearer " + env.GROQ_API_KEY;
      break;
    case "mistral":
      if (!env.MISTRAL_API_KEY) throw new Error("MISTRAL_API_KEY not set");
      headers["authorization"] = "Bearer " + env.MISTRAL_API_KEY;
      break;
    case "replicate":
      if (!env.REPLICATE_API_TOKEN) throw new Error("REPLICATE_API_TOKEN not set");
      headers["authorization"] = "Token " + env.REPLICATE_API_TOKEN;
      break;
    case "workers-ai":
      // No key — Workers AI uses the account binding.
      break;
  }

  // AiGateway.run() resolves to a Response, not parsed JSON. Read it: an unread binding body
  // kept healer cron invocations open until the 15-minute wall limit (internalError), and
  // normalize() needs the provider's JSON (it got a Response object and returned "").
  const res = await gw.run([{
    provider: opts.provider,
    endpoint: endpointFor(opts.provider, opts.model),
    headers,
    query: body,
    // Gateway features:
    cacheTtl,
    metadata: opts.metadata,
  } as AIGatewayUniversalRequest]);
  const result = await res.json().catch(() => null);
  if (!res.ok) {
    // Keep the HTTP status on the error (retry.ts decides on err.status) and the gateway's own reason.
    const why = result && typeof result === "object"
      ? JSON.stringify((result as any).error ?? (result as any).errors ?? result).slice(0, 160)
      : "";
    const err = new Error(`gateway ${opts.provider} HTTP ${res.status}${why ? ": " + why : ""}`) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }

  return normalize(opts.provider, result);
}

/**
 * Each provider has its own HTTP path under its API; the gateway needs
 * to know which one. Only list the endpoints we actually use in the hub.
 */
function endpointFor(provider: Provider, model: string): string {
  switch (provider) {
    case "anthropic":         return "v1/messages";
    case "openai":            return "chat/completions";
    case "google-ai-studio":  return `v1beta/models/${encodeURIComponent(model)}:generateContent`;
    case "groq":              return "openai/v1/chat/completions";
    case "mistral":           return "v1/chat/completions";
    case "replicate":         return `v1/models/${model}/predictions`;
    case "workers-ai":        return model; // e.g. "@cf/meta/llama-3.3-70b-instruct-fp8-fast"
  }
}

/**
 * Pull the assistant text out of each provider's native response so the
 * rest of the hub can treat them uniformly.
 */
function normalize(provider: Provider, result: any) {
  const r = Array.isArray(result) ? result[0] : result;
  let text = "";
  switch (provider) {
    case "anthropic":
      text = r?.content?.[0]?.text ?? r?.response?.content?.[0]?.text ?? "";
      break;
    case "openai":
    case "groq":
    case "mistral":
      text = r?.choices?.[0]?.message?.content ?? "";
      break;
    case "google-ai-studio":
      text = r?.candidates?.[0]?.content?.parts?.[0]?.text ?? "";
      break;
    case "replicate":
      text = Array.isArray(r?.output) ? r.output.join("") : (r?.output ?? "");
      break;
    case "workers-ai":
      text = r?.response ?? r?.result?.response ?? "";
      break;
  }
  return { text: String(text).trim(), raw: r, provider };
}

/**
 * The hub's waterfall, expressed once. Call this from any /v1/agents/*
 * route and it'll try each layer, caching and logging each attempt in
 * AI Gateway.
 *
 * Order mirrors /health.llm_waterfall but all go through the gateway:
 *   gemini-byok → groq → workers-ai strong → workers-ai fast → puter (opt-in)
 *
 * Puter stays OUT of the gateway because it's a per-user X-Puter-Token path
 * and we don't want to cache or log user-paid responses on the gateway's
 * shared cache.
 */
export async function runWaterfall(env: Env, payload: {
  messages: RunOpts["messages"];
  role: string;
  purpose?: string;
  user?: string;
}) {
  const meta = { purpose: payload.purpose, role: payload.role, user: payload.user };
  const errs: string[] = [];

  // 1. Gemini (BYOK, cheap)
  if (env.GOOGLE_AI_API_KEY) {
    try {
      return await runGateway(env, {
        provider: "google-ai-studio",
        model: "gemini-3.5-flash",
        messages: payload.messages,
        metadata: meta,
      });
    } catch (e) { errs.push("gemini:" + (e as Error).message); }
  }

  // 2. Groq (free tier when key set)
  if (env.GROQ_API_KEY) {
    try {
      return await runGateway(env, {
        provider: "groq",
        model: "llama-3.3-70b-versatile",
        messages: payload.messages,
        metadata: meta,
      });
    } catch (e) { errs.push("groq:" + (e as Error).message); }
  }

  // 3. Workers AI strong (free allocation, then metered)
  try {
    return await runGateway(env, {
      provider: "workers-ai",
      model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
      messages: payload.messages,
      metadata: meta,
    });
  } catch (e) { errs.push("wai-strong:" + (e as Error).message); }

  // 4. Workers AI fast — last free fallback
  try {
    return await runGateway(env, {
      provider: "workers-ai",
      model: "@cf/meta/llama-3.1-8b-instruct-fast",
      messages: payload.messages,
      metadata: meta,
    });
  } catch (e) { errs.push("wai-fast:" + (e as Error).message); }

  throw new Error("Waterfall exhausted: " + errs.join(" | "));
}
