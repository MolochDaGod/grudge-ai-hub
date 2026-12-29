import type { Env } from "./types";

const API = "https://discord.com/api/v10";

export async function discord(
  env: Env,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; data: unknown }> {
  const token = env.DISCORD_TOKEN;
  if (!token) return { status: 401, data: { error: "DISCORD_TOKEN missing" } };
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      Authorization: `Bot ${token}`,
      "Content-Type": "application/json",
      "User-Agent": "GrudgeTickets (https://ai.grudge-studio.com, 1.0)",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const raw = await res.text();
  let data: unknown = null;
  try {
    data = raw ? JSON.parse(raw) : null;
  } catch {
    data = { raw: raw.slice(0, 200) };
  }
  return { status: res.status, data };
}

export async function replyChannel(env: Env, channelId: string, content: string) {
  return discord(env, "POST", `/channels/${channelId}/messages`, { content });
}

export async function registerCommands(env: Env) {
  const app = env.DISCORD_APPLICATION_ID;
  const guild = env.GUILD_ID;
  if (!app || !guild) return { status: 400, data: { error: "app/guild missing" } };
  return discord(env, "PUT", `/applications/${app}/guilds/${guild}/commands`, [
    {
      name: "ask",
      description: "Ask Grudge ticket support (Legion)",
      options: [
        {
          name: "question",
          description: "What do you need help with?",
          type: 3,
          required: true,
        },
      ],
    },
  ]);
}
