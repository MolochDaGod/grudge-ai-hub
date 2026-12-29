/**
 * GRUDA Legion AI Hub — Cloudflare Worker
 *
 * Centralized AI gateway for all Grudge Studio apps.
 * Workers AI (Gemini 3.5 Flash + @cf models). VPS fallback optional (off in production).
 *
 * Routes:
 *   GET    /health                  Health check (public)
 *   GET    /api/health              Fleet health alias (public)
 *   GET    /                        GRUDA Agent UI (proxied from UI_ORIGIN)
 *   GET    /v1/agents               List agent roles (public)
 *   GET    /v1/env-recipes          npm / play / forge / vibe recipes + wiring (public)
 *   POST   /v1/chat                 General chat (auth)
 *   POST   /v1/agents/:role/chat    Role-specialized chat (auth)
 *   POST   /v1/vision               Image + text (Gemini vision, auth)
 *   GET    /v1/icons/:uuid          ICON-* lookup + last review (public)
 *   GET    /v1/icons/reviews        Cursor page of D1 icon_reviews (public)
 *   POST   /v1/icons/review         Review one PNG by ICON UUID (auth)
 *   POST   /v1/icons/review/stream  NDJSON batch stream (auth, max 8)
 *   POST   /v1/image/generate       Image generation (auth)
 *   POST   /v1/embed                Text embeddings (auth)
 *   POST   /v1/audio/tts            Light ElevenLabs bark (auth, capped)
 *   GET    /v1/spawn/deploy         Spawn deploy contract, or the caller's rows when a JWT is sent
 *   POST   /v1/spawn/deploy         Save model + D1 asset pointers for one Spawn world (Grudge ID JWT)
 *   DELETE /v1/spawn/deploy         Remove the caller's row for ?world=@creator/slug
 *   GET    /v1/admin/usage          Usage analytics (admin)
 *   GET    /v1/admin/health         Provider diagnostics (admin)
 *   GET    /v1/admin/config         Agent role config (admin)
 *   PUT    /v1/admin/config/:role   Update role config (admin)
 */

import {
  DEFAULT_GEMINI_MODEL,
  DEFAULT_CF_MODEL,
  STRONG_CF_MODEL,
  DEFAULT_GROQ_MODEL,
  isGeminiModel,
  isGeminiByokConfigured,
  isGroqConfigured,
  runWorkersAi,
} from './lib/aiRunner.js';
import {
  isPuterDeployerConfigured,
  isPuterModel,
  isRetiredCohereModel,
  runPuterChat,
  getPuterDeployerToken,
  clipMessages,
  PUTER_FABLE,
  PUTER_ASTRA,
  PUTER_MAX_MESSAGES,
  PUTER_MAX_CHARS,
} from './lib/puterAi.js';
import {
  isElevenConfigured,
  runElevenTts,
  TTS_MAX_CHARS,
  TTS_RPM,
  TTS_DAILY,
} from './lib/elevenLabsLight.js';
import {
  HUB_VERSION,
  AGENT_SKILLS,
  ensureAgentList,
  getRoleConfig,
  listAgentSkills,
  CF_MODELS,
} from './lib/agentSkills.js';
import {
  ownerGrudgeId,
  fleetModelIds,
  spawnDeployContract,
  parseDeployBody,
  roleEnabled,
  manifestFromRow,
} from './lib/spawnDeploy.js';
import {
  buildContextPack,
  ONE_TRUTH,
  AI_DEPLOYABLE,
  GAME_DEPLOYMENTS,
  DEPLOY_HARDENING,
  CONTEXT_VERSION,
} from './lib/fleetContext.js';
import { listEnvRecipes } from './lib/envRecipes.js';
// Self-healing layer (circuit breaker DO + tiered cron probes) — see src/
import { runScheduler } from './src/scheduler.ts';
import { getLatestReport } from './src/healer.ts';
export { LegionBreaker } from './src/circuit-breaker.ts';

const HEALER_CRON = '* * * * *';
// New modules expect GOOGLE_AI_API_KEY; this hub stores Gemini as GEMINI_API_KEY.
function healerEnv(env) {
  const e = Object.create(env);
  e.GOOGLE_AI_API_KEY = env.GOOGLE_AI_API_KEY || env.GEMINI_API_KEY;
  return e;
}
import { Observatory } from './lib/observatory-client.js';
import {
  handleIconLookup,
  handleIconReviewsList,
  handleIconReviewPost,
  handleIconReviewStream,
} from './lib/iconReview.js';

const DEFAULT_OBS_ENDPOINT =
  'https://grudge-fleet-harbor.grudge.workers.dev/api/observatory';

function fleetObs(env, ctx) {
  if (!env.OBSERVATORY_KEY) return null;
  // Prefer var/secret OBSERVATORY_URL; fall back to fleet harbor (obs.* DNS may be pending)
  const endpoint = (env.OBSERVATORY_URL || DEFAULT_OBS_ENDPOINT).replace(/\/$/, '');
  return new Observatory({
    endpoint,
    source: 'grudge-ai-hub',
    key: env.OBSERVATORY_KEY,
    // Post-response telemetry — never block the AI response on log ingest
    waitUntil: ctx.waitUntil.bind(ctx),
  });
}

// ════════════════════════════════════════════════════════════════
//  Enhanced Observability (Mission #18-19)
// ════════════════════════════════════════════════════════════════

function redactSensitive(value) {
  if (!value) return value;
  const str = String(value);
  if (str.toLowerCase().includes('bearer ') || 
      str.toLowerCase().includes('authorization') ||
      str.toLowerCase().includes('api') ||
      str.toLowerCase().includes('key') ||
      str.toLowerCase().includes('token')) {
    return '[REDACTED]';
  }
  return str;
}

function logStructuredRequest(env, { requestId, method, path, ip, userAgent }) {
  const logEntry = {
    timestamp: new Date().toISOString(),
    requestId,
    type: 'request',
    method,
    path,
    ip,
    userAgent,
  };
  console.log(JSON.stringify(logEntry));
}

function logStructuredError(env, { requestId, path, error, details, stack, ip }) {
  const logEntry = {
    timestamp: new Date().toISOString(),
    requestId,
    type: 'error',
    error,
    path,
    details: redactSensitive(details),
    stack: stack ? redactSensitive(stack) : undefined,
    ip,
  };
  console.error(JSON.stringify(logEntry));
}

function getRateLimitForPath(pathname, auth, env) {
  const isAdmin = auth.scope === 'admin';
  
  // Expensive generation/deploy routes get tighter limits
  if (pathname.includes('/image/generate')) {
    return {
      rpm: isAdmin ? 60 : 10,
      retryAfter: 120,
      category: 'image_generation',
    };
  }
  
  if (pathname.includes('/audio/tts')) {
    return {
      rpm: isAdmin ? 20 : 4,
      retryAfter: 300,
      category: 'audio_tts',
    };
  }
  
  if (pathname.includes('/vision')) {
    return {
      rpm: isAdmin ? 100 : 20,
      retryAfter: 90,
      category: 'vision',
    };
  }
  
  if (pathname.includes('puter') || pathname.includes('fable') || pathname.includes('astra')) {
    return {
      rpm: parseInt(env.PUTER_RPM || '8', 10),
      retryAfter: 180,
      category: 'puter_premium',
    };
  }
  
  // Admin routes
  if (pathname.startsWith('/v1/admin')) {
    return {
      rpm: parseInt(env.RATE_LIMIT_RPM_ADMIN || '300', 10),
      retryAfter: 60,
      category: 'admin',
    };
  }
  
  // Default chat/API routes
  return {
    rpm: isAdmin 
      ? parseInt(env.RATE_LIMIT_RPM_ADMIN || '300', 10)
      : (auth.rpmLimit || parseInt(env.RATE_LIMIT_RPM || '60', 10)),
    retryAfter: 60,
    category: 'default',
  };
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const method = request.method;
    const origin = request.headers.get('Origin') || '';
    const requestId = crypto.randomUUID();
    const obs = fleetObs(env, ctx);
    const t0 = Date.now();
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';

    // ── CORS preflight ─────────────────────────────────────────
    if (method === 'OPTIONS') {
      return corsResponse(new Response(null, { status: 204 }), origin);
    }

    try {
      logStructuredRequest(env, {
        requestId,
        method,
        path: url.pathname,
        ip,
        userAgent: redactSensitive(request.headers.get('User-Agent') || ''),
      });
      // ── Maintenance mode check ─────────────────────────────────
      const maintenance = await env.KV.get('flag:maintenance');
      if (maintenance === 'true' && !url.pathname.startsWith('/v1/admin')) {
        return finish(obs, request, corsResponse(json({ error: 'AI Hub is under maintenance', retry_after: 60 }, 503), origin), t0);
      }

      // ── Router ─────────────────────────────────────────────────

      // Public gateway routes (worker-owned) — no auth
      if (url.pathname === '/v1/health/detail' && method === 'GET') {
        if (!env.LEGION_BREAKER) {
          return finish(obs, request, corsResponse(json({ error: 'health detail not bound on this worker' }, 503), origin), t0);
        }
        return finish(obs, request, corsResponse(json(await getLatestReport(healerEnv(env))), origin), t0);
      }
      if (url.pathname === '/health' || url.pathname === '/v1/health' || url.pathname === '/api/health') {
        return finish(obs, request, corsResponse(await handleHealth(env), origin), t0);
      }
      if (url.pathname === '/v1/agents' && method === 'GET') {
        return finish(obs, request, corsResponse(await handleListAgents(env), origin), t0);
      }
      // Public model/catalog discovery (fleet clients + info site)
      if ((url.pathname === '/v1/models' || url.pathname === '/v1/catalog') && method === 'GET') {
        return finish(obs, request, corsResponse(await handlePublicModels(env), origin), t0);
      }
      if (url.pathname === '/v1/ssot' && method === 'GET') {
        return finish(obs, request, corsResponse(handleSsotPointers(), origin), t0);
      }
      if ((url.pathname === '/v1/env-recipes' || url.pathname === '/v1/recipes') && method === 'GET') {
        return finish(obs, request, corsResponse(json({
          version: HUB_VERSION,
          context_version: CONTEXT_VERSION,
          ...listEnvRecipes(),
        }), origin), t0);
      }
      if ((url.pathname === '/v1/games' || url.pathname === '/v1/deployments') && method === 'GET') {
        return finish(obs, request, corsResponse(handleGameDeployments(), origin), t0);
      }
      if (url.pathname === '/v1/spawn/deploy' && method === 'GET' && !request.headers.get('Authorization')) {
        return finish(obs, request, corsResponse(json(spawnDeployContract(currentModelIds(env))), origin), t0);
      }
      if (url.pathname === '/v1/icons/reviews' && method === 'GET') {
        return finish(obs, request, corsResponse(await handleIconReviewsList(url, env), origin), t0);
      }
      if (url.pathname.startsWith('/v1/icons/') && method === 'GET') {
        const looked = await handleIconLookup(url, env);
        if (looked) return finish(obs, request, corsResponse(looked, origin), t0);
      }
      // Full fleet context pack for agents (info, GRD, agentic, deploy)
      if (
        (url.pathname === '/v1/context' ||
          url.pathname === '/v1/fleet-context' ||
          url.pathname === '/v1/ai-context') &&
        method === 'GET'
      ) {
        return finish(obs, request, corsResponse(json(buildContextPack()), origin), t0);
      }
      // Public agent skills catalog (system skills SSOT for fleet + puter toolkit)
      if ((url.pathname === '/v1/skills' || url.pathname === '/v1/agent-skills') && method === 'GET') {
        return finish(
          obs,
          request,
          corsResponse(
            json({
              ok: true,
              version: HUB_VERSION,
              context_version: CONTEXT_VERSION,
              context: 'https://ai.grudge-studio.com/v1/context',
              count: Object.keys(AGENT_SKILLS).length,
              skills: listAgentSkills(),
              models: {
                default: DEFAULT_GEMINI_MODEL,
                workers_ai_fast: CF_MODELS.fast,
                workers_ai_strong: CF_MODELS.strong,
                workers_ai_scout: CF_MODELS.scout,
              },
              waterfall: [
                'gemini-byok',
                'groq (if GROQ_API_KEY)',
                'workers-ai-binding cascade',
                'workers-ai-rest (optional token)',
              ],
              load_hint:
                'Agents: GET /v1/context first for Grudge Studio + info + GRD/agentic deploy map',
            }),
            origin,
          ),
          t0,
        );
      }
      // Rapier fleet physics agent context (public — no auth)
      if (url.pathname === '/v1/rapier/checklist' && method === 'GET') {
        return finish(obs, request, corsResponse(handleRapierChecklist(), origin), t0);
      }
      if (url.pathname === '/v1/rapier/system' && method === 'GET') {
        return finish(obs, request, corsResponse(handleRapierSystem(), origin), t0);
      }

      // UI + gruda-agent API — proxy to Vercel (handles ?grudge_token= SSO landing)
      if (!url.pathname.startsWith('/v1/')) {
        return finish(obs, request, await proxyToUi(request, env, origin), t0);
      }

      // ── Payload size guard ───────────────────────────────────
      const maxBytes = parseInt(env.MAX_PAYLOAD_BYTES || '65536', 10);
      if (method === 'POST') {
        const contentLength = parseInt(request.headers.get('content-length') || '0', 10);
        if (contentLength > maxBytes) {
          return finish(obs, request, corsResponse(json({ error: `Payload too large (max ${maxBytes} bytes)` }, 413), origin), t0);
        }
      }

      // ── Auth required beyond this point ────────────────────────
      const auth = await authenticate(request, env);
      if (auth.error) {
        logStructuredError(env, {
          requestId,
          path: url.pathname,
          error: 'authentication_failed',
          details: auth.error,
          ip,
        });
        return finish(obs, request, corsResponse(json({ error: auth.error }, 401), origin), t0);
      }

      // ── Rate limiting ──────────────────────────────────────────
      const rateLimitConfig = getRateLimitForPath(url.pathname, auth, env);
      const rateKey = auth.keyId ? `rl:key:${auth.keyId}` : `rl:ip:${ip}`;
      
      const limited = await checkRateLimit(env.KV, rateKey, rateLimitConfig.rpm, { failClosed: false });
      if (limited) {
        await logRequest(env, { requestId, apiKeyId: auth.keyId, role: null, provider: 'none', model: null, status: 'rate-limited', latencyMs: 0 });
        logStructuredError(env, {
          requestId,
          path: url.pathname,
          error: 'rate_limit_exceeded',
          limit: rateLimitConfig.rpm,
          ip,
        });
        const res = corsResponse(json({ 
          error: 'Rate limit exceeded', 
          retry_after: rateLimitConfig.retryAfter,
          limit: rateLimitConfig.rpm,
          path_category: rateLimitConfig.category,
        }, 429), origin);
        res.headers.set('Retry-After', String(rateLimitConfig.retryAfter));
        res.headers.set('X-RateLimit-Limit', String(rateLimitConfig.rpm));
        res.headers.set('X-Request-Id', requestId);
        return finish(obs, request, res, t0);
      }

      // ── Authenticated routes ───────────────────────────────────

      // POST /v1/chat  (+ /v1/agent alias used by poker Worker)
      if ((url.pathname === '/v1/chat' || url.pathname === '/v1/agent') && method === 'POST') {
        return finish(obs, request, corsResponse(await handleChat(request, env, auth, requestId, 'general'), origin), t0);
      }

      // POST /v1/agents/:role/chat
      // roles may include digits (grudge6) and short aliases (3d, ui, ux)
      const roleMatch = url.pathname.match(/^\/v1\/agents\/([a-z0-9]+)\/chat$/);
      if (roleMatch && method === 'POST') {
        return finish(obs, request, corsResponse(await handleChat(request, env, auth, requestId, roleMatch[1]), origin), t0);
      }

      // Convenience aliases for ui.grudge-studio.com + fleet UI clients
      // POST /v1/ui/chat  → ui agent
      // POST /v1/ux/chat  → ux agent
      if (url.pathname === '/v1/ui/chat' && method === 'POST') {
        return finish(obs, request, corsResponse(await handleChat(request, env, auth, requestId, 'ui'), origin), t0);
      }
      if (url.pathname === '/v1/ux/chat' && method === 'POST') {
        return finish(obs, request, corsResponse(await handleChat(request, env, auth, requestId, 'ux'), origin), t0);
      }

      // POST /v1/vision — Gemini multimodal (logo analysis, screenshots, etc.)
      if (url.pathname === '/v1/vision' && method === 'POST') {
        return finish(obs, request, corsResponse(await handleVision(request, env, auth, requestId), origin), t0);
      }
      if (url.pathname === '/v1/icons/review/stream' && method === 'POST') {
        return finish(obs, request, corsResponse(handleIconReviewStream(request, env, auth, requestId), origin), t0);
      }
      if (url.pathname === '/v1/icons/review' && method === 'POST') {
        return finish(obs, request, corsResponse(await handleIconReviewPost(request, env, auth, requestId), origin), t0);
      }

      // POST /v1/image/generate
      if (url.pathname === '/v1/image/generate' && method === 'POST') {
        return finish(obs, request, corsResponse(await handleImageGenerate(request, env, auth, requestId), origin), t0);
      }

      // POST /v1/embed
      if (url.pathname === '/v1/embed' && method === 'POST') {
        return finish(obs, request, corsResponse(await handleEmbed(request, env, auth, requestId), origin), t0);
      }

      // POST /v1/audio/tts — light ElevenLabs (JWT / member, not fleet-key spend)
      if (url.pathname === '/v1/audio/tts' && method === 'POST') {
        return finish(obs, request, corsResponse(await handleLightTts(request, env, auth, requestId), origin), t0);
      }

      if (url.pathname === '/v1/spawn/deploy' && method === 'GET') {
        return finish(obs, request, corsResponse(await handleSpawnDeployList(url, env, auth), origin), t0);
      }
      if (url.pathname === '/v1/spawn/deploy' && method === 'POST') {
        return finish(obs, request, corsResponse(await handleSpawnDeploySave(request, env, auth), origin), t0);
      }
      if (url.pathname === '/v1/spawn/deploy' && method === 'DELETE') {
        return finish(obs, request, corsResponse(await handleSpawnDeployDelete(url, env, auth), origin), t0);
      }

      // ── Admin routes ───────────────────────────────────────────
      if (url.pathname.startsWith('/v1/admin')) {
        if (auth.scope !== 'admin') {
          return corsResponse(json({ error: 'Admin access required' }, 403), origin);
        }

        if (url.pathname === '/v1/admin/usage' && method === 'GET') {
          return corsResponse(await handleAdminUsage(url, env), origin);
        }
        if (url.pathname === '/v1/admin/health' && method === 'GET') {
          return corsResponse(await handleAdminHealth(env), origin);
        }
        if (url.pathname === '/v1/admin/config' && method === 'GET') {
          return corsResponse(await handleAdminConfig(env), origin);
        }
        const configMatch = url.pathname.match(/^\/v1\/admin\/config\/([a-z]+)$/);
        if (configMatch && method === 'PUT') {
          return corsResponse(await handleAdminUpdateConfig(request, env, configMatch[1]), origin);
        }
      }

      return finish(obs, request, corsResponse(json({ error: 'Not found' }, 404), origin), t0);
    } catch (err) {
      obs?.error(String(err), { path: url.pathname, request_id: requestId });
      logStructuredError(env, {
        requestId,
        path: url.pathname,
        error: 'unhandled_exception',
        details: err.message || String(err),
        stack: err.stack,
        ip,
      });
      console.error('Unhandled error:', err);
      return corsResponse(json({ error: 'Internal server error', request_id: requestId }, 500), origin);
    }
  },

  // Legacy AI_EVENTS consumer (kept so domain worker can redeploy while queue is still attached).
  async queue(batch) {
    for (const msg of batch.messages) {
      try {
        msg.ack();
      } catch {
        /* ignore */
      }
    }
  },

  /**
   * Daily growth smoke — free-AI attach + Spawn doors.
   * Writes KV growth:last-check. Does not mutate games or spend paid lanes.
   */
  async scheduled(event, env, ctx) {
    // Every-minute cron = self-healing probes only. Daily cron keeps the growth smoke.
    if (event.cron === HEALER_CRON) {
      ctx.waitUntil(runScheduler(healerEnv(env), event.scheduledTime).catch(() => {}));
      return;
    }
    ctx.waitUntil(runGrowthCadenceCheck(env, event));
  },
};

function finish(obs, request, response, t0) {
  const latencyMs = Date.now() - t0;
  
  if (obs) {
    const path = new URL(request.url).pathname;
    if (!path.startsWith('/v1/admin')) {
      obs.http({
        method: request.method,
        path,
        status: response.status,
        latency_ms: latencyMs,
      });
    }
  }
  
  // Add request ID and latency headers to all responses
  const headers = new Headers(response.headers);
  if (!headers.has('X-Request-Id')) {
    const url = new URL(request.url);
    const requestId = url.searchParams.get('request_id') || crypto.randomUUID();
    headers.set('X-Request-Id', requestId);
  }
  headers.set('X-Response-Time', `${latencyMs}ms`);
  
  // Log structured response
  const path = new URL(request.url).pathname;
  console.log(JSON.stringify({
    timestamp: new Date().toISOString(),
    type: 'response',
    method: request.method,
    path,
    status: response.status,
    latency_ms: latencyMs,
  }));
  
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}


// ════════════════════════════════════════════════════════════════
//  Authentication
// ════════════════════════════════════════════════════════════════

async function authenticate(request, env) {
  const header = request.headers.get('Authorization') || '';
  const apiKey = header.startsWith('Bearer ') ? header.slice(7) : header;

  if (!apiKey) {
    console.warn(JSON.stringify({
      timestamp: new Date().toISOString(),
      type: 'auth',
      status: 'missing_header',
      path: new URL(request.url).pathname,
    }));
    return { error: 'Missing Authorization header (Bearer <api-key|grudge_jwt>)' };
  }

  // 0) Server fleet key (Forge free-ai / same-origin game rewrites)
  const fleetKey = (env.GRUDGE_AI_KEY || env.LEGION_HUB_API_KEY || '').trim();
  if (fleetKey && apiKey === fleetKey) {
    return {
      keyId: 'grudge-ai-key',
      name: 'fleet',
      scope: 'member',
      tier: 'fleet',
      rpmLimit: 120,
      authType: 'grudge_ai_key',
    };
  }

  // 1) Fleet Grudge ID JWT (same secret as Railway / id gateway) — member chat
  if (env.JWT_SECRET && apiKey.split('.').length === 3) {
    const payload = await verifyHs256Jwt(apiKey, env.JWT_SECRET);
    if (payload) {
      const grudgeId = String(payload.grudge_id || payload.sub || payload.userId || 'jwt-user');
      const tier = String(payload.tier || payload.role || 'member');
      const scope = tier === 'admin' || tier === 'master_admin' ? 'admin' : 'member';
      return {
        keyId: `jwt:${grudgeId}`,
        name: grudgeId,
        scope,
        tier,
        rpmLimit: scope === 'admin' ? 300 : 120,
        authType: 'grudge_jwt',
      };
    }
  }

  // 2) Hash the key and look up in D1 api_keys
  const keyHash = await sha256(apiKey);

  try {
    const row = await env.DB.prepare(
      'SELECT id, name, scope, tier, rpm_limit, enabled FROM api_keys WHERE key_hash = ?'
    ).bind(keyHash).first();

    if (!row) {
      console.warn(JSON.stringify({
        timestamp: new Date().toISOString(),
        type: 'auth',
        status: 'invalid_key',
        path: new URL(request.url).pathname,
      }));
      return { error: 'Invalid API key or JWT' };
    }
    if (!row.enabled) {
      console.warn(JSON.stringify({
        timestamp: new Date().toISOString(),
        type: 'auth',
        status: 'disabled_key',
        keyId: row.id,
        path: new URL(request.url).pathname,
      }));
      return { error: 'API key disabled' };
    }

    // Update last_used (fire and forget)
    env.DB.prepare('UPDATE api_keys SET last_used = datetime(\'now\') WHERE id = ?')
      .bind(row.id).run().catch(() => {});

    return { keyId: row.id, name: row.name, scope: row.scope, tier: row.tier, rpmLimit: row.rpm_limit, authType: 'api_key' };
  } catch (err) {
    // D1 unavailable — allow with default limits if key matches env fallback
    console.warn(JSON.stringify({
      timestamp: new Date().toISOString(),
      type: 'auth',
      status: 'd1_unavailable',
      error: err.message,
      path: new URL(request.url).pathname,
    }));
    const fallbackKey = env.VPS_INTERNAL_KEY;
    if (fallbackKey && apiKey === fallbackKey) {
      return { keyId: 'env-fallback', name: 'internal', scope: 'admin', tier: 'internal', rpmLimit: 300, authType: 'env' };
    }
    return { error: 'Authentication service unavailable' };
  }
}

/** Workers-compatible HS256 JWT verify (Grudge ID tokens). */
async function verifyHs256Jwt(token, secret) {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey(
      'raw',
      enc.encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['verify'],
    );
    const sigInput = enc.encode(`${parts[0]}.${parts[1]}`);
    const sigB64 = parts[2].replace(/-/g, '+').replace(/_/g, '/');
    const pad = '='.repeat((4 - (sigB64.length % 4)) % 4);
    const sigBin = atob(sigB64 + pad);
    const sig = new Uint8Array(sigBin.length);
    for (let i = 0; i < sigBin.length; i++) sig[i] = sigBin.charCodeAt(i);
    const ok = await crypto.subtle.verify('HMAC', key, sig, sigInput);
    if (!ok) return null;
    const payloadJson = new TextDecoder().decode(
      Uint8Array.from(atob(parts[1].replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (parts[1].length % 4)) % 4)), (c) => c.charCodeAt(0)),
    );
    const payload = JSON.parse(payloadJson);
    if (payload.exp && payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch {
    return null;
  }
}

async function sha256(text) {
  const data = new TextEncoder().encode(text);
  const hash = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(hash)].map(b => b.toString(16).padStart(2, '0')).join('');
}


// ════════════════════════════════════════════════════════════════
//  Rate Limiting (KV-based sliding window)
// ════════════════════════════════════════════════════════════════

async function checkRateLimit(kv, key, maxRpm, { failClosed = false } = {}) {
  try {
    if (!kv) return failClosed;
    const now = Math.floor(Date.now() / 1000);
    const windowKey = `${key}:${Math.floor(now / 60)}`;
    const count = parseInt(await kv.get(windowKey) || '0', 10);

    if (count >= maxRpm) return true;

    kv.put(windowKey, String(count + 1), { expirationTtl: 120 }).catch(() => {});
    return false;
  } catch {
    return failClosed;
  }
}

/** Daily counter. Returns true when over cap. Paid paths fail closed if KV down. */
async function checkDailyCap(kv, key, max, { failClosed = true } = {}) {
  try {
    if (!kv) return failClosed;
    const day = new Date().toISOString().slice(0, 10);
    const windowKey = `${key}:${day}`;
    const count = parseInt(await kv.get(windowKey) || '0', 10);
    if (count >= max) return true;
    kv.put(windowKey, String(count + 1), { expirationTtl: 172800 }).catch(() => {});
    return false;
  } catch {
    return failClosed;
  }
}

function isFleetServiceKey(auth) {
  return auth?.authType === 'grudge_ai_key' || auth?.tier === 'fleet';
}


// ════════════════════════════════════════════════════════════════
//  Handlers
// ════════════════════════════════════════════════════════════════

/** GET /health · /api/health — fleet health + GRUDA Agent status-bar fields */
async function handleHealth(env) {
  const healthStart = Date.now();
  const vpsStatus = await getVpsHealthStatus(env);
  const uiOrigin = (env.UI_ORIGIN || 'https://grudaagent.vercel.app').replace(/\/$/, '');

  // Merge UI /api/health (Grok XAI + server hub key flags) when reachable
  let ui = null;
  let uiLatencyMs = null;
  try {
    const uiStart = Date.now();
    const r = await fetch(`${uiOrigin}/api/health`, {
      signal: AbortSignal.timeout(4500),
      headers: { Accept: 'application/json' },
    });
    uiLatencyMs = Date.now() - uiStart;
    if (r.ok) ui = await r.json();
  } catch {
    /* UI probe optional */
  }

  const geminiOk = isGeminiByokConfigured(env);
  // This worker IS the Grudge AI hub — always true when health responds
  const grudgeAi = true;
  const grok = !!(ui?.grok || env.XAI_API_KEY);

  // Service metrics
  let dbHealthy = false;
  let kvHealthy = false;
  let dbLatencyMs = null;
  let kvLatencyMs = null;
  
  try {
    const dbStart = Date.now();
    await env.DB.prepare('SELECT 1').first();
    dbLatencyMs = Date.now() - dbStart;
    dbHealthy = true;
  } catch {
    dbHealthy = false;
  }
  
  try {
    const kvStart = Date.now();
    await env.KV.get('health:check');
    kvLatencyMs = Date.now() - kvStart;
    kvHealthy = true;
  } catch {
    kvHealthy = false;
  }

  return json({
    status: 'ok',
    ok: true,
    service: 'grudge-ai-hub',
    version: HUB_VERSION,
    environment: env.ENVIRONMENT || 'production',
    observability: {
      structured_logging: 'enabled',
      request_tracking: 'enabled',
      error_redaction: 'enabled',
      latency_tracking: 'enabled',
    },
    service_metrics: {
      db_healthy: dbHealthy,
      db_latency_ms: dbLatencyMs,
      kv_healthy: kvHealthy,
      kv_latency_ms: kvLatencyMs,
      ui_latency_ms: uiLatencyMs,
      health_response_ms: Date.now() - healthStart,
    },
    rate_limiting: {
      enabled: true,
      per_ip: true,
      per_user: true,
      default_rpm: parseInt(env.RATE_LIMIT_RPM || '60', 10),
      admin_rpm: parseInt(env.RATE_LIMIT_RPM_ADMIN || '300', 10),
      image_gen_rpm: 10,
      tts_rpm: 4,
      puter_rpm: parseInt(env.PUTER_RPM || '8', 10),
      retry_after_header: true,
    },
    providers: {
      gemini_byok: geminiOk ? 'configured' : 'missing',
      workers_ai: 'available',
      workers_ai_strong: env.STRONG_AI_MODEL || STRONG_CF_MODEL,
      workers_ai_fast: env.FALLBACK_AI_MODEL || DEFAULT_CF_MODEL,
      groq: isGroqConfigured(env) ? 'configured' : 'missing',
      puter: isPuterDeployerConfigured(env) ? 'deployer-token' : 'user-pays-header',
      puter_models: [PUTER_FABLE, PUTER_ASTRA],
      elevenlabs: isElevenConfigured(env) ? 'configured' : 'missing',
      poly_pizza: env.POLY_PIZZA_API_KEY || env.POLY_PIZZA_API ? 'configured' : 'missing',
      vps_ai_agent: vpsStatus,
      grudge_jwt: env.JWT_SECRET ? 'configured' : 'optional',
      xai_grok: grok ? 'configured' : (ui ? 'ui_missing' : 'unknown'),
    },
    llm_waterfall: [
      geminiOk ? 'gemini-byok' : 'gemini-byok (missing key)',
      isGroqConfigured(env) ? 'groq' : 'groq (missing key)',
      'workers-ai-binding (strong→fast)',
      env.WORKERS_AI_USER_TOKEN ? 'workers-ai-rest' : 'workers-ai-rest (optional token)',
      'puter Fable 5.1 / Astra 6 opt-in (X-Puter-Token User-Pays)',
    ],
    abuse: {
      rpm_default: parseInt(env.RATE_LIMIT_RPM || '60', 10),
      rpm_puter: parseInt(env.PUTER_RPM || '8', 10),
      rpm_tts: TTS_RPM,
      puter_daily: parseInt(env.PUTER_DAILY || '40', 10),
      tts_daily: TTS_DAILY,
      tts_max_chars: TTS_MAX_CHARS,
      fleet_key_cannot_spend_puter_or_eleven: true,
      kv_fail_closed_paid: true,
      retired: ['cohere'],
    },
    fleet: {
      identity: 'https://id.grudge-studio.com',
      gameData: 'https://grudge-api-production-0d46.up.railway.app',
      objectStore: 'https://objectstore.grudge-studio.com/api/v1',
      assets: 'https://assets.grudge-studio.com',
      docs: 'https://info.grudge-studio.com',
      docs_hub: 'https://info.grudge-studio.com/docs',
      codex: 'https://info.grudge-studio.com/docs/CANONICAL_CODEX.md',
      ui: uiOrigin,
      puter: 'https://puter.grudge-studio.com',
      puter_space: 'https://ai.grudge-studio.com/puter-space',
      grudachain: 'https://grudachain.grudge-studio.com',
      coder: 'https://coder.grudge-studio.com',
      forge: 'https://forge.grudge-studio.com',
      open: 'https://open.grudge-studio.com',
      warlords: 'https://grudgewarlords.com',
      canonical: 'https://objectstore.grudge-studio.com/api/v1/fleet-canonical.json',
      grok_build: 'https://ai.grudge-studio.com/v1/ssot',
      skills: 'https://ai.grudge-studio.com/v1/skills',
      context: 'https://ai.grudge-studio.com/v1/context',
    },
    context_version: CONTEXT_VERSION,
    ai_planes: Object.keys(AI_DEPLOYABLE),
    deploy_hardening_principles: DEPLOY_HARDENING.principles.slice(0, 4),
    // ── Status-bar contract for GRUDA Agent UI (public/index.html checkHealth) ──
    grok,
    grudgeAi,
    treaty: ui?.treaty !== false,
    serverless: ui?.serverless !== false,
    // Node light = runtime serving traffic (worker + UI API), not only local persistent process
    node: true,
    nodeRunner: ui?.nodeRunner === true,
    nodeMode: ui?.nodeMode || (ui?.serverless !== false ? 'serverless' : 'persistent'),
    nodeLabel: ui?.nodeLabel
      || (ui?.nodeRunner
        ? 'Local Node runner online'
        : 'Cloud API online (Workers + serverless Node)'),
    skills: Object.keys(AGENT_SKILLS).length,
    ui_health: ui
      ? {
          ok: !!ui.ok,
          grok: !!ui.grok,
          grudgeAi: !!ui.grudgeAi,
          skills: ui.skills,
          node: ui.node !== false,
          nodeRunner: !!ui.nodeRunner,
        }
      : { ok: false, note: 'UI health probe failed — check UI_ORIGIN' },
    public_routes: [
      '/health',
      '/api/health',
      '/v1/agents',
      '/v1/models',
      '/v1/games',
      '/v1/ssot',
      '/v1/skills',
      '/v1/context',
      '/v1/env-recipes',
      '/puter-space',
    ],
    agent_skill_count: Object.keys(AGENT_SKILLS).length,
    timestamp: new Date().toISOString(),
  });
}

function handleSsotPointers() {
  return json({
    ok: true,
    version: HUB_VERSION,
    context_version: CONTEXT_VERSION,
    /** Full contextual pack — agents should load this for Grudge Studio understanding */
    context: 'https://ai.grudge-studio.com/v1/context',
    codex: ONE_TRUTH.docs_codex,
    docs: ONE_TRUTH.docs,
    info: 'https://info.grudge-studio.com',
    fleet_canonical: ONE_TRUTH.fleet_canonical,
    warlords_production: ONE_TRUTH.warlords_production,
    docs_catalog: ONE_TRUTH.docs_catalog,
    /** ONE TRUTH identity — browser login only; never invent parallel auth hosts. */
    auth: ONE_TRUTH.identity,
    auth_login: ONE_TRUTH.identity_login,
    game_api: ONE_TRUTH.player_state,
    /** Shared account bag / characters / wallet (JWT from Grudge ID). */
    account_api: `${ONE_TRUTH.player_state}/api/account`,
    characters_api: `${ONE_TRUTH.player_state}/api/characters`,
    wallet_api: `${ONE_TRUTH.player_state}/api/wallet`,
    definitions: ONE_TRUTH.definitions,
    ai: ONE_TRUTH.ai,
    skills: ONE_TRUTH.ai_skills,
    env_recipes: 'https://ai.grudge-studio.com/v1/env-recipes',
    wiring: 'https://github.com/MolochDaGod/grudge-ai-hub/blob/main/docs/WIRING.md',
    puter: ONE_TRUTH.puter,
    puter_space: ONE_TRUTH.puter_space,
    puter_dashboard: 'https://puter.grudge-studio.com/dashboard',
    /** GRD / Grudachain agentic IDE plane */
    grd: 'https://coder.grudge-studio.com',
    grudachain: 'https://grudachain.grudge-studio.com',
    coder: 'https://coder.grudge-studio.com',
    forge: 'https://forge.grudge-studio.com',
    forge_free_ai: 'https://forge.grudge-studio.com/api/free-ai/',
    foundry: 'https://character.grudge-studio.com',
    warlords: 'https://grudgewarlords.com',
    open: 'https://open.grudge-studio.com',
    grudox: 'https://grudox.grudge-studio.com',
    grudox_account: 'https://grudox.grudge-studio.com/account',
    grudox_arcade: 'https://grudox.grudge-studio.com/arcade/',
    arena_play: 'https://grudox.grudge-studio.com/arcade/play/arena',
    arena_ws: '/api/arena',
    room: 'https://voxgrudge-grudox-room-production.up.railway.app',
    vibe_pack: ONE_TRUTH.vibe_pack,
    games: 'https://ai.grudge-studio.com/v1/games',
    rest: ONE_TRUTH.rest,
    assets: ONE_TRUTH.binaries,
    fleet_js: 'https://assets.grudge-studio.com/js/grudge-fleet.js',
    icons: {
      registry: 'https://info.grudge-studio.com/api/v1/icon-registry.json',
      search_index: 'https://info.grudge-studio.com/api/v1/icon-search-index.json',
      browser: 'https://info.grudge-studio.com/ICON_BROWSER.html',
      docs: 'https://info.grudge-studio.com/docs/ICON-ASSET-LIBRARY.md',
      resolve: 'ICON-* uuid or /icons/... path via resolveIconUrl — never hardcode github.io',
      lookup: 'GET https://ai.grudge-studio.com/v1/icons/{ICON-UUID}',
      review: 'POST https://ai.grudge-studio.com/v1/icons/review',
      stream: 'POST https://ai.grudge-studio.com/v1/icons/review/stream',
    },
    token_keys: ONE_TRUTH.token_keys,
    ai_deployable: Object.fromEntries(
      Object.entries(AI_DEPLOYABLE).map(([k, v]) => [
        k,
        { id: v.id, host: v.host || v.hosts?.[0], role: v.role },
      ]),
    ),
    deploy_hardening: DEPLOY_HARDENING.post_deploy_smoke,
    rapier_api: 'https://rapier.rs/docs/api/javascript/JavaScript3D',
    rapier_checklist: '/v1/rapier/checklist',
    /** Growth cadence — free AI · Spawn · game improvement schedule */
    growth: {
      id: 'grudge-ai-spawn-growth',
      doc: 'https://github.com/MolochDaGod/grudge-ai-hub/blob/main/docs/GROWTH_CADENCE_SSOT.md',
      free_ai_join: 'https://github.com/MolochDaGod/grudge-ai-hub/blob/main/docs/FREE_AI_JOIN_SSOT.md',
      dev_tool_cadence:
        'https://github.com/Grudge-Warlords/grudge-dev-tool/blob/main/docs/ai-spawn-growth-cadence.md',
      lanes: ['daily', 'weekly', 'monthly'],
      brain: 'https://ai.grudge-studio.com',
      forge_free_ai: 'https://forge.grudge-studio.com/api/free-ai/status',
      spawn: 'https://www.spawn.co/llms.txt',
      last_check: 'KV key growth:last-check (cron)',
    },
  });
}

/** Cron: probe free-AI join surfaces; store summary in KV (no secrets, no paid spend). */
async function runGrowthCadenceCheck(env, event) {
  const probes = [
    { id: 'legion-self', url: null },
    { id: 'forge-free-ai', url: 'https://forge.grudge-studio.com/api/free-ai/status' },
    { id: 'spawn-llms', url: 'https://www.spawn.co/llms.txt' },
  ];
  const results = [];
  for (const p of probes) {
    if (!p.url) {
      results.push({ id: p.id, ok: true, detail: 'cron-self' });
      continue;
    }
    const t0 = Date.now();
    try {
      const res = await fetch(p.url, {
        signal: AbortSignal.timeout(12000),
        headers: { Accept: 'application/json, text/plain, */*' },
      });
      results.push({
        id: p.id,
        ok: res.ok,
        status: res.status,
        ms: Date.now() - t0,
      });
    } catch (e) {
      results.push({
        id: p.id,
        ok: false,
        status: 0,
        ms: Date.now() - t0,
        detail: e instanceof Error ? e.message : String(e),
      });
    }
  }
  const payload = {
    at: new Date().toISOString(),
    cron: event?.cron || null,
    scheduledTime: event?.scheduledTime || null,
    ok: results.every((r) => r.ok),
    results,
    doc: 'docs/GROWTH_CADENCE_SSOT.md',
  };
  try {
    await env.KV.put('growth:last-check', JSON.stringify(payload), {
      expirationTtl: 60 * 60 * 24 * 14,
    });
  } catch (e) {
    console.error('growth cadence KV write failed', e);
  }
  return payload;
}

const RAPIER_SYSTEM = `You are the Grudge Studio Rapier physics deploy agent.
Official Rapier JS 3D API: https://rapier.rs/docs/api/javascript/JavaScript3D
Fleet skill: grudge-rapier. Surfaces: grudgewarlords.com Island3D PhysicsWorld, Mine-Loader WorldPhysics.

HARD RULES:
1. SI meters only — human ~1.8m (capsule r=0.32, halfH=0.55). Never pixel physics.
2. Fixed timestep 1/60 — never variable frame dt alone.
3. Dynamic bodies need density>0 (zero mass = infinite mass).
4. CCT = kinematic position-based; gravity in desired movement; setNextKinematicTranslation.
5. Trimesh colliders on FIXED bodies only — not dynamic.
6. Same create order + same @dimforge/rapier3d-compat version for determinism/snapshots.
7. Package: "@dimforge/rapier3d-compat": "^0.19.3"

Code SSOT:
- GrudgeBuilder: client/src/island3d/physics/PhysicsWorld.ts + fleet/*
- Mine-Loader: artifacts/voxelcraft/src/lib/physics/*
- Docs: GrudgeBuilder/docs/RAPIER_FLEET.md

Deploy grudgewarlords.com: Vercel alias from GrudgeBuilder main (vercel.json).
Do not invent Cannon-ES APIs on Rapier projects. Prefer fleet presets over ad-hoc ColliderDesc.`;

function handleGameDeployments() {
  return json({
    ok: true,
    version: HUB_VERSION,
    context_version: CONTEXT_VERSION,
    brain: 'https://ai.grudge-studio.com',
    auth: 'Bearer Grudge JWT on chat; GET catalog is public. Prefer same-origin /api/ai when listed.',
    player: 'Railway grudge-api-production-0d46 — never D1/Puter bag',
    count: GAME_DEPLOYMENTS.length,
    games: GAME_DEPLOYMENTS,
  });
}

function currentModelIds(env) {
  return fleetModelIds(env, {
    gemini: DEFAULT_GEMINI_MODEL,
    cfFast: DEFAULT_CF_MODEL,
    cfStrong: STRONG_CF_MODEL,
    groq: DEFAULT_GROQ_MODEL,
    fable: PUTER_FABLE,
    astra: PUTER_ASTRA,
    embed: CF_MODELS.embed,
    image: CF_MODELS.image,
  });
}

function spawnJwtRequired() {
  return json({
    error: 'Spawn deploy records require a Grudge ID JWT',
    login: 'https://id.grudge-studio.com/login',
  }, 403);
}

async function handleSpawnDeployList(url, env, auth) {
  const grudgeId = ownerGrudgeId(auth);
  if (!grudgeId) return spawnJwtRequired();
  const world = (url.searchParams.get('world') || '').trim().toLowerCase();
  try {
    if (world) {
      const row = await env.DB.prepare(
        'SELECT * FROM spawn_deploys WHERE grudge_id = ? AND world = ?',
      ).bind(grudgeId, world).first();
      return json({
        ok: true,
        cook: true,
        spawnHttp: false,
        deploy: row ? manifestFromRow(row) : null,
      });
    }
    const { results } = await env.DB.prepare(
      'SELECT * FROM spawn_deploys WHERE grudge_id = ? ORDER BY updated_at DESC LIMIT 40',
    ).bind(grudgeId).all();
    return json({
      ok: true,
      grudgeId,
      count: results.length,
      deploys: results.map(manifestFromRow),
    });
  } catch (err) {
    return json({ error: 'Spawn deploy table is not ready', detail: err.message }, 503);
  }
}

async function handleSpawnDeploySave(request, env, auth) {
  const grudgeId = ownerGrudgeId(auth);
  if (!grudgeId) return spawnJwtRequired();
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'JSON body required' }, 400);
  }
  let parsed;
  try {
    parsed = parseDeployBody(body, currentModelIds(env));
  } catch (err) {
    return json({ error: err.message }, 400);
  }
  if (!(await roleEnabled(env, parsed.role))) {
    return json({ error: 'role is not an enabled Legion agent' }, 400);
  }
  try {
    await env.DB.prepare(
      `INSERT INTO spawn_deploys (grudge_id, world, role, model, assets_json, note, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(grudge_id, world) DO UPDATE SET
         role = excluded.role,
         model = excluded.model,
         assets_json = excluded.assets_json,
         note = excluded.note,
         updated_at = datetime('now')`,
    ).bind(
      grudgeId,
      parsed.world,
      parsed.role,
      parsed.model,
      JSON.stringify(parsed.assets),
      parsed.note,
    ).run();
    const row = await env.DB.prepare(
      'SELECT * FROM spawn_deploys WHERE grudge_id = ? AND world = ?',
    ).bind(grudgeId, parsed.world).first();
    return json({
      ok: true,
      cook: true,
      spawnHttp: false,
      deploy: manifestFromRow(row),
    });
  } catch (err) {
    return json({ error: 'Could not save the Spawn deploy', detail: err.message }, 503);
  }
}

async function handleSpawnDeployDelete(url, env, auth) {
  const grudgeId = ownerGrudgeId(auth);
  if (!grudgeId) return spawnJwtRequired();
  const world = (url.searchParams.get('world') || '').trim().toLowerCase();
  if (!world) return json({ error: 'world query is required' }, 400);
  try {
    const result = await env.DB.prepare(
      'DELETE FROM spawn_deploys WHERE grudge_id = ? AND world = ?',
    ).bind(grudgeId, world).run();
    return json({ ok: true, world, removed: result.meta?.changes || 0 });
  } catch (err) {
    return json({ error: 'Could not remove the Spawn deploy', detail: err.message }, 503);
  }
}

function handleRapierChecklist() {
  return json({
    ok: true,
    service: 'grudge-ai-hub',
    topic: 'rapier-fleet',
    apiDocs: 'https://rapier.rs/docs/api/javascript/JavaScript3D',
    package: { name: '@dimforge/rapier3d-compat', version: '^0.19.3' },
    domains: ['grudgewarlords.com', 'client.grudge-studio.com'],
    code: {
      island3d: 'client/src/island3d/physics/PhysicsWorld.ts',
      fleet: 'client/src/island3d/physics/fleet/',
      skill: 'grudge-rapier',
    },
    checklist: [
      'dep @dimforge/rapier3d-compat@^0.19.3',
      'fixed step 1/60',
      'SI meters + human 1.8m CCT',
      'density>0 on dynamics',
      'trimesh fixed-only',
      'physics debug gated (?physicsDebug=1)',
      'Vercel main → grudgewarlords.com',
    ],
  });
}

function handleRapierSystem() {
  return json({
    ok: true,
    role: 'rapier-deploy',
    system: RAPIER_SYSTEM,
  });
}

/** GET /v1/models — public model + agent catalog for fleet clients */
async function handlePublicModels(env) {
  const agentsRes = await handleListAgents(env);
  let agents = [];
  try {
    const body = await agentsRes.json();
    agents = body.agents || [];
  } catch { /* ignore */ }

  const geminiId = env.DEFAULT_AI_MODEL || DEFAULT_GEMINI_MODEL || 'google/gemini-3.5-flash';
  const models = [
    {
      id: geminiId,
      provider: 'gemini',
      capability: 'chat',
      default: true,
      configured: isGeminiByokConfigured(env),
    },
    {
      id: env.FALLBACK_AI_MODEL || DEFAULT_CF_MODEL || '@cf/meta/llama-3.1-8b-instruct-fast',
      provider: 'workers_ai',
      capability: 'chat',
      default: false,
      configured: true,
    },
    {
      id: env.STRONG_AI_MODEL || STRONG_CF_MODEL,
      provider: 'workers_ai',
      capability: 'chat',
      default: false,
      configured: true,
    },
    {
      id: DEFAULT_GROQ_MODEL,
      provider: 'groq',
      capability: 'chat',
      default: false,
      configured: isGroqConfigured(env),
      note: 'free-tier when GROQ_API_KEY set',
    },
    {
      id: PUTER_FABLE,
      provider: 'puter',
      capability: 'chat',
      default: false,
      configured: true,
      note: 'User-Pays X-Puter-Token. Not default fleet chat.',
    },
    {
      id: PUTER_ASTRA,
      provider: 'puter',
      capability: 'chat',
      default: false,
      configured: true,
      note: 'openai/gpt-6-astra via Puter. User-Pays.',
    },
    {
      id: CF_MODELS.embed,
      provider: 'workers_ai',
      capability: 'embed',
      default: false,
      configured: true,
    },
    {
      id: CF_MODELS.image,
      provider: 'workers_ai',
      capability: 'image',
      default: false,
      configured: true,
    },
  ];

  return json({
    ok: true,
    service: 'grudge-ai-hub',
    version: HUB_VERSION,
    models,
    agents,
    auth: {
      chat: 'Bearer API key (D1 api_keys) or Grudge ID JWT when JWT_SECRET is set',
      public: ['/v1/models', '/v1/agents', '/v1/games', '/v1/spawn/deploy', '/health', '/v1/ssot', '/v1/context', '/v1/skills'],
    },
    endpoints: {
      health: 'GET /health',
      models: 'GET /v1/models',
      context: 'GET /v1/context',
      skills: 'GET /v1/skills',
      agents: 'GET /v1/agents',
      games: 'GET /v1/games',
      spawn_deploy: 'GET|POST|DELETE /v1/spawn/deploy',
      chat: 'POST /v1/chat',
      agent_chat: 'POST /v1/agents/:role/chat',
      vibe3d: 'POST /v1/agents/vibe3d/chat',
      vision: 'POST /v1/vision',
      icon_lookup: 'GET /v1/icons/:ICON-UUID',
      icon_reviews: 'GET /v1/icons/reviews?cursor=&limit=&category=&name_match=',
      icon_review: 'POST /v1/icons/review { grudgeUuid }',
      icon_review_stream: 'POST /v1/icons/review/stream NDJSON max 8',
      image: 'POST /v1/image/generate',
      embed: 'POST /v1/embed',
      tts: 'POST /v1/audio/tts { text } — ElevenLabs light bark, max 280 chars',
    },
    vibe_pack: ONE_TRUTH.vibe_pack,
  });
}

/** GET /v1/agents */
async function handleListAgents(env) {
  try {
    const { results } = await env.DB.prepare(
      'SELECT role, display_name, description, model, escalate_to_vps, enabled FROM agent_roles ORDER BY role'
    ).all();

    const agents = ensureAgentList(
      results.map((r) => ({
        role: r.role,
        name: r.display_name,
        description: r.description,
        model: r.model,
        escalates_to_vps: !!r.escalate_to_vps && isVpsEnabled(env),
        enabled: !!r.enabled,
        endpoint: `/v1/agents/${r.role}/chat`,
        skills: AGENT_SKILLS[r.role]?.skills,
      })),
    );

    return json({
      agents,
      count: agents.length,
      version: HUB_VERSION,
      skills_url: '/v1/skills',
    });
  } catch (err) {
    // D1 unavailable — full skill catalog fallback
    const agents = ensureAgentList(listAgentSkills());
    return json({
      agents,
      count: agents.length,
      version: HUB_VERSION,
      note: 'Static skill SSOT — D1 unavailable',
    });
  }
}

async function handlePuterChat(request, env, auth, requestId, role, fullMessages, useModel, start) {
  if (isFleetServiceKey(auth) && !request.headers.get('X-Puter-Token')) {
    return json({
      error: 'Puter Fable/Astra is User-Pays. Send X-Puter-Token or sign in with Puter. Fleet GRUDGE_AI_KEY cannot spend deployer Puter credits.',
      provider: 'puter',
      request_id: requestId,
    }, 403);
  }
  const userToken = (request.headers.get('X-Puter-Token') || '').trim();
  const token = userToken || (auth.scope === 'admin' ? getPuterDeployerToken(env) : null);
  if (!token) {
    return json({
      error: 'Puter not linked. Browser: puter.auth.signIn then X-Puter-Token. Admin deployer token is optional.',
      provider: 'puter',
      request_id: requestId,
    }, 401);
  }
  const rpm = parseInt(env.PUTER_RPM || '8', 10);
  const daily = parseInt(env.PUTER_DAILY || '40', 10);
  const id = auth.keyId || 'anon';
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  if (await checkRateLimit(env.KV, `rl:puter:${id}`, rpm, { failClosed: true })
    || await checkRateLimit(env.KV, `rl:puter:ip:${ip}`, rpm, { failClosed: true })) {
    return json({ error: 'Puter rate limit (8/min). Use Gemini/Groq for bulk chat.', retry_after: 60 }, 429);
  }
  if (await checkDailyCap(env.KV, `day:puter:${id}`, daily, { failClosed: true })) {
    return json({ error: 'Puter daily cap reached. Fable/Astra stay opt-in.', retry_after: 86400 }, 429);
  }
  try {
    const billed = userToken ? 'user-pays' : 'deployer';
    const aiRun = await runPuterChat(token, fullMessages, useModel);
    const latency = Date.now() - start;
    await logRequest(env, {
      requestId, apiKeyId: auth.keyId, role, provider: 'puter',
      model: aiRun.model, status: 'ok', latencyMs: latency,
    });
    return json({
      response: aiRun.text,
      provider: 'puter',
      billing: billed,
      model: aiRun.model,
      role,
      fallback: false,
      request_id: requestId,
    });
  } catch (err) {
    await logRequest(env, {
      requestId, apiKeyId: auth.keyId, role, provider: 'puter',
      model: useModel, status: 'error', latencyMs: Date.now() - start, error: err.message,
    });
    return json({ error: err.message || 'Puter chat failed', provider: 'puter', request_id: requestId }, 502);
  }
}

async function handleLightTts(request, env, auth, requestId) {
  if (!isElevenConfigured(env)) {
    return json({ error: 'ElevenLabs not configured on hub. Bake SFX via danger-ai Worker.', request_id: requestId }, 503);
  }
  if (isFleetServiceKey(auth)) {
    return json({
      error: 'Fleet GRUDGE_AI_KEY cannot spend ElevenLabs. Use member JWT for a short bark, or danger-ai bake → R2.',
      request_id: requestId,
    }, 403);
  }
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'Invalid JSON' }, 400);
  }
  const text = String(body.text || body.message || '').trim();
  if (!text) return json({ error: '"text" required' }, 400);
  if (text.length > TTS_MAX_CHARS) {
    return json({ error: `TTS max ${TTS_MAX_CHARS} chars (light bark only)` }, 413);
  }
  const id = auth.keyId || 'anon';
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  if (await checkRateLimit(env.KV, `rl:tts:${id}`, TTS_RPM, { failClosed: true })
    || await checkRateLimit(env.KV, `rl:tts:ip:${ip}`, TTS_RPM, { failClosed: true })) {
    return json({ error: 'TTS rate limit (4/min)', retry_after: 60 }, 429);
  }
  if (await checkDailyCap(env.KV, `day:tts:${id}`, TTS_DAILY, { failClosed: true })) {
    return json({ error: 'TTS daily cap (20). Cache or bake to R2.', retry_after: 86400 }, 429);
  }
  try {
    const out = await runElevenTts(env, { text, voiceId: body.voice_id || body.voiceId });
    await logRequest(env, {
      requestId, apiKeyId: auth.keyId, role: 'tts', provider: 'elevenlabs',
      model: out.model, status: 'ok', latencyMs: 0,
    });
    return json({
      ok: true,
      ...out,
      request_id: requestId,
      note: 'Light bark. Production SFX/VO: danger-ai → R2, never VITE_ELEVEN.',
    });
  } catch (err) {
    return json({ error: err.message || 'tts failed', request_id: requestId }, 502);
  }
}

/** POST /v1/chat and POST /v1/agents/:role/chat */
async function handleChat(request, env, auth, requestId, role) {
  const start = Date.now();
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'Invalid JSON body' }, 400);
  }

  const { message, messages, model, temperature, max_tokens, maxOutputTokens } = body;

  // Accept either a single message string or a messages array
  let chatMessages;
  if (messages && Array.isArray(messages)) {
    chatMessages = messages;
  } else if (message) {
    chatMessages = [{ role: 'user', content: message }];
  } else {
    return json({ error: 'Provide "message" (string) or "messages" (array)' }, 400);
  }
  chatMessages = clipMessages(chatMessages);

  // Get role config from D1
  let roleConfig = null;
  try {
    roleConfig = await env.DB.prepare(
      'SELECT * FROM agent_roles WHERE role = ? AND enabled = 1'
    ).bind(role).first();
  } catch {
    // D1 unavailable — use inline defaults
  }

  if (!roleConfig) {
    // Inline fallback from agentSkills SSOT (D1 seed lag / cold deploy)
    roleConfig = getRoleConfig(role);
  } else {
    const ssot = getRoleConfig(role);
    if (AGENT_SKILLS[ssot.role] || AGENT_SKILLS[role]) {
      roleConfig = {
        ...roleConfig,
        system_prompt: ssot.system_prompt || roleConfig.system_prompt,
        model: ssot.model || roleConfig.model,
        temperature: ssot.temperature ?? roleConfig.temperature,
        max_tokens: ssot.max_tokens ?? roleConfig.max_tokens,
        escalate_to_vps: ssot.escalate_to_vps ?? 0,
      };
    }
  }

  let useModel = model || roleConfig.model;
  if (isRetiredCohereModel(useModel) || body.prefer === 'cohere') {
    useModel = env.DEFAULT_AI_MODEL || DEFAULT_GEMINI_MODEL;
    body.prefer = undefined;
  }
  const useTemp = temperature ?? roleConfig.temperature;
  const useMaxTokens = maxOutputTokens ?? max_tokens ?? roleConfig.max_tokens;

  // Build full messages array with system prompt (for @cf models and VPS fallback)
  const fullMessages = [
    { role: 'system', content: roleConfig.system_prompt },
    ...chatMessages.filter((m) => m.role !== 'system'),
  ];

  const wantPuter = body.prefer === 'puter' || isPuterModel(useModel);
  if (wantPuter) {
    const puterMsgs = clipMessages(fullMessages, PUTER_MAX_MESSAGES, PUTER_MAX_CHARS);
    const puterModel = isPuterModel(useModel) ? useModel : PUTER_FABLE;
    return handlePuterChat(request, env, auth, requestId, role, puterMsgs, puterModel, start);
  }

  // ── Escalation check: if role requires VPS and VPS is enabled ──
  if (roleConfig.escalate_to_vps && isVpsEnabled(env)) {
    const vpsResult = await escalateToVps(env, role, fullMessages, useTemp, useMaxTokens, requestId);
    const latency = Date.now() - start;
    await logRequest(env, {
      requestId, apiKeyId: auth.keyId, role, provider: vpsResult.provider,
      model: vpsResult.model, status: vpsResult.error ? 'error' : 'escalated',
      latencyMs: latency, tokensIn: vpsResult.usage?.input, tokensOut: vpsResult.usage?.output,
      error: vpsResult.error,
    });
    if (vpsResult.error) {
      return json({ error: vpsResult.error, provider: 'vps', request_id: requestId }, 502);
    }
    return json({
      response: vpsResult.content,
      provider: vpsResult.provider,
      model: vpsResult.model,
      role,
      usage: vpsResult.usage,
      request_id: requestId,
    });
  }

  // ── Primary: Workers AI (Gemini contents API or @cf messages API) ──
  const chatPayload = {
    ...body,
    messages: chatMessages,
    message,
    temperature: useTemp,
    max_tokens: useMaxTokens,
  };

  async function tryAi(modelId) {
    return runWorkersAi(env, modelId, chatPayload, roleConfig, fullMessages);
  }

  try {
    let aiRun;
    try {
      aiRun = await tryAi(useModel);
    } catch (primaryErr) {
      const fb = env.FALLBACK_AI_MODEL || DEFAULT_CF_MODEL;
      if (isGeminiModel(useModel) && useModel !== fb) {
        aiRun = await tryAi(fb);
        aiRun.fallback = true;
        aiRun.fallback_reason = primaryErr.message;
      } else {
        throw primaryErr;
      }
    }

    const latency = Date.now() - start;
    await logRequest(env, {
      requestId, apiKeyId: auth.keyId, role, provider: aiRun.provider,
      model: aiRun.model, status: 'ok', latencyMs: latency,
    });

    return json({
      response: aiRun.text,
      raw: aiRun.result,
      provider: aiRun.provider,
      model: aiRun.model,
      role,
      fallback: !!aiRun.fallback,
      fallback_reason: aiRun.fallback_reason || undefined,
      request_id: requestId,
    });
  } catch (aiErr) {
    console.warn(`Workers AI failed for ${role}:`, aiErr.message);

    if (isVpsEnabled(env)) {
      const vpsResult = await escalateToVps(env, role, fullMessages, useTemp, useMaxTokens, requestId);
      const latency = Date.now() - start;
      await logRequest(env, {
        requestId, apiKeyId: auth.keyId, role,
        provider: vpsResult.error ? 'fallback' : vpsResult.provider,
        model: vpsResult.model, status: vpsResult.error ? 'error' : 'escalated',
        latencyMs: latency, tokensIn: vpsResult.usage?.input, tokensOut: vpsResult.usage?.output,
        error: vpsResult.error || `workers-ai-failed: ${aiErr.message}`,
      });

      if (!vpsResult.error) {
        return json({
          response: vpsResult.content,
          provider: vpsResult.provider,
          model: vpsResult.model,
          role,
          fallback: true,
          request_id: requestId,
        });
      }

      return json({
        error: 'All AI providers unavailable',
        details: { workers_ai: aiErr.message, vps: vpsResult.error },
        request_id: requestId,
      }, 503);
    }

    await logRequest(env, {
      requestId, apiKeyId: auth.keyId, role, provider: 'workers-ai',
      model: useModel, status: 'error', latencyMs: Date.now() - start,
      error: aiErr.message,
    });
    return json({
      error: 'AI provider unavailable',
      details: { workers_ai: aiErr.message },
      request_id: requestId,
    }, 503);
  }
}

/** POST /v1/vision — Gemini multimodal analysis */
async function handleVision(request, env, auth, requestId) {
  const start = Date.now();
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'Invalid JSON body' }, 400);
  }

  const {
    text,
    prompt,
    image,
    imageBase64,
    mimeType = 'image/png',
    model,
    systemInstruction,
    generationConfig,
  } = body;

  const question = text || prompt;
  const b64 = imageBase64 || image?.data || image;
  if (!question || !b64) {
    return json({ error: 'Provide "text" (or "prompt") and "imageBase64" (or "image")' }, 400);
  }

  const useModel = model || DEFAULT_GEMINI_MODEL;

  try {
    const aiRun = await runWorkersAi(env, useModel, {
      contents: [
        {
          role: 'user',
          parts: [
            { text: question },
            { inlineData: { mimeType: image?.mimeType || mimeType, data: b64 } },
          ],
        },
      ],
      systemInstruction,
      generationConfig,
    });

    const latency = Date.now() - start;
    await logRequest(env, {
      requestId, apiKeyId: auth.keyId, role: 'vision', provider: aiRun.provider,
      model: aiRun.model, status: 'ok', latencyMs: latency,
    });

    return json({
      response: aiRun.text,
      provider: aiRun.provider,
      model: aiRun.model,
      request_id: requestId,
    });
  } catch (err) {
    await logRequest(env, {
      requestId, apiKeyId: auth.keyId, role: 'vision', provider: 'workers-ai-gemini',
      model: useModel, status: 'error', latencyMs: Date.now() - start, error: err.message,
    });
    return json({ error: 'Vision analysis failed', details: err.message, request_id: requestId }, 502);
  }
}

/** POST /v1/image/generate */
async function handleImageGenerate(request, env, auth, requestId) {
  const start = Date.now();
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'Invalid JSON body' }, 400);
  }

  const { prompt, num_steps, guidance } = body;
  if (!prompt) return json({ error: '"prompt" is required' }, 400);

  try {
    const result = await env.AI.run('@cf/stabilityai/stable-diffusion-xl-base-1.0', {
      prompt,
      num_steps: num_steps || 20,
      guidance: guidance || 7.5,
    });

    const latency = Date.now() - start;
    await logRequest(env, {
      requestId, apiKeyId: auth.keyId, role: 'image', provider: 'workers-ai',
      model: '@cf/stabilityai/stable-diffusion-xl-base-1.0', status: 'ok', latencyMs: latency,
    });

    // Result is a ReadableStream of PNG bytes
    return new Response(result, {
      headers: {
        'Content-Type': 'image/png',
        'X-Request-Id': requestId,
        'Cache-Control': 'no-store',
      },
    });
  } catch (err) {
    await logRequest(env, {
      requestId, apiKeyId: auth.keyId, role: 'image', provider: 'workers-ai',
      model: '@cf/stabilityai/stable-diffusion-xl-base-1.0', status: 'error',
      latencyMs: Date.now() - start, error: err.message,
    });
    return json({ error: 'Image generation failed', details: err.message, request_id: requestId }, 502);
  }
}

/** POST /v1/embed */
async function handleEmbed(request, env, auth, requestId) {
  const start = Date.now();
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'Invalid JSON body' }, 400);
  }

  const { text, texts } = body;
  const input = texts || (text ? [text] : null);
  if (!input || input.length === 0) return json({ error: '"text" (string) or "texts" (array) is required' }, 400);
  if (input.length > 100) return json({ error: 'Max 100 texts per request' }, 400);

  try {
    const result = await env.AI.run('@cf/baai/bge-base-en-v1.5', {
      text: input,
    });

    const latency = Date.now() - start;
    await logRequest(env, {
      requestId, apiKeyId: auth.keyId, role: 'embed', provider: 'workers-ai',
      model: '@cf/baai/bge-base-en-v1.5', status: 'ok', latencyMs: latency,
    });

    return json({
      embeddings: result.data,
      model: '@cf/baai/bge-base-en-v1.5',
      count: input.length,
      request_id: requestId,
    });
  } catch (err) {
    await logRequest(env, {
      requestId, apiKeyId: auth.keyId, role: 'embed', provider: 'workers-ai',
      model: '@cf/baai/bge-base-en-v1.5', status: 'error',
      latencyMs: Date.now() - start, error: err.message,
    });
    return json({ error: 'Embedding failed', details: err.message, request_id: requestId }, 502);
  }
}


// ════════════════════════════════════════════════════════════════
//  VPS Escalation (circuit breaker)
// ════════════════════════════════════════════════════════════════

const VPS_ROLE_MAP = {
  general: '/api/chat',
  dev:     '/ai/dev/review',
  balance: '/ai/balance/analyze',
  lore:    '/ai/lore/generate',
  art:     '/ai/art/prompt',
  mission: '/ai/mission/generate',
  companion: '/ai/companion/interact',
  faction: '/ai/faction/intel',
};

function isVpsEnabled(env) {
  const flag = String(env.VPS_ENABLED ?? 'false').toLowerCase();
  if (flag === 'false' || flag === '0' || flag === 'off' || flag === 'no') return false;
  return !!(env.VPS_AI_AGENT_URL && String(env.VPS_AI_AGENT_URL).trim());
}

async function getVpsHealthStatus(env) {
  if (!isVpsEnabled(env)) return 'disabled';
  try {
    const resp = await fetch(`${env.VPS_AI_AGENT_URL}/health`, {
      signal: AbortSignal.timeout(5000),
      headers: { 'User-Agent': 'Mozilla/5.0 GrudgeLegion/1.6.9' },
    });
    return resp.ok ? 'healthy' : `error-${resp.status}`;
  } catch {
    return 'unreachable';
  }
}

async function escalateToVps(env, role, messages, temperature, maxTokens, requestId) {
  if (!isVpsEnabled(env)) {
    return { error: 'VPS escalation disabled' };
  }

  const vpsUrl = env.VPS_AI_AGENT_URL;
  const internalKey = env.VPS_INTERNAL_KEY;

  // For general chat, use the simple /api/chat endpoint
  const endpoint = VPS_ROLE_MAP[role] || '/api/chat';
  const isAiRoute = endpoint.startsWith('/ai/');

  try {
    // Build request body based on endpoint type
    let body;
    const userMessage = messages.filter(m => m.role === 'user').pop()?.content || '';

    if (isAiRoute) {
      // VPS ai-agent routes expect role-specific payloads
      body = JSON.stringify({
        messages,
        content: userMessage,
        description: userMessage,
        temperature,
        maxTokens,
      });
    } else {
      body = JSON.stringify({
        message: userMessage,
        model: 'auto',
        temperature,
      });
    }

    const resp = await fetch(`${vpsUrl}${endpoint}`, {
      method: endpoint === '/ai/faction/intel' ? 'GET' : 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'Mozilla/5.0 GrudgeLegion/1.6.9',
        'x-internal-key': internalKey || '',
        'X-Request-Id': requestId,
      },
      body: endpoint === '/ai/faction/intel' ? undefined : body,
      signal: AbortSignal.timeout(15000),
    });

    if (!resp.ok) {
      const errText = await resp.text().catch(() => 'unknown');
      return { error: `VPS returned ${resp.status}: ${errText}` };
    }

    const data = await resp.json();
    return {
      content: data.data?.content || data.response || data.raw || JSON.stringify(data),
      provider: `vps-${data.provider || 'unknown'}`,
      model: data.model || 'unknown',
      usage: data.usage || {},
    };
  } catch (err) {
    return { error: `VPS unreachable: ${err.message}` };
  }
}


// ════════════════════════════════════════════════════════════════
//  Admin Handlers
// ════════════════════════════════════════════════════════════════

/** GET /v1/admin/usage?hours=24&role=dev */
async function handleAdminUsage(url, env) {
  const hours = parseInt(url.searchParams.get('hours') || '24', 10);
  const role = url.searchParams.get('role');
  const since = new Date(Date.now() - hours * 3600 * 1000).toISOString();

  try {
    let sql = `SELECT
      provider,
      role,
      status,
      COUNT(*) as count,
      AVG(latency_ms) as avg_latency_ms,
      SUM(tokens_in) as total_tokens_in,
      SUM(tokens_out) as total_tokens_out
    FROM request_logs
    WHERE created_at >= ?`;
    const params = [since];

    if (role) {
      sql += ' AND role = ?';
      params.push(role);
    }

    sql += ' GROUP BY provider, role, status ORDER BY count DESC';

    const { results } = await env.DB.prepare(sql).bind(...params).all();

    // Total counts
    const totalResult = await env.DB.prepare(
      'SELECT COUNT(*) as total FROM request_logs WHERE created_at >= ?'
    ).bind(since).first();

    return json({
      period_hours: hours,
      total_requests: totalResult?.total || 0,
      breakdown: results,
      since,
    });
  } catch (err) {
    return json({ error: 'Usage query failed', details: err.message }, 500);
  }
}

/** GET /v1/admin/health */
async function handleAdminHealth(env) {
  const byokConfigured = isGeminiByokConfigured(env);
  let geminiByokStatus = byokConfigured ? 'configured' : 'missing (set GEMINI_API_KEY secret)';

  // Check Gemini (BYOK primary when configured, else Workers AI + @cf fallback)
  let workersAiStatus = 'unknown';
  try {
    const test = await runWorkersAi(env, DEFAULT_GEMINI_MODEL, {
      message: 'ping',
      generationConfig: { maxOutputTokens: 8 },
    });
    if (test.provider === 'google-gemini-byok') {
      geminiByokStatus = test.text ? 'healthy' : 'degraded';
      workersAiStatus = 'bypassed (byok active)';
    } else {
      workersAiStatus = test.text ? `healthy via ${test.provider}` : 'degraded';
    }
  } catch (geminiErr) {
    try {
      const fallback = await env.AI.run(DEFAULT_CF_MODEL, {
        messages: [{ role: 'user', content: 'ping' }],
        max_tokens: 5,
      });
      workersAiStatus = fallback.response ? `cf-fallback-ok (${geminiErr.message})` : 'degraded';
    } catch (err) {
      workersAiStatus = `error: gemini=${geminiErr.message}; cf=${err.message}`;
    }
  }

  const vpsStatus = await getVpsHealthStatus(env);

  // Check D1
  let d1Status = 'unknown';
  try {
    await env.DB.prepare('SELECT 1').first();
    d1Status = 'healthy';
  } catch (err) {
    d1Status = `error: ${err.message}`;
  }

  // Check KV
  let kvStatus = 'unknown';
  try {
    await env.KV.put('health:check', 'ok', { expirationTtl: 60 });
    kvStatus = 'healthy';
  } catch (err) {
    kvStatus = `error: ${err.message}`;
  }

  return json({
    gemini_byok: geminiByokStatus,
    workers_ai: workersAiStatus,
    vps_ai_agent: vpsStatus,
    d1: d1Status,
    kv: kvStatus,
    timestamp: new Date().toISOString(),
  });
}

/** GET /v1/admin/config */
async function handleAdminConfig(env) {
  try {
    const { results } = await env.DB.prepare('SELECT * FROM agent_roles ORDER BY role').all();
    return json({ roles: results });
  } catch (err) {
    return json({ error: 'Config query failed', details: err.message }, 500);
  }
}

/** PUT /v1/admin/config/:role */
async function handleAdminUpdateConfig(request, env, role) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'Invalid JSON body' }, 400);
  }

  const { system_prompt, model, temperature, max_tokens, escalate_to_vps, enabled } = body;

  try {
    // Check role exists
    const existing = await env.DB.prepare('SELECT role FROM agent_roles WHERE role = ?').bind(role).first();
    if (!existing) {
      return json({ error: `Role "${role}" not found` }, 404);
    }

    // Build dynamic update
    const updates = [];
    const params = [];

    if (system_prompt !== undefined) { updates.push('system_prompt = ?'); params.push(system_prompt); }
    if (model !== undefined)         { updates.push('model = ?'); params.push(model); }
    if (temperature !== undefined)   { updates.push('temperature = ?'); params.push(temperature); }
    if (max_tokens !== undefined)    { updates.push('max_tokens = ?'); params.push(max_tokens); }
    if (escalate_to_vps !== undefined) { updates.push('escalate_to_vps = ?'); params.push(escalate_to_vps ? 1 : 0); }
    if (enabled !== undefined)       { updates.push('enabled = ?'); params.push(enabled ? 1 : 0); }

    if (updates.length === 0) {
      return json({ error: 'No fields to update' }, 400);
    }

    updates.push("updated_at = datetime('now')");
    params.push(role);

    await env.DB.prepare(
      `UPDATE agent_roles SET ${updates.join(', ')} WHERE role = ?`
    ).bind(...params).run();

    const updated = await env.DB.prepare('SELECT * FROM agent_roles WHERE role = ?').bind(role).first();
    return json({ updated: true, role: updated });
  } catch (err) {
    return json({ error: 'Config update failed', details: err.message }, 500);
  }
}


// ════════════════════════════════════════════════════════════════
//  D1 Logging (fire and forget)
// ════════════════════════════════════════════════════════════════

async function logRequest(env, { requestId, apiKeyId, role, provider, model, status, latencyMs, tokensIn, tokensOut, error }) {
  try {
    await env.DB.prepare(
      `INSERT INTO request_logs (request_id, api_key_id, role, provider, model, status, latency_ms, tokens_in, tokens_out, error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(requestId, apiKeyId || null, role || null, provider, model || null, status, latencyMs || null, tokensIn || null, tokensOut || null, error || null).run();
  } catch (err) {
    console.warn('Failed to log request:', err.message);
  }
}


// ════════════════════════════════════════════════════════════════
//  UI proxy (GRUDA Agent on Vercel)
// ════════════════════════════════════════════════════════════════

async function proxyToUi(request, env, origin) {
  const uiOrigin = (env.UI_ORIGIN || 'https://grudaagent.vercel.app').replace(/\/$/, '');
  const src = new URL(request.url);
  const target = new URL(src.pathname + src.search, uiOrigin + '/');

  const headers = new Headers(request.headers);
  headers.set('Host', new URL(uiOrigin).host);
  headers.set('X-Forwarded-Host', src.host);
  headers.set('X-Forwarded-Proto', src.protocol.replace(':', ''));

  const init = {
    method: request.method,
    headers,
    redirect: 'manual',
  };
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    init.body = request.body;
  }

  try {
    const upstream = await fetch(target.toString(), init);
    const respHeaders = new Headers(upstream.headers);
    respHeaders.delete('content-security-policy');
    return corsResponse(new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: respHeaders,
    }), origin);
  } catch (err) {
    return corsResponse(json({
      error: 'AI Hub UI unavailable',
      details: err.message,
      ui_origin: uiOrigin,
    }, 502), origin);
  }
}

// ════════════════════════════════════════════════════════════════
//  Helpers
// ════════════════════════════════════════════════════════════════

const ALLOWED_ORIGINS = [
  'https://grudgewarlords.com',
  'https://www.grudgewarlords.com',
  'https://grudge-studio.com',
  'https://grudgestudio.com',
  'https://dash.grudge-studio.com',
  'https://ui.grudge-studio.com',
  'https://ai.grudge-studio.com',
  'https://id.grudge-studio.com',
  'https://open.grudge-studio.com',
  'https://grudox.grudge-studio.com',
  'https://carrier.grudge-studio.com',
  'https://character.grudge-studio.com',
  'https://forge.grudge-studio.com',
  'https://puter.grudge-studio.com',
  'https://grudachain.grudge-studio.com',
  'https://coder.grudge-studio.com',
  'https://threejs-player-and-grass.vercel.app',
  'https://grudge-ui-editor.vercel.app',
  'https://gdevelop-assistant.vercel.app',
  'https://warlord-crafting-suite.vercel.app',
  'https://grudge-engine-web.vercel.app',
  'https://gruda-wars.vercel.app',
  'https://nexus-nemesis-game.vercel.app',
  'https://grudge-angeler.vercel.app',
  'https://grudge-rts.vercel.app',
  'https://grudgecontrol.vercel.app',
  'https://grudaagent.vercel.app',
  'https://casting.grudge.studio',
  'https://casting.grudge-studio.com',
  'https://client.grudge-studio.com',
  'https://mineloader.grudge-studio.com',
  'https://mine.grudge-studio.com',
  'https://water.grudge-studio.com',
  'https://terrain.grudge-studio.com',
  'https://island-terrain-world-engine.pages.dev',
  'https://grudge-combat.vercel.app',
  'https://warlord-genesis.vercel.app',
  'https://threeflow.vercel.app',
  'https://app.puter.com',
  'https://molochdagod.github.io',
];

/** D1-offline role defaults — agentSkills.js SSOT (keep migrations in sync). */
function inlineRoleFallback(role) {
  return getRoleConfig(role);
}

function corsResponse(response, origin) {
  const headers = new Headers(response.headers);

  // Allow any *.vercel.app or *.grudge-studio.com or explicit origins.
  // No Origin (direct browser navigation / same-origin) → reflect ai hub origin.
  const allowed = !origin
    || ALLOWED_ORIGINS.includes(origin)
    || origin.endsWith('.vercel.app')
    || origin.endsWith('.grudge-studio.com')
    || origin.endsWith('.grudgestudio.com')
    || origin.endsWith('.puter.site')
    || origin.endsWith('.puter.work')
    || origin.endsWith('.grudge.studio')
    || origin.startsWith('http://localhost:')
    || origin.startsWith('http://127.0.0.1:');

  headers.set('Access-Control-Allow-Origin', allowed ? (origin || '*') : ALLOWED_ORIGINS[0]);
  headers.set('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  headers.set('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Request-Id');
  headers.set('Access-Control-Max-Age', '86400');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}
