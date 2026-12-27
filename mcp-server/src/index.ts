import { McpHandler } from './mcp';
import { activity, BadRequest, pull, push } from './sync';
import { validTimeZone } from './time';
import { igApi } from './ig-api';
import { connected as igConnected, IgError, proxyImage, proxyUpload } from './instagram';
import { answerRequest, deviceOk, openRequests, registerDevice, VaultRequestError } from './vault';

export interface Env {
  DB: D1Database;
  /** IANA zone for dates in MCP tools; default Asia/Tehran. */
  TIMEZONE?: string;
}

const CORS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID',
  'Access-Control-Expose-Headers': 'Mcp-Session-Id',
  'Access-Control-Max-Age': '86400',
};

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS, ...headers },
  });
}

const empty = (status: number, headers: Record<string, string> = {}) =>
  new Response(null, { status, headers: { ...CORS, ...headers } });

// ---------------------------------------------------------------------- auth

async function sha256Hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function storedHash(db: D1Database): Promise<string | null> {
  const r = await db.prepare(`SELECT value FROM meta WHERE key = 'token_hash'`).first<{ value: string }>();
  return r?.value ?? null;
}

const MIN_TOKEN = 32;

async function claim(req: Request, db: D1Database): Promise<Response> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return json({ error: 'invalid JSON' }, 400);
  }
  const token = (body as { token?: unknown } | null)?.token;
  if (typeof token !== 'string' || token.length < MIN_TOKEN) {
    return json({ error: `token must be a string of at least ${MIN_TOKEN} characters` }, 400);
  }
  if (!/^[A-Za-z0-9._~-]+$/.test(token)) {
    return json({ error: 'token may only contain A-Z a-z 0-9 . _ ~ - (it is used in URLs)' }, 400);
  }
  const hash = await sha256Hex(token);
  const r = await db
    .prepare(`INSERT INTO meta (key, value) VALUES ('token_hash', ?1) ON CONFLICT(key) DO NOTHING`)
    .bind(hash)
    .run();
  if (r.meta.changes !== 1) return json({ error: 'already claimed' }, 409);
  return json({ ok: true });
}

// -------------------------------------------------------------------- router

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    try {
      return await route(req, env);
    } catch (e) {
      if (e instanceof BadRequest || e instanceof VaultRequestError || e instanceof IgError) return json({ error: e.message }, 400);
      console.error(e);
      return json({ error: 'internal error' }, 500);
    }
  },
} satisfies ExportedHandler<Env>;

async function route(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  if (req.method === 'OPTIONS') return empty(204);

  // Token in the path: /t/<token>/... (for clients that cannot send headers).
  let path = url.pathname;
  let pathToken: string | null = null;
  const m = /^\/t\/([^/]+)(\/.*)?$/.exec(path);
  if (m) {
    pathToken = decodeURIComponent(m[1]);
    path = m[2] ?? '/';
  }
  if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);

  if (path === '/' && !pathToken) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return json({ error: 'method not allowed' }, 405);
    const claimed = (await storedHash(env.DB)) != null;
    return json({ ok: true, name: 'projeban', claimed });
  }
  if (path === '/ig/connected' && !pathToken) {
    // Instagram sends the browser back here after the user allows access.
    return igConnected(env.DB, url);
  }
  if (path === '/api/claim' && !pathToken) {
    if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405);
    return claim(req, env.DB);
  }

  const routes: Record<string, string[]> = {
    '/api/sync': ['GET', 'POST'],
    '/api/activity': ['GET'],
    '/api/device': ['POST'],
    '/api/vault/requests': ['GET'],
    '/api/vault/answer': ['POST'],
    '/api/ig': ['POST'],
    '/api/ig/img': ['GET'],
    '/api/ig/upload': ['PUT'],
    '/mcp': ['GET', 'POST', 'DELETE'],
  };
  const allowed = routes[path];
  if (!allowed) return json({ error: 'not found' }, 404);

  // Auth: claimed? then token from header or path.
  const hash = await storedHash(env.DB);
  if (hash == null) return json({ error: 'not claimed' }, 503);
  const header = req.headers.get('Authorization') ?? '';
  const bearer = /^Bearer\s+(.+)$/i.exec(header)?.[1]?.trim() ?? null;
  const token = pathToken ?? bearer;
  if (token == null || !constantTimeEqual(await sha256Hex(token), hash)) {
    return json({ error: 'unauthorized' }, 401, { 'WWW-Authenticate': 'Bearer realm="projeban"' });
  }

  if (!allowed.includes(req.method)) return json({ error: 'method not allowed' }, 405, { Allow: allowed.join(', ') });

  switch (path) {
    case '/api/sync':
      if (req.method === 'GET') return json(await pull(env.DB, url));
      return json(await push(env.DB, await readJson(req)));
    case '/api/activity':
      return json(await activity(env.DB, url));
    case '/api/device': {
      const body = (await readJson(req)) as { key?: unknown } | null;
      return (await registerDevice(env.DB, body?.key))
        ? json({ ok: true })
        : json({ error: 'another device is registered' }, 409);
    }
    case '/api/vault/requests':
    case '/api/vault/answer':
      // Only the registered phone: the MCP URL alone must not approve.
      if (!(await deviceOk(env.DB, req))) return json({ error: 'device not registered' }, 403);
      if (path === '/api/vault/requests') return json(await openRequests(env.DB));
      return json(await answerRequest(env.DB, await readJson(req)));
    case '/api/ig/img':
      return proxyImage(url.searchParams.get('u'), req.headers.get('Range'));
    case '/api/ig/upload':
      return proxyUpload(env.DB, url.searchParams.get('id'), req);
    case '/api/ig': {
      const body = (await readJson(req)) as Record<string, unknown> | null;
      return json(await igApi(env.DB, validTimeZone(env.TIMEZONE), body ?? {}, url.origin, () => deviceOk(env.DB, req)));
    }
    default:
      return mcp(req, env);
  }
}

async function readJson(req: Request): Promise<unknown> {
  try {
    return await req.json();
  } catch {
    throw new BadRequest('invalid JSON');
  }
}

// ----------------------------------------------------------------------- MCP

function randomId(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}

/** MCP Streamable HTTP, answering every POST with plain JSON (no SSE). */
async function mcp(req: Request, env: Env): Promise<Response> {
  if (req.method === 'GET') {
    // No server-initiated stream.
    return json({ error: 'method not allowed' }, 405, { Allow: 'POST, DELETE' });
  }
  if (req.method === 'DELETE') return empty(200);

  let decoded: unknown;
  try {
    decoded = JSON.parse(await req.text());
  } catch {
    return json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400);
  }
  const handler = new McpHandler(env.DB, validTimeZone(env.TIMEZONE), new URL(req.url).origin);
  const isBatch = Array.isArray(decoded);
  const messages = isBatch ? (decoded as unknown[]) : [decoded];
  if (isBatch && messages.length === 0) {
    return json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } }, 400);
  }
  const responses: unknown[] = [];
  let isInitialize = false;
  for (const msg of messages) {
    if (msg && typeof msg === 'object' && (msg as { method?: unknown }).method === 'initialize') isInitialize = true;
    const r = await handler.handle(msg);
    if (r != null) responses.push(r);
  }
  if (responses.length === 0) return empty(202);
  const headers: Record<string, string> = isInitialize ? { 'Mcp-Session-Id': randomId() } : {};
  return json(isBatch ? responses : responses[0], 200, headers);
}
