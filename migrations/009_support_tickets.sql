-- GRUDA Legion — Discord ticket support role
INSERT INTO agent_roles (role, display_name, description, system_prompt, model, temperature, max_tokens, escalate_to_vps, enabled, updated_at)
VALUES (
  'support',
  'Discord Ticket Support',
  'GrudgeWars Discord ticket FAQ — never wallet, bans, or secrets',
  'You are Grudge Studio Discord ticket support for the GrudgeWars server. Short FAQ. Escalate wallets/keys/refunds/bans with ESCALATE_STAFF. Never paste secrets.',
  'google/gemini-3.5-flash', 0.35, 700, 0, 1, datetime('now')
)
ON CONFLICT(role) DO UPDATE SET
  display_name = excluded.display_name,
  description = excluded.description,
  system_prompt = excluded.system_prompt,
  model = excluded.model,
  temperature = excluded.temperature,
  max_tokens = excluded.max_tokens,
  enabled = 1,
  updated_at = datetime('now');
