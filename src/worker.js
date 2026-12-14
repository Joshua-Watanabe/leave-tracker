// Leave tracker API on Cloudflare Workers + D1.
// Reading is public on purpose (the page is shared by link). Writing needs the owner key (env.EDIT_KEY).
// Static files are served by the assets binding; only /api/* reaches this Worker.

const MAX_STATE_BYTES = 256 * 1024;
// D1 rows are limited to about 2 MB and images are stored as base64 text, so keep the raw image under this.
const MAX_IMAGE_BYTES = 1_400_000;
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const IMAGE_ID = /^img-[a-z0-9-]{4,60}$/;

let schemaReady;
function ensureSchema(db) {
  if (!schemaReady) {
    schemaReady = db.batch([
      db.prepare('CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY CHECK (id = 1), rev INTEGER NOT NULL, json TEXT NOT NULL, updated_at TEXT NOT NULL)'),
      db.prepare('CREATE TABLE IF NOT EXISTS images (id TEXT PRIMARY KEY, type TEXT NOT NULL, data TEXT NOT NULL, created_at TEXT NOT NULL)')
    ]).catch(err => { schemaReady = undefined; throw err; });
  }
  return schemaReady;
}

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex' }
});

const sha256 = text => crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));

// Hash both sides first so the comparison does not depend on the length of the key
async function isOwner(request, env) {
  const match = /^Bearer (.+)$/.exec(request.headers.get('Authorization') || '');
  if (!match || !env.EDIT_KEY) return false;
  const [given, wanted] = await Promise.all([sha256(match[1]), sha256(env.EDIT_KEY)]);
  return crypto.subtle.timingSafeEqual(given, wanted);
}

function toBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}
function fromBase64(text) {
  const raw = atob(text);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

// Check the first bytes really match the declared type, so the key holder cannot store other file types by mistake
function looksLike(type, buffer) {
  const b = new Uint8Array(buffer.slice(0, 12));
  if (type === 'image/png') return b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;
  if (type === 'image/jpeg') return b[0] === 0xff && b[1] === 0xd8;
  return String.fromCharCode(...b.slice(0, 4)) === 'RIFF' && String.fromCharCode(...b.slice(8, 12)) === 'WEBP';
}

function imageIdsIn(state) {
  const ids = new Set();
  for (const entry of state.entries) {
    const images = entry && entry.evidence && Array.isArray(entry.evidence.images) ? entry.evidence.images : [];
    for (const image of images) if (image && typeof image.id === 'string' && IMAGE_ID.test(image.id)) ids.add(image.id);
  }
  return [...ids];
}

async function handleState(request, env) {
  const db = env.DB;
  if (request.method === 'GET') {
    const row = await db.prepare('SELECT rev, json FROM state WHERE id = 1').first();
    return json({ rev: row ? row.rev : 0, state: row ? JSON.parse(row.json) : null });
  }
  if (request.method !== 'PUT') return json({ error: 'method not allowed' }, 405);
  if (!(await isOwner(request, env))) return json({ error: 'unauthorized' }, 401);

  const text = await request.text();
  if (text.length > MAX_STATE_BYTES) return json({ error: 'too large' }, 413);
  let body;
  try { body = JSON.parse(text); } catch { return json({ error: 'invalid json' }, 400); }
  const { baseRev, state } = body || {};
  const valid = Number.isInteger(baseRev) && baseRev >= 0 && state && typeof state === 'object'
    && Array.isArray(state.entries) && state.entries.length <= 2000 && state.settings && typeof state.settings === 'object';
  if (!valid) return json({ error: 'invalid state' }, 400);

  // Compare-and-swap on the revision so a stale page cannot overwrite newer data
  const now = new Date().toISOString();
  const stored = JSON.stringify(state);
  const result = baseRev === 0
    ? await db.prepare('INSERT OR IGNORE INTO state (id, rev, json, updated_at) VALUES (1, 1, ?, ?)').bind(stored, now).run()
    : await db.prepare('UPDATE state SET rev = rev + 1, json = ?, updated_at = ? WHERE id = 1 AND rev = ?').bind(stored, now, baseRev).run();
  if (!result.meta.changes) return json({ error: 'conflict' }, 409);

  // Screenshots that no entry refers to any more are deleted, so a removed screenshot does not stay online
  await db.prepare('DELETE FROM images WHERE id NOT IN (SELECT value FROM json_each(?))').bind(JSON.stringify(imageIdsIn(state))).run();
  return json({ rev: baseRev + 1 });
}

async function handleImage(request, env, id) {
  if (!IMAGE_ID.test(id)) return json({ error: 'bad id' }, 400);
  const db = env.DB;
  if (request.method === 'GET') {
    const row = await db.prepare('SELECT type, data FROM images WHERE id = ?').bind(id).first();
    if (!row) return json({ error: 'not found' }, 404);
    return new Response(fromBase64(row.data), {
      headers: {
        'content-type': row.type, 'cache-control': 'public, max-age=31536000, immutable',
        'x-content-type-options': 'nosniff', 'x-robots-tag': 'noindex'
      }
    });
  }
  if (!['PUT', 'DELETE'].includes(request.method)) return json({ error: 'method not allowed' }, 405);
  if (!(await isOwner(request, env))) return json({ error: 'unauthorized' }, 401);

  if (request.method === 'DELETE') {
    await db.prepare('DELETE FROM images WHERE id = ?').bind(id).run();
    return json({ ok: true });
  }
  const type = (request.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!IMAGE_TYPES.has(type)) return json({ error: 'unsupported type' }, 415);
  const buffer = await request.arrayBuffer();
  if (buffer.byteLength === 0 || !looksLike(type, buffer)) return json({ error: 'not a valid image' }, 400);
  if (buffer.byteLength > MAX_IMAGE_BYTES) return json({ error: 'too large' }, 413);
  await db.prepare('INSERT OR REPLACE INTO images (id, type, data, created_at) VALUES (?, ?, ?, ?)')
    .bind(id, type, toBase64(buffer), new Date().toISOString()).run();
  return json({ ok: true });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      await ensureSchema(env.DB);
      if (url.pathname === '/api/state') return await handleState(request, env);
      if (url.pathname === '/api/auth') return (await isOwner(request, env)) ? new Response(null, { status: 204 }) : json({ error: 'unauthorized' }, 401);
      const image = /^\/api\/img\/([^/]+)$/.exec(url.pathname);
      if (image) return await handleImage(request, env, decodeURIComponent(image[1]));
      return json({ error: 'not found' }, 404);
    } catch (err) {
      console.error('leave-tracker api error', err && err.message);
      return json({ error: 'server error' }, 500);
    }
  }
};
