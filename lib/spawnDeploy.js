/**
 * Legion record for a user's Spawn deploy.
 * Stores the chosen Legion model/role and D1 asset-index pointers.
 * Does not store bag, roster, wallet, or minted item ids.
 * Spawn world scripts do not call this API. The deploy tool cooks the JSON into the world.
 */

const WORLD_RE = /^@[a-z0-9][a-z0-9_-]{0,38}\/[a-z0-9][a-z0-9_-]{0,62}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PREFIXED_RE = /^(HERO|EQIP|ITEM|ICON)-[A-Za-z0-9-]{4,64}$/;
const R2_KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9_./-]{2,180}$/;
const PURPOSES = new Set(['play', 'isolate', 'author', 'catalog', 'reference']);
const FALLBACK_ROLES = new Set([
  'general', 'dev', 'balance', 'lore', 'art', 'mission', 'companion', 'faction', 'realms', 'ui', 'ux',
]);
const MAX_ASSETS = 16;

export function ownerGrudgeId(auth) {
  if (!auth || auth.authType !== 'grudge_jwt') return null;
  const id = String(auth.name || '').trim();
  if (!id || id === 'jwt-user' || id === 'fleet' || id.length > 80) return null;
  return id;
}

export function fleetModelIds(env, constants) {
  const c = constants || {};
  return [
    env.DEFAULT_AI_MODEL || c.gemini || 'google/gemini-3.5-flash',
    env.FALLBACK_AI_MODEL || c.cfFast,
    env.STRONG_AI_MODEL || c.cfStrong,
    c.groq,
    c.fable,
    c.astra,
    c.embed,
    c.image,
  ].filter((id) => typeof id === 'string' && id.length > 0);
}

export function spawnDeployContract(modelIds) {
  return {
    ok: true,
    service: 'grudge-ai-hub',
    topic: 'spawn-user-deploy',
    cook: true,
    spawnHttp: false,
    playerSsot: 'railway-postgres',
    assetIndex: {
      database: 'grudge-assets-db',
      table: 'asset_registry',
      cdn: 'https://assets.grudge-studio.com',
      note: 'Pointers only. Binaries stay on R2. Bag and roster stay on Railway.',
    },
    models: modelIds,
    modelsUrl: 'https://ai.grudge-studio.com/v1/models',
    write: 'POST /v1/spawn/deploy with Authorization Bearer Grudge ID JWT',
    list: 'GET /v1/spawn/deploy with the same JWT',
    remove: 'DELETE /v1/spawn/deploy?world=@creator/slug',
    body: {
      world: '@creator/slug',
      role: 'dev',
      model: 'a model id from GET /v1/models',
      assets: [{ grudgeUuid: 'uuid-or-HERO-', r2Key: 'models/…', purpose: 'catalog' }],
      note: 'optional, 240 chars',
    },
    law: [
      'One row per Grudge ID and Spawn world.',
      'Spawn world scripts do not call Legion or Railway.',
      'Cook this JSON into the world. The engine keeps player saves.',
    ],
  };
}

function cleanNote(value) {
  if (value == null || value === '') return null;
  const text = String(value).replace(/[\u0000-\u001f]/g, ' ').trim();
  if (!text) return null;
  if (text.length > 240) {
    throw new Error('note is longer than 240 characters');
  }
  return text;
}

function cleanAsset(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('asset must be an object');
  const r2Key = String(raw.r2Key || raw.r2_key || '').trim();
  if (!R2_KEY_RE.test(r2Key) || r2Key.includes('..') || r2Key.includes('://')) {
    throw new Error('r2Key must be a CDN path such as models/pack/file.glb');
  }
  let grudgeUuid = raw.grudgeUuid || raw.grudge_uuid || null;
  if (grudgeUuid != null) {
    grudgeUuid = String(grudgeUuid).trim();
    if (!UUID_RE.test(grudgeUuid) && !PREFIXED_RE.test(grudgeUuid)) {
      throw new Error('grudgeUuid must be a UUID or a HERO-/EQIP-/ITEM-/ICON- id');
    }
  }
  const purposeRaw = raw.purpose == null || raw.purpose === '' ? 'catalog' : String(raw.purpose);
  if (!PURPOSES.has(purposeRaw)) {
    throw new Error('purpose must be play, isolate, author, catalog, or reference');
  }
  return {
    grudgeUuid,
    r2Key,
    purpose: purposeRaw,
    url: `https://assets.grudge-studio.com/${r2Key}`,
  };
}

export function parseDeployBody(body, modelIds) {
  if (!body || typeof body !== 'object') throw new Error('JSON body required');
  const world = String(body.world || '').trim().toLowerCase();
  if (!WORLD_RE.test(world)) throw new Error('world must look like @creator/slug');
  const role = String(body.role || 'dev').trim().toLowerCase();
  if (!/^[a-z0-9]{1,32}$/.test(role)) throw new Error('role must be a Legion agent slug');
  const model = String(body.model || '').trim();
  if (!modelIds.includes(model)) throw new Error('model is not in GET /v1/models');
  const list = body.assets == null ? [] : body.assets;
  if (!Array.isArray(list)) throw new Error('assets must be an array');
  if (list.length > MAX_ASSETS) throw new Error(`assets is capped at ${MAX_ASSETS}`);
  const assets = list.map(cleanAsset);
  return { world, role, model, assets, note: cleanNote(body.note) };
}

export async function roleEnabled(env, role) {
  try {
    const row = await env.DB.prepare(
      'SELECT role FROM agent_roles WHERE role = ? AND enabled = 1',
    ).bind(role).first();
    if (row) return true;
    return false;
  } catch {
    return FALLBACK_ROLES.has(role);
  }
}

export function manifestFromRow(row) {
  let assets = [];
  try {
    assets = JSON.parse(row.assets_json || '[]');
  } catch {
    assets = [];
  }
  return {
    id: row.id,
    grudgeId: row.grudge_id,
    world: row.world,
    role: row.role,
    model: row.model,
    assets,
    note: row.note || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    chat: `https://ai.grudge-studio.com/v1/agents/${row.role}/chat`,
    cdn: 'https://assets.grudge-studio.com',
  };
}
