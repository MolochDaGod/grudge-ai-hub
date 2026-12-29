import type { Env } from "./types";

export async function legionSupport(
  env: Env,
  messages: { role: "user" | "assistant"; content: string }[],
): Promise<{ text: string; escalate: boolean; error?: string }> {
  const key = env.GRUDGE_AI_KEY;
  if (!key) return { text: "", escalate: true, error: "GRUDGE_AI_KEY missing" };

  let res: Response;
  try {
    res = await fetch(`${env.LEGION_URL.replace(/\/$/, "")}/v1/agents/support/chat`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ messages, max_tokens: 700 }),
    });
  } catch (err) {
    return { text: "", escalate: true, error: `legion unreachable: ${err instanceof Error ? err.message : String(err)}` };
  }
  const data = (await res.json().catch(() => ({}))) as {
    response?: string;
    error?: string;
  };
  if (!res.ok) {
    return { text: "", escalate: true, error: data.error || `legion ${res.status}` };
  }
  const text = String(data.response || "").trim();
  const escalate = /ESCALATE_STAFF/i.test(text);
  return { text: text.replace(/\s*ESCALATE_STAFF\s*/g, "").trim(), escalate };
}

export function looksSensitive(text: string): boolean {
  return /\b(wallet|private key|seed phrase|refund|password|webhook token|api key|ban me|stolen)\b/i.test(
    text,
  );
}
