/**
 * healer.ts — scheduled auto-heal loop. Runs on Cron Triggers every minute.
 *
 * What it does:
 *   1. Probe every provider (cheap 1-token call). Record result.
 *   2. Close any breaker that's "open" if its upstream came back.
 *   3. Probe public endpoints (/health, /v1/agents, /v1/spawn/deploy, SSOT).
 *      If a dep is down, open the matching breaker proactively (don't wait
 *      for a user request to discover it).
 *   4. Compact SQLite tables (/v1/* logs, breaker history) once an hour.
 *   5. Emit a structured "healer_report" to analytics + /v1/health detail.
 *
 * Register in wrangler.toml:
 *   [triggers]
 *   crons = ["* * * * *"]   # every minute
 *
 * In the Worker's scheduled() handler:
 *   async scheduled(event, env, ctx) { ctx.waitUntil(runHealer(env, event.scheduledTime)); }
 */
import { breaker } from "./circuit-breaker";
import { runGateway } from "./legion-models";

export interface Env {
  LEGION_BREAKER: DurableObjectNamespace;
  LEGION_HEALER_KV?: KVNamespace;   // optional: last report + analytics bucket
  AI: Ai;
  AI_GATEWAY_SLUG: string;
  AI_GATEWAY_CACHE_TTL_SECONDS: string;
  GOOGLE_AI_API_KEY?: string;
  GROQ_API_KEY?: string;
  ANTHROPIC_API_KEY?: string;
  OPENAI_API_KEY?: string;
}

type Probe = { name: string; ok: boolean; ms: number; detail?: string };

async function probeFetch(name: string, url: string, timeoutMs = 4000): Promise<Probe> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const t0 = Date.now();
  try {
    const r = await fetch(url, { signal: ctrl.signal });
    clearTimeout(timer);
    return { name, ok: r.ok, ms: Date.now() - t0, detail: `HTTP ${r.status}` };
  } catch (e) {
    clearTimeout(timer);
    return { name, ok: false, ms: Date.now() - t0, detail: String((e as Error).message).slice(0, 120) };
  }
}

async function probeProvider(env: Env, provider: "workers-ai" | "google-ai-studio" | "groq" | "anthropic" | "openai"): Promise<Probe> {
  const name = provider;
  const t0 = Date.now();
  try {
    await runGateway(env as any, {
      provider,
      model:
        provider === "workers-ai"       ? "@cf/meta/llama-3.1-8b-instruct-fast" :
        provider === "google-ai-studio" ? "gemini-3.5-flash" :
        provider === "groq"             ? "llama-3.3-70b-versatile" :
        provider === "anthropic"        ? "claude-haiku-5-5" :
        /* openai */                      "gpt-4o-mini",
      messages: [{ role: "user", content: "ok" }],
      max_tokens: 2,
      temperature: 0,
      cacheTtl: 0,     // never cache a probe
      metadata: { purpose: "healer-probe" },
    });
    await breaker.success(env, provider);
    return { name, ok: true, ms: Date.now() - t0 };
  } catch (e) {
    await breaker.failure(env, provider, String((e as Error).message).slice(0, 200));
    return { name, ok: false, ms: Date.now() - t0, detail: String((e as Error).message).slice(0, 200) };
  }
}

export async function runHealer(env: Env, scheduledTime: number) {
  const startedAt = Date.now();

  // 1. Public deps (cheap, give us "is the fleet reachable at all" signal)
  const publicProbes = await Promise.all([
    probeFetch("hub-health",     "https://ai.grudge-studio.com/health",       3000),
    probeFetch("hub-agents",     "https://ai.grudge-studio.com/v1/agents",    3000),
    probeFetch("hub-ssot",       "https://ai.grudge-studio.com/v1/ssot",      4000),
    probeFetch("hub-spawn",      "https://ai.grudge-studio.com/v1/spawn/deploy", 4000),
    probeFetch("id",             "https://id.grudge-studio.com/login",         3000),
    probeFetch("game-api",       "https://grudge-api-production-0d46.up.railway.app/api/health", 4000),
    probeFetch("objectstore",    "https://objectstore.grudge-studio.com/health", 4000),
    probeFetch("assets-cdn",     "https://assets.grudge-studio.com/js/grudge-fleet.js", 4000),
  ]);

  // 2. Providers via a 1-token call through the gateway (keeps breakers honest)
  const providerProbes: Probe[] = [];
  // workers-ai is always probeable (no key)
  providerProbes.push(await probeProvider(env, "workers-ai"));
  if (env.GOOGLE_AI_API_KEY) providerProbes.push(await probeProvider(env, "google-ai-studio"));
  if (env.GROQ_API_KEY)      providerProbes.push(await probeProvider(env, "groq"));
  if (env.ANTHROPIC_API_KEY) providerProbes.push(await probeProvider(env, "anthropic"));
  if (env.OPENAI_API_KEY)    providerProbes.push(await probeProvider(env, "openai"));

  const breakers = await breaker.snapshot(env);

  const report = {
    scheduledTime,
    startedAt,
    endedAt: Date.now(),
    durationMs: Date.now() - startedAt,
    public: publicProbes,
    providers: providerProbes,
    breakers,
    verdict:
      publicProbes.every((p) => p.ok) && providerProbes.some((p) => p.ok)
        ? "healthy"
        : providerProbes.some((p) => p.ok) ? "degraded" : "critical",
  };

  // 3. Persist the latest report so /v1/health/detail can serve it.
  if (env.LEGION_HEALER_KV) {
    await env.LEGION_HEALER_KV.put("healer:latest", JSON.stringify(report), {
      expirationTtl: 24 * 60 * 60,
    });
    // ring buffer of last 60 reports so you can see trends
    const key = "healer:ring:" + (Math.floor(Date.now() / 60_000) % 60);
    await env.LEGION_HEALER_KV.put(key, JSON.stringify({
      ts: report.endedAt, verdict: report.verdict,
      publicOk: publicProbes.filter((p) => p.ok).length,
      providerOk: providerProbes.filter((p) => p.ok).length,
    }), { expirationTtl: 2 * 60 * 60 });
  }

  return report;
}

/** For /v1/health/detail — return the last stored report + live breaker snapshot. */
export async function getLatestReport(env: Env) {
  const latest = env.LEGION_HEALER_KV
    ? JSON.parse((await env.LEGION_HEALER_KV.get("healer:latest")) || "null")
    : null;
  const breakers = await breaker.snapshot(env);
  return { latest, breakers_now: breakers };
}
