import { DurableObject } from "cloudflare:workers";
import type { Env } from "./types";

const INTENTS = 1 | 512 | 32768; // GUILDS + GUILD_MESSAGES + MESSAGE_CONTENT

function isTicketChannel(
  env: Env,
  msg: { channel_id?: string; guild_id?: string },
  channel: { id?: string; name?: string; parent_id?: string; type?: number; threadCategory?: string } | null,
): boolean {
  if (env.GUILD_ID && msg.guild_id && msg.guild_id !== env.GUILD_ID) return false;
  const cats = (env.TICKET_CATEGORY_IDS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (channel?.parent_id && cats.includes(channel.parent_id)) return true;
  const name = (channel?.name || "").toLowerCase();
  if (name.startsWith("ticket-") || name.startsWith("ticket ")) return true;
  // A thread's parent_id is its text channel; onMessage passes that channel's category as threadCategory.
  if (channel?.type === 11 || channel?.type === 12) {
    if (cats.length === 0) return true;
    return !!channel.threadCategory && cats.includes(channel.threadCategory);
  }
  return cats.length === 0 && name.includes("ticket");
}

export class DiscordGateway extends DurableObject<Env> {
  private ws: WebSocket | null = null;
  private seq: number | null = null;
  private sessionId: string | null = null;
  private intervalMs = 41250;
  private connecting = false;
  private acked = true;

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/status") {
      return Response.json(await this.status());
    }
    if (url.pathname === "/connect") {
      let result: { ok: boolean; reason?: string };
      try {
        result = await this.connect();
      } catch (err) {
        result = { ok: false, reason: err instanceof Error ? err.message : String(err) };
      }
      await this.ctx.storage.put("lastConnect", { at: new Date().toISOString(), ...result });
      return Response.json(result);
    }
    return Response.json({ error: "not found" }, { status: 404 });
  }

  async status() {
    return {
      connected: !!this.ws && this.ws.readyState === WebSocket.OPEN,
      session: !!this.sessionId,
      seq: this.seq,
      last_connect: (await this.ctx.storage.get("lastConnect")) ?? null,
    };
  }

  async connect(): Promise<{ ok: boolean; reason?: string }> {
    if (!this.env.DISCORD_TOKEN) return { ok: false, reason: "DISCORD_TOKEN missing" };
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return { ok: true, reason: "already" };
    // The alarm and the cron can both get here: only one connection attempt at a time.
    if (this.connecting || (this.ws && this.ws.readyState === WebSocket.CONNECTING)) {
      return { ok: true, reason: "connecting" };
    }
    this.connecting = true;
    let ws: WebSocket;
    try {
      const hello = await fetch("https://discord.com/api/v10/gateway");
      const gw = (await hello.json()) as { url?: string };
      const url = `${gw.url || "wss://gateway.discord.gg"}/?v=10&encoding=json`;
      ws = new WebSocket(url);
    } finally {
      this.connecting = false;
    }
    this.ws = ws;
    this.acked = true;

    ws.addEventListener("message", (ev) => {
      void this.onPacket(String(ev.data));
    });
    ws.addEventListener("close", () => {
      this.ws = null;
      void this.ctx.storage.setAlarm(Date.now() + 5000);
    });
    ws.addEventListener("error", () => {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    });
    return { ok: true };
  }

  async alarm() {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      if (!this.acked) {
        // No heartbeat ACK since the last beat: the socket is a zombie. Drop it and reconnect (resumes).
        const dead = this.ws;
        this.ws = null;
        try { dead.close(4000, "no heartbeat ack"); } catch { /* ignore */ }
        await this.connect();
        return;
      }
      this.acked = false;
      this.ws.send(JSON.stringify({ op: 1, d: this.seq }));
      await this.ctx.storage.setAlarm(Date.now() + this.intervalMs);
      return;
    }
    await this.connect();
  }

  private async onPacket(raw: string) {
    let pkt: { op: number; t?: string; s?: number | null; d?: Record<string, unknown> };
    try {
      pkt = JSON.parse(raw);
    } catch {
      return;
    }
    if (typeof pkt.s === "number") this.seq = pkt.s;

    if (pkt.op === 11) {
      this.acked = true;
      return;
    }

    if (pkt.op === 1) {
      // Discord asked for a heartbeat now.
      this.ws?.send(JSON.stringify({ op: 1, d: this.seq }));
      return;
    }

    if (pkt.op === 10) {
      const ms = Number((pkt.d as { heartbeat_interval?: number })?.heartbeat_interval || 41250);
      this.intervalMs = Math.max(5000, ms);
      await this.ctx.storage.setAlarm(Date.now() + Math.floor(this.intervalMs * 0.9));
      if (this.sessionId && this.seq != null) {
        this.ws?.send(
          JSON.stringify({
            op: 6,
            d: { token: this.env.DISCORD_TOKEN, session_id: this.sessionId, seq: this.seq },
          }),
        );
      } else {
        this.ws?.send(
          JSON.stringify({
            op: 2,
            d: {
              token: this.env.DISCORD_TOKEN,
              intents: INTENTS,
              properties: { os: "linux", browser: "cloudflare", device: "worker" },
            },
          }),
        );
      }
      return;
    }

    if (pkt.op === 7 || pkt.op === 9) {
      // 7 = reconnect and resume. 9 = invalid session: d is true when it can still be resumed.
      if (pkt.op === 9 && (pkt.d as unknown) !== true) {
        this.sessionId = null;
        this.seq = null;
      }
      this.ws?.close();
      return;
    }

    if (pkt.op === 0 && pkt.t === "READY") {
      this.sessionId = String((pkt.d as { session_id?: string })?.session_id || "");
      return;
    }

    if (pkt.op === 0 && pkt.t === "MESSAGE_CREATE") {
      await this.onMessage(pkt.d as Record<string, unknown>);
    }
  }

  private async onMessage(d: Record<string, unknown>) {
    const author = (d.author || {}) as { id?: string; bot?: boolean; username?: string };
    if (author.bot) return;
    const content = String(d.content || "");
    if (!content.trim()) return;

    const guildId = String(d.guild_id || "");
    const channelId = String(d.channel_id || "");
    if (this.env.GUILD_ID && guildId && guildId !== this.env.GUILD_ID) return;

    const chRes = await fetch(`https://discord.com/api/v10/channels/${channelId}`, {
      headers: { Authorization: `Bot ${this.env.DISCORD_TOKEN}` },
    });
    const channel = chRes.ok ? ((await chRes.json()) as Record<string, unknown>) : null;
    // For a thread, look up its parent channel's category so TICKET_CATEGORY_IDS can vouch for it.
    if (channel && (channel.type === 11 || channel.type === 12) && channel.parent_id && this.env.TICKET_CATEGORY_IDS) {
      const pRes = await fetch(`https://discord.com/api/v10/channels/${channel.parent_id}`, {
        headers: { Authorization: `Bot ${this.env.DISCORD_TOKEN}` },
      });
      const parent = pRes.ok ? ((await pRes.json()) as { parent_id?: string }) : null;
      if (parent?.parent_id) channel.threadCategory = parent.parent_id;
    }
    if (!isTicketChannel(this.env, { channel_id: channelId, guild_id: guildId }, channel)) {
      return;
    }

    const member = (d.member || {}) as { roles?: string[] };
    const staffRole = this.env.STAFF_ROLE_ID;
    const staff = !!(staffRole && Array.isArray(member.roles) && member.roles.includes(staffRole));

    const id = this.env.TICKET.idFromName(channelId);
    const stub = this.env.TICKET.get(id);
    await stub.fetch("https://ticket/handle", {
      method: "POST",
      body: JSON.stringify({
        channelId,
        userId: author.id,
        username: author.username || "user",
        content,
        staff,
      }),
    });
  }
}
