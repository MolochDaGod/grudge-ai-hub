import { DurableObject } from "cloudflare:workers";
import { replyChannel } from "./discord";
import { legionSupport, looksSensitive } from "./legion";
import type { Env } from "./types";

type Turn = { role: "user" | "assistant"; content: string };

export class TicketAgent extends DurableObject<Env> {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/handle" && request.method === "POST") {
      const input = (await request.json()) as {
        channelId: string;
        userId: string;
        username: string;
        content: string;
        staff: boolean;
      };
      const out = await this.handleUserMessage(input);
      return Response.json(out);
    }
    return Response.json({ error: "not found" }, { status: 404 });
  }

  async handleUserMessage(input: {
    channelId: string;
    userId: string;
    username: string;
    content: string;
    staff: boolean;
  }): Promise<{ posted: boolean; escalate: boolean }> {
    if (input.staff) {
      await this.ctx.storage.put("handoff", true);
      return { posted: false, escalate: false };
    }
    if (await this.ctx.storage.get("handoff")) {
      return { posted: false, escalate: false };
    }

    const history = ((await this.ctx.storage.get("turns")) as Turn[] | undefined) || [];
    history.push({ role: "user", content: `${input.username}: ${input.content}` });
    const clipped = history.slice(-12);

    const sensitive = looksSensitive(input.content);
    const ai = await legionSupport(this.env, clipped);
    const escalate = sensitive || ai.escalate || !!ai.error;

    let text = ai.text || "I could not reach Legion. A staff member will take this.";
    if (escalate) {
      const staff = this.env.STAFF_ROLE_ID ? ` <@&${this.env.STAFF_ROLE_ID}>` : " @here";
      text = `${text}\n\nEscalating to staff.${staff}`;
      await this.ctx.storage.put("handoff", true);
    }

    if (text.length > 1800) text = text.slice(0, 1800) + "…";
    const post = await replyChannel(this.env, input.channelId, text);
    if (post.status >= 200 && post.status < 300) {
      clipped.push({ role: "assistant", content: text });
      await this.ctx.storage.put("turns", clipped.slice(-12));
    }
    return { posted: post.status >= 200 && post.status < 300, escalate };
  }
}
