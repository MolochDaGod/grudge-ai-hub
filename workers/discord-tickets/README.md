# grudge-discord-tickets

Cloudflare Worker: Discord ticket replies via **Legion** `POST /v1/agents/support/chat`.

Not a second AI brain. Not Grudge ID OAuth. Not the retired Conan `Grudge Bot#0024`.

## Secrets (never git)

```bash
cd workers/discord-tickets
npx wrangler secret put DISCORD_TOKEN
npx wrangler secret put DISCORD_PUBLIC_KEY
npx wrangler secret put GRUDGE_AI_KEY
```

Optional vars: `TICKET_CATEGORY_IDS` (comma channel-category ids), `STAFF_ROLE_ID`.

## Discord app

Reset token on **GrudgeWars** application `1471046591220678677` (leaked tokens are 401).

1. Bot → reset token → `DISCORD_TOKEN`
2. General → Public Key → `DISCORD_PUBLIC_KEY`
3. Privileged intents: **Message Content**
4. Interactions endpoint: `https://grudge-discord-tickets.<subdomain>.workers.dev/interactions`
5. Invite with `applications.commands` + Send Messages (no Manage Webhooks / Administrator)
6. `POST /setup` is turned off on purpose: it answers `skipped: true` and registers nothing, because this
   Worker must not own the Grudge Studio Games app's commands (those stay on grudgeplatform.io/discord/webhooks).
   To use `/ask` here, register it yourself for this app (`registerCommands` in `src/discord.ts` has the payload).
