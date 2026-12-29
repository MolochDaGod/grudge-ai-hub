export interface Env {
  GATEWAY: DurableObjectNamespace;
  TICKET: DurableObjectNamespace;
  LEGION_URL: string;
  GUILD_ID: string;
  DISCORD_APPLICATION_ID: string;
  DISCORD_TOKEN?: string;
  DISCORD_PUBLIC_KEY?: string;
  GRUDGE_AI_KEY?: string;
  TICKET_CATEGORY_IDS?: string;
  STAFF_ROLE_ID?: string;
}
