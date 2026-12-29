/**
 * legion-models-healed.ts — self-healing wrapper around runGateway/runWaterfall.
 *
 * Adds three layers on top of the base legion-models.ts:
 *   1. CIRCUIT BREAKER — short-circuit calls to known-dead providers.
 *   2. RETRY — exponential backoff with jitter on transient errors.
 *   3. AUTO-FAILOVER — if the preferred provider is open, waterfall to the
 *      next one automatically. The caller never sees the failure.
 *
 * This REPLACES the callers of runGateway/runWaterfall in the hub. The base
 * runGateway stays as the primitive it wraps.
 *
 * The call site stays identical:
 *   const { text } = await healedGateway(env, { provider, model, messages, ... });
 *   const { text } = await healedWaterfall(env, { messages, role, purpose });
 */
import { runGateway, type Env as GatewayEnv, type Provider, type RunOpts } from "./legion-models";
import { breaker } from "./circuit-breaker";
import { retry } from "./retry";

export interface HealedEnv extends GatewayEnv {
  LEGION_BREAKER: DurableObjectNamespace;
}

/** One provider call, breaker-gated + retried. */
export async function healedGateway(env: HealedEnv, opts: RunOpts) {
  const { allowed, state } = await breaker.check(env, opts.provider);
  if (!allowed) throw Object.assign(new Error(`${opts.provider} breaker open`), { status: 503, breaker: state });

  return await retry(
    async () => {
      try {
        const out = await runGateway(env, opts);
        await breaker.success(env, opts.provider);
        return out;
      } catch (e) {
        await breaker.failure(env, opts.provider, String((e as Error).message).slice(0, 200));
        throw e;
      }
    },
    { attempts: 3, baseMs: 300, capMs: 4000, deadlineMs: 12_000 },
  );
}

/**
 * Waterfall with healing. Skips providers whose breaker is open. Returns the
 * first provider that succeeds. Records which layer was used in the result so
 * downstream logs can see "we were degraded but we served the request".
 */
export async function healedWaterfall(env: HealedEnv, payload: {
  messages: RunOpts["messages"];
  role: string;
  purpose?: string;
  user?: string;
}) {
  const meta = { purpose: payload.purpose, role: payload.role, user: payload.user };
  const errs: string[] = [];
  const layers: Array<{ provider: Provider; model: string }> = [];

  if (env.GOOGLE_AI_API_KEY) layers.push({ provider: "google-ai-studio", model: "gemini-3.5-flash" });
  if (env.GROQ_API_KEY)      layers.push({ provider: "groq",             model: "llama-3.3-70b-versatile" });
  layers.push({ provider: "workers-ai", model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast" });
  layers.push({ provider: "workers-ai", model: "@cf/meta/llama-3.1-8b-instruct-fast" });

  for (const layer of layers) {
    try {
      const out = await healedGateway(env, {
        provider: layer.provider,
        model: layer.model,
        messages: payload.messages,
        metadata: meta,
      });
      return { ...out, via: `${layer.provider}:${layer.model}` };
    } catch (e) {
      errs.push(`${layer.provider}:${(e as Error).message.slice(0, 80)}`);
      continue;
    }
  }
  throw Object.assign(new Error("waterfall exhausted: " + errs.join(" | ")), { status: 503 });
}
