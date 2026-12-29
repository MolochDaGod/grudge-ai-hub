import { DurableObject } from "cloudflare:workers";
import { replyChannel } from "./discord";
import { legionSupport, looksSensitive } from "./legion";
import type { Env } from "./types";

type Turn = { role: "user" | "assistant"; content: string };

export class TicketAgent extends DurableObject<Env> {
  // User turns run one at a time per ticket, so concurrent messages can't overwrite each other's history.
  // Staff messages skip the queue: they only set the handoff flag, which each turn re-reads before posting.
  private turnQueue: Promise<unknown> = Promise.resolve();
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
      if (input.staff) {
        await this.ctx.storage.put("handoff", true);
        return Response.json({ posted: false, escalate: false });
      }
      const run = this.turnQueue.then(() => this.handleUserMessage(input));
      this.turnQueue = run.catch(() => {});
      return Response.json(await run);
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

    // Staff may have taken over while Legion was answering.
    if (await this.ctx.storage.get("handoff")) {
      return { posted: false, escalate: false };
    }

    let text = ai.text || "I could not reach Legion. A staff member will take this.";
    // Trim the answer before the escalation notice, so a long answer never cuts the staff mention.
    if (text.length > 1700) text = text.slice(0, 1700) + "…";
    if (escalate) {
      const staff = this.env.STAFF_ROLE_ID ? ` <@&${this.env.STAFF_ROLE_ID}>` : " @here";
      text = `${text}\n\nEscalating to staff.${staff}`;
    }

    const post = await replyChannel(this.env, input.channelId, text);
    const posted = post.status >= 200 && post.status < 300;
    if (posted) {
      clipped.push({ role: "assistant", content: text });
      await this.ctx.storage.put("turns", clipped.slice(-12));
      // Hand off only once staff were actually told; a failed post lets the next message try again.
      if (escalate) await this.ctx.storage.put("handoff", true);
    }
    return { posted, escalate };
  }
}
