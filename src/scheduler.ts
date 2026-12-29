/**
 * scheduler.ts — the tiered cron dispatcher. One CF cron fires every minute;
 * this file decides what actually runs based on the minute number.
 *
 * Why not multiple crons: a single Worker only accepts one cron expression
 * list, and we want fine-grained control (every-minute vs every-15-min)
 * without paying for extra invocations. Deciding inside the handler is free.
 *
 * Wire from src/index.ts:
 *   import { runScheduler } from "./scheduler";
 *   export default {
 *     async scheduled(event, env, ctx) {
 *       ctx.waitUntil(runScheduler(env, event.scheduledTime).catch(() => {}));
 *     },
 *   };
 */
import { breaker } from "./circuit-breaker";
import { runGateway } from "./legion-models";

export interface Env {
  LEGION_BREAKER: DurableObjectNamespace;
  LEGION_HEALER_KV?: KVNamespace;
  AI: Ai;
  AI_GATEWAY_SLUG: string;
  AI_GATEWAY_CACHE_TTL_SECONDS: string;
  GOOGLE_AI_API_KEY?: string;
  GROQ_API_KEY?: string;
  ANTHROPIC_API_KEY?: string;
  OPENAI_API_KEY?: string;
  ALERT_WEBHOOK?: string;      // Slack/Discord webhook; optional
}

// ─────────────────────────────────────────────────────────────────────────
// Probe helpers
// ─────────────────────────────────────────────────────────────────────────
type Probe = { name: string; ok: boolean; ms: number; detail?: string };

// AI Gateway runs and Durable Object calls have no built-in deadline. One that never
// settled kept the every-minute cron alive until the 15-minute wall limit, which the
// runtime reports as internalError (~20 an hour from 2026-12-16). Bound every await here.
const PROVIDER_PROBE_TIMEOUT_MS = 15_000;
const BREAKER_CALL_TIMEOUT_MS = 5_000;
const SCHEDULER_BUDGET_MS = 50_000;   // a run must end before the next minute's run starts

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([p, deadline]).finally(() => { if (timer !== undefined) clearTimeout(timer); });
}

async function probeFetch(name: string, url: string, timeoutMs = 4000): Promise<Probe> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const t0 = Date.now();
  try {
    const r = await fetch(url, { signal: ctrl.signal });
    clearTimeout(timer);
    // Only the status matters: release the body so no unread stream stays open on the run.
    r.body?.cancel().catch(() => {});
    return { name, ok: r.ok, ms: Date.now() - t0, detail: `HTTP ${r.status}` };
  } catch (e) {
    clearTimeout(timer);
    return { name, ok: false, ms: Date.now() - t0, detail: String((e as Error).message).slice(0, 120) };
  }
}

async function probeProvider(env: Env, provider: string, model: string): Promise<Probe> {
  const t0 = Date.now();
  try {
    await withTimeout(runGateway(env as any, {
      provider: provider as any,
      model,
      messages: [{ role: "user", content: "ok" }],
      max_tokens: 2,
      temperature: 0,
      cacheTtl: 0,                   // probes never cache
      metadata: { purpose: "healer-probe" },
    }), PROVIDER_PROBE_TIMEOUT_MS, `${provider} probe`);
    await withTimeout(breaker.success(env, provider), BREAKER_CALL_TIMEOUT_MS, "breaker.success");
    return { name: provider, ok: true, ms: Date.now() - t0 };
  } catch (e) {
    const detail = String((e as Error).message).slice(0, 200);
    if (detail.includes("timed out")) console.warn(`healer: ${detail}`);
    await withTimeout(breaker.failure(env, provider, detail), BREAKER_CALL_TIMEOUT_MS, "breaker.failure").catch(() => {});
    return { name: provider, ok: false, ms: Date.now() - t0, detail };
  }
}

// ─────────────────────────────────────────────────────────────────────────
// Tier 1 — every minute. Fast, free. Public deps + Workers AI only.
// ─────────────────────────────────────────────────────────────────────────
export async function runProbesTier1(env: Env, now: number) {
  const [publicProbes, wai] = await Promise.all([
    Promise.all([
      probeFetch("hub-health",   "https://ai.grudge-studio.com/health",         3000),
      probeFetch("hub-agents",   "https://ai.grudge-studio.com/v1/agents",      3000),
      probeFetch("id",           "https://id.grudge-studio.com/login",          3000),
      probeFetch("game-api",     "https://grudge-api-production-0d46.up.railway.app/api/health", 4000),
      probeFetch("objectstore",  "https://objectstore.grudge-studio.com/health", 4000),
      probeFetch("assets-cdn",   "https://assets.grudge-studio.com/js/grudge-fleet.js", 4000),
    ]),
    probeProvider(env, "workers-ai", "@cf/meta/llama-3.1-8b-instruct-fast"),
  ]);

  const report = {
    tier: 1, startedAt: now, endedAt: Date.now(),
    public: publicProbes, providers: [wai],
  };
  await persistReport(env, "tier1", report);
  await maybeAlert(env, report);
  return report;
}

// ─────────────────────────────────────────────────────────────────────────
// Tier 2 — every 5 minutes. Paid providers. 1-token probes.
// ─────────────────────────────────────────────────────────────────────────
export async function runProbesTier2(env: Env, now: number) {
  const probes: Probe[] = [];
  if (env.GOOGLE_AI_API_KEY) probes.push(await probeProvider(env, "google-ai-studio", "gemini-3.5-flash"));
  if (env.GROQ_API_KEY)      probes.push(await probeProvider(env, "groq",             "llama-3.3-70b-versatile"));
  if (env.ANTHROPIC_API_KEY) probes.push(await probeProvider(env, "anthropic",        "claude-haiku-5-5"));
  if (env.OPENAI_API_KEY)    probes.push(await probeProvider(env, "openai",           "gpt-4o-mini"));

  const report = { tier: 2, startedAt: now, endedAt: Date.now(), providers: probes };
  await persistReport(env, "tier2", report);
  await maybeAlert(env, report);
  return report;
}

// ─────────────────────────────────────────────────────────────────────────
// Tier 3 — every 15 minutes. Heavy probes: SSOT fetch, spawn-deploy round-trip.
// ─────────────────────────────────────────────────────────────────────────
export async function runProbesTier3(env: Env, now: number) {
  const heavy = await Promise.all([
    probeFetch("ssot",        "https://ai.grudge-studio.com/v1/ssot",         8000),
    probeFetch("spawn-deploy","https://ai.grudge-studio.com/v1/spawn/deploy", 8000),
    probeFetch("skills",      "https://ai.grudge-studio.com/v1/skills",       8000),
    probeFetch("env-recipes", "https://ai.grudge-studio.com/v1/env-recipes",  8000),
  ]);
  const report = { tier: 3, startedAt: now, endedAt: Date.now(), heavy };
  await persistReport(env, "tier3", report);
  return report;
}

// ─────────────────────────────────────────────────────────────────────────
// Hourly — SQLite vacuum, ring-buffer rotation, hourly summary.
// ─────────────────────────────────────────────────────────────────────────
export async function runHourlyMaintenance(env: Env, now: number) {
  const id = env.LEGION_BREAKER.idFromName("legion-breaker");
  const stub = env.LEGION_BREAKER.get(id);
  await stub.fetch("https://breaker/vacuum", { method: "POST" }).then((r) => r.body?.cancel()).catch(() => {});

  // Write an hourly summary for trend viewing
  if (env.LEGION_HEALER_KV) {
    const snap = await breaker.snapshot(env);
    const hourKey = "healer:hour:" + new Date(now).toISOString().slice(0, 13);
    await env.LEGION_HEALER_KV.put(hourKey, JSON.stringify({
      ts: now,
      breakers: snap,
      openCount: Object.values(snap).filter((b) => (b as any).state === "open").length,
    }), { expirationTtl: 30 * 24 * 60 * 60 });  // 30 days
  }
}

// ─────────────────────────────────────────────────────────────────────────
// Daily (03:00 UTC) — deep probes + trend digest.
// ─────────────────────────────────────────────────────────────────────────
export async function runDailyAudit(env: Env, now: number) {
  // Deep probes: image gen, TTS, vision — these actually cost money so
  // once a day is plenty.
  const deep: Probe[] = [];
  try {
    const t0 = Date.now();
    await runGateway(env as any, {
      provider: "workers-ai",
      model: "@cf/baai/bge-base-en-v1.5",
      messages: [{ role: "user", content: "healer-audit" }],
      max_tokens: 1, cacheTtl: 0, metadata: { purpose: "healer-audit" },
    });
    deep.push({ name: "embed", ok: true, ms: Date.now() - t0 });
  } catch (e) { deep.push({ name: "embed", ok: false, ms: 0, detail: String((e as Error).message) }); }

  // Pull yesterday's hourly summaries for the trend
  const summaries: any[] = [];
  if (env.LEGION_HEALER_KV) {
    const d = new Date(now);
    d.setUTCDate(d.getUTCDate() - 1);
    for (let h = 0; h < 24; h++) {
      d.setUTCHours(h);
      const key = "healer:hour:" + d.toISOString().slice(0, 13);
      const v = await env.LEGION_HEALER_KV.get(key);
      if (v) summaries.push(JSON.parse(v));
    }
  }
  const openHours = summaries.filter((s) => s.openCount > 0).length;

  const report = {
    tier: "daily", startedAt: now, endedAt: Date.now(),
    deep,
    yesterday: { hoursSampled: summaries.length, hoursWithOpenBreakers: openHours },
  };
  await persistReport(env, "daily", report);

  // Daily digest alert only if yesterday had notable instability
  if (openHours >= 2 && env.ALERT_WEBHOOK) {
    const msg = `📊 Legion daily digest: ${openHours}/24 hrs had breakers open yesterday. Review /v1/health/detail.`;
    // Discord webhooks read `content`, Slack webhooks read `text`: send both.
    await fetch(env.ALERT_WEBHOOK, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: msg, content: msg }),
    }).then((r) => {
      if (!r.ok) console.warn(`healer: daily digest webhook HTTP ${r.status}`);
      return r.body?.cancel();
    }).catch(() => {});
  }
}

// ─────────────────────────────────────────────────────────────────────────
// Tier dispatcher — call this from scheduled()
// ─────────────────────────────────────────────────────────────────────────
export async function runScheduler(env: Env, scheduledTime: number) {
  const minute = Math.floor(scheduledTime / 60_000);
  const date = new Date(scheduledTime);
  const t0 = Date.now();
  const label = date.toISOString().slice(11, 16);
  const finished: string[] = [];
  const track = (name: string, p: Promise<unknown>) =>
    p.catch(() => {}).finally(() => { finished.push(`${name}:${Date.now() - t0}ms`); });
  console.log(`healer: run ${label} start`);

  // Tier 1 every minute (always)
  const tasks: Promise<unknown>[] = [track("tier1", runProbesTier1(env, scheduledTime))];

  if (minute % 5 === 0)  tasks.push(track("tier2", runProbesTier2(env, scheduledTime)));
  if (minute % 15 === 0) tasks.push(track("tier3", runProbesTier3(env, scheduledTime)));
  if (date.getUTCMinutes() === 0) tasks.push(track("hourly", runHourlyMaintenance(env, scheduledTime)));
  if (date.getUTCHours() === 3 && date.getUTCMinutes() === 0) {
    tasks.push(track("daily", runDailyAudit(env, scheduledTime)));
  }

  // Every task already swallows its own errors; this cap ends a run whose task hangs.
  await withTimeout(Promise.all(tasks), SCHEDULER_BUDGET_MS, "healer run").catch((e) => {
    console.warn(`healer: ${(e as Error).message}`);
  });
  console.log(`healer: run ${label} end after ${Date.now() - t0}ms (${finished.join(" ") || "nothing finished"})`);
}

// ─────────────────────────────────────────────────────────────────────────
// Alert deduplication — one alert per unique cause per 15 min
// ─────────────────────────────────────────────────────────────────────────
async function maybeAlert(env: Env, report: { providers?: Probe[]; public?: Probe[] }) {
  if (!env.ALERT_WEBHOOK || !env.LEGION_HEALER_KV) return;

  const failures: string[] = [];
  for (const p of report.providers ?? []) if (!p.ok) failures.push("provider:" + p.name);
  for (const p of report.public    ?? []) if (!p.ok) failures.push("dep:" + p.name);
  if (!failures.length) return;

  const anyProviderUp = (report.providers ?? []).some((p) => p.ok);
  const level = anyProviderUp ? "degraded" : "critical";

  // Only alert on critical immediately; degraded alerts aggregated via daily digest
  if (level !== "critical") return;

  const key = "alert:" + failures.sort().join(",");
  const last = await env.LEGION_HEALER_KV.get(key);
  if (last) return;                       // deduped within TTL
  await env.LEGION_HEALER_KV.put(key, String(Date.now()), { expirationTtl: 15 * 60 });

  // Discord webhooks read `content`, Slack webhooks read `text`: send both.
  const msg = `🚨 Legion ${level}: ${failures.join(", ")} — /v1/health/detail`;
  const delivered = await fetch(env.ALERT_WEBHOOK, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: msg, content: msg }),
  }).then((r) => { r.body?.cancel().catch(() => {}); return r.ok; }).catch(() => false);
  // Not delivered: drop the dedupe key so the next run tries again.
  if (!delivered) await env.LEGION_HEALER_KV.delete(key).catch(() => {});
}

async function persistReport(env: Env, tier: string, report: unknown) {
  if (!env.LEGION_HEALER_KV) return;
  await env.LEGION_HEALER_KV.put(`healer:${tier}:latest`, JSON.stringify(report), {
    expirationTtl: 24 * 60 * 60,
  });
  // /v1/health/detail (getLatestReport) reads "healer:latest"
  if (tier === "tier1") {
    await env.LEGION_HEALER_KV.put("healer:latest", JSON.stringify(report), { expirationTtl: 24 * 60 * 60 });
  }
}
