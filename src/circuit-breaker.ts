/**
 * circuit-breaker.ts — provider-level circuit breaker, backed by a Durable Object.
 *
 * Why: when Groq is flaky or Gemini has a 15-minute outage, every single call
 * in that window hits the dead endpoint, burns time, and makes your p99 look
 * like 30s. A breaker opens after N failures in a window, routes AROUND the
 * dead provider for a cooldown, then probes and closes again when it heals.
 *
 * State lives in a single Durable Object ("legion-breaker") so every Worker
 * instance across the globe sees the same breaker state in O(ms). SQLite-
 * backed so a restart doesn't flap the whole fleet.
 *
 * Call sites:
 *   const allowed = await breaker.check(env, "groq");
 *   if (!allowed) throw new Error("groq breaker open");
 *   try { ...call groq... ; await breaker.success(env, "groq"); }
 *   catch (e) { await breaker.failure(env, "groq", String(e)); throw e; }
 */

export interface Env {
  LEGION_BREAKER: DurableObjectNamespace;
}

/** Thresholds per provider. Tuned so a one-off 500 doesn't open the breaker. */
export const BREAKER_RULES = {
  // open the breaker if this many failures happen within window_ms
  // The healer probes free providers once a minute and paid ones every 5 minutes, so the
  // window must span several probes: 3 failures inside 20 minutes opens a breaker.
  failure_threshold: 3,
  window_ms: 20 * 60_000,
  // once open, stay open for cooldown_ms before trying a single probe
  cooldown_ms: 30_000,
  // a probe success closes; a probe failure re-opens for cooldown_ms
};

export const breaker = {
  /**
   * Returns true if the call is allowed right now. Short-circuits in <2ms
   * via the DO's single-location state; no LLM call, no model binding.
   */
  async check(env: Env, provider: string): Promise<{ allowed: boolean; state: string; reason?: string }> {
    const id = env.LEGION_BREAKER.idFromName("legion-breaker");
    const stub = env.LEGION_BREAKER.get(id);
    const r = await stub.fetch("https://breaker/check?p=" + encodeURIComponent(provider));
    return await r.json();
  },

  async success(env: Env, provider: string): Promise<void> {
    const id = env.LEGION_BREAKER.idFromName("legion-breaker");
    const stub = env.LEGION_BREAKER.get(id);
    const r = await stub.fetch("https://breaker/success?p=" + encodeURIComponent(provider), { method: "POST" });
    await r.body?.cancel();   // release the (empty) body instead of leaving the stream open
  },

  async failure(env: Env, provider: string, reason: string): Promise<void> {
    const id = env.LEGION_BREAKER.idFromName("legion-breaker");
    const stub = env.LEGION_BREAKER.get(id);
    const r = await stub.fetch("https://breaker/failure?p=" + encodeURIComponent(provider), {
      method: "POST",
      body: reason.slice(0, 500),
    });
    await r.body?.cancel();
  },

  /** For ops: see every breaker's state. Used by /health and the dashboard. */
  async snapshot(env: Env): Promise<Record<string, { state: string; failures: number; openedAt?: number; lastErr?: string }>> {
    const id = env.LEGION_BREAKER.idFromName("legion-breaker");
    const stub = env.LEGION_BREAKER.get(id);
    const r = await stub.fetch("https://breaker/snapshot");
    return await r.json();
  },
};

/**
 * The Durable Object itself. Register in wrangler.toml as:
 *   [[durable_objects.bindings]]
 *   name = "LEGION_BREAKER"
 *   class_name = "LegionBreaker"
 *   [[migrations]]
 *   tag = "v1"
 *   new_sqlite_classes = ["LegionBreaker"]
 */
export class LegionBreaker {
  state: DurableObjectState;
  sql: SqlStorage;

  constructor(state: DurableObjectState) {
    this.state = state;
    this.sql = state.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS breakers (
      provider TEXT PRIMARY KEY,
      state TEXT NOT NULL DEFAULT 'closed',  -- closed | open | half-open
      failures INTEGER NOT NULL DEFAULT 0,
      first_failure_at INTEGER,
      opened_at INTEGER,
      last_err TEXT
    )`);
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const provider = url.searchParams.get("p") || "";
    if (!provider && url.pathname !== "/snapshot") return new Response("{\"error\":\"no provider\"}", { status: 400, headers: { "content-type": "application/json" } });

    const now = Date.now();

    if (url.pathname === "/check") {
      const row = this.sql.exec("SELECT * FROM breakers WHERE provider = ?", provider).toArray()[0];
      if (!row) return json({ allowed: true, state: "closed" });
      if (row.state === "closed") return json({ allowed: true, state: "closed" });
      if (row.state === "open") {
        const since = now - Number(row.opened_at ?? 0);
        if (since >= BREAKER_RULES.cooldown_ms) {
          // move to half-open and allow a single probe; opened_at marks when that probe went out
          this.sql.exec("UPDATE breakers SET state = 'half-open', opened_at = ? WHERE provider = ?", now, provider);
          return json({ allowed: true, state: "half-open", reason: "probe" });
        }
        return json({ allowed: false, state: "open", reason: `cooldown ${BREAKER_RULES.cooldown_ms - since}ms left` });
      }
      if (row.state === "half-open") {
        // Only the one probe is in flight. If it never reported back, allow a fresh probe after a cooldown.
        const since = now - Number(row.opened_at ?? 0);
        if (since >= BREAKER_RULES.cooldown_ms) {
          this.sql.exec("UPDATE breakers SET opened_at = ? WHERE provider = ?", now, provider);
          return json({ allowed: true, state: "half-open", reason: "probe" });
        }
        return json({ allowed: false, state: "half-open", reason: "probe in flight" });
      }
      return json({ allowed: true, state: String(row.state) });
    }

    if (url.pathname === "/success") {
      // any success resets the breaker
      this.sql.exec(
        `INSERT INTO breakers (provider, state, failures, first_failure_at, opened_at, last_err)
         VALUES (?, 'closed', 0, NULL, NULL, NULL)
         ON CONFLICT(provider) DO UPDATE SET state='closed', failures=0, first_failure_at=NULL, opened_at=NULL, last_err=NULL`,
        provider,
      );
      return new Response(null, { status: 204 });
    }

    if (url.pathname === "/failure") {
      const reason = (await req.text()).slice(0, 500);
      const row = this.sql.exec("SELECT * FROM breakers WHERE provider = ?", provider).toArray()[0];
      if (!row) {
        this.sql.exec(
          `INSERT INTO breakers (provider, state, failures, first_failure_at, last_err) VALUES (?, 'closed', 1, ?, ?)`,
          provider, now, reason,
        );
        return new Response(null, { status: 204 });
      }
      // if window elapsed since first failure, restart the count
      const windowStart = Number(row.first_failure_at ?? now);
      const inWindow = (now - windowStart) < BREAKER_RULES.window_ms;
      const failures = inWindow ? Number(row.failures) + 1 : 1;
      // a failed recovery probe re-opens straight away, whatever the count
      const nextState = row.state === "half-open" || failures >= BREAKER_RULES.failure_threshold ? "open" : "closed";
      this.sql.exec(
        `UPDATE breakers SET failures = ?, first_failure_at = ?, opened_at = ?, last_err = ?, state = ? WHERE provider = ?`,
        failures,
        inWindow ? windowStart : now,
        nextState === "open" ? now : row.opened_at,
        reason,
        nextState,
        provider,
      );
      return new Response(null, { status: 204 });
    }

    if (url.pathname === "/snapshot") {
      const rows = this.sql.exec("SELECT * FROM breakers").toArray();
      const out: Record<string, unknown> = {};
      for (const r of rows) out[String(r.provider)] = {
        state: r.state, failures: Number(r.failures),
        openedAt: r.opened_at ? Number(r.opened_at) : undefined,
        lastErr: r.last_err ? String(r.last_err) : undefined,
      };
      return json(out);
    }

    return new Response("not found", { status: 404 });
  }
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}
