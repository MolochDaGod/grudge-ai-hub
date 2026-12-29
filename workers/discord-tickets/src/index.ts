import { DiscordGateway } from "./gateway";
import { TicketAgent } from "./ticket";
import { registerCommands } from "./discord";
import { legionSupport } from "./legion";
import { verifyDiscordRequest } from "./verify";
import type { Env } from "./types";

export { DiscordGateway, TicketAgent };

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function gatewayStub(env: Env) {
  return env.GATEWAY.get(env.GATEWAY.idFromName("grudgewars"));
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/health")) {
      const gw = await (await gatewayStub(env)).fetch("https://gateway/status");
      const g = await gw.json().catch(() => ({}));
      return json({
        ok: true,
        service: "grudge-discord-tickets",
        legion: env.LEGION_URL,
        guild: env.GUILD_ID,
        app: env.DISCORD_APPLICATION_ID,
        has_discord_token: !!env.DISCORD_TOKEN,
        has_public_key: !!env.DISCORD_PUBLIC_KEY,
        has_legion_key: !!env.GRUDGE_AI_KEY,
        gateway: g,
      });
    }

    if (request.method === "POST" && url.pathname === "/setup") {
      return json({
        skipped: true,
        reason: "This Worker must not own Grudge Studio Games (147104…). Interactions stay on grudgeplatform.io/discord/webhooks.",
      });
    }

    if (request.method === "GET" && url.pathname === "/interactions") {
      return json({
        ok: true,
        hint: "Discord POSTs here. Paste this URL in Developer Portal → Interactions Endpoint URL. Do not open it as a browser page.",
      });
    }

    if (request.method === "POST" && url.pathname === "/interactions") {
      if (!env.DISCORD_PUBLIC_KEY) return json({ error: "DISCORD_PUBLIC_KEY missing" }, 503);
      const v = await verifyDiscordRequest(request, env.DISCORD_PUBLIC_KEY);
      if (!v.ok) return new Response("bad signature", { status: 401 });
      const body = JSON.parse(v.body) as {
        type: number;
        token?: string;
        application_id?: string;
        channel_id?: string;
        member?: { user?: { username?: string }; roles?: string[] };
        data?: { name?: string; options?: { name: string; value: string }[] };
      };
      if (body.type === 1) return json({ type: 1 });
      if (body.type === 2 && body.data?.name === "ask") {
        const q = body.data.options?.find((o) => o.name === "question")?.value || "";
        // Discord wants a reply within 3 seconds and Legion can take longer: defer, then edit the reply.
        const appId = body.application_id || env.DISCORD_APPLICATION_ID;
        ctx.waitUntil((async () => {
          const ai = await legionSupport(env, [{ role: "user", content: q }]);
          let content = ai.text || "Legion is unavailable.";
          if (content.length > 1850) content = content.slice(0, 1850) + "…";
          if (ai.escalate) content += "\nStaff needed.";
          await fetch(`https://discord.com/api/v10/webhooks/${appId}/${body.token}/messages/@original`, {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ content }),
          }).catch((err) => console.error("ask follow-up failed:", err instanceof Error ? err.message : String(err)));
        })());
        return json({ type: 5 });
      }
      return json({ type: 4, data: { content: "Unknown command." } });
    }

    return json({ error: "not found" }, 404);
  },

  // Every-minute cron: keep the Discord gateway socket up. /connect is idempotent —
  // it answers "already" when connected and "DISCORD_TOKEN missing" when no token is set.
  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    try {
      const res = await (await gatewayStub(env)).fetch("https://gateway/connect");
      const result = (await res.json().catch(() => ({}))) as { ok?: boolean; reason?: string };
      if (!result.ok) console.warn("gateway connect:", result.reason ?? `HTTP ${res.status}`);
    } catch (err) {
      console.error("gateway connect failed:", err instanceof Error ? err.message : String(err));
    }
  },
};
