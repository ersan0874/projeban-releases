/// Password requests: MCP clients may add passwords freely, but reading,
/// changing or deleting one waits for the user to approve it on the phone.
///
/// The phone proves it is the phone with a device key (header
/// `X-Device-Key`) registered once, next to the sync token. The MCP URL
/// carries only the sync token, so an MCP client cannot approve its own
/// requests.

/** How long a request waits for the user, and how long an approved read stays readable. */
export const APPROVAL_WINDOW_MS = 10 * 60 * 1000;

/** How long an MCP call waits for the phone before answering "pending" (tests shorten it). */
export const timing = { waitMs: 25_000, pollMs: 1_500 };

export type VaultAction = 'create' | 'read' | 'update' | 'delete';

export interface VaultRequest {
  id: string;
  action: VaultAction;
  entry_id: string;
  title: string;
  payload: string;
  status: 'pending' | 'approved' | 'denied' | 'done';
  created_at: number;
  expires_at: number;
}

/** Entry fields a request may carry. */
export const VAULT_FIELDS = ['title', 'project_id', 'username', 'secret', 'url', 'notes'] as const;

export class VaultRequestError extends Error {}

async function sha256Hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Drops expired requests (and an approved read's copy). Creates never expire. */
export function cleanupStatement(db: D1Database, now: number): D1PreparedStatement {
  return db.prepare(`DELETE FROM vault_requests WHERE action <> 'create' AND expires_at < ?1`).bind(now);
}

// ------------------------------------------------------------ MCP side

/** A live request for this entry and action, if any. */
async function findLive(db: D1Database, entryId: string, action: VaultAction, now: number) {
  return db
    .prepare(
      `SELECT * FROM vault_requests WHERE entry_id = ?1 AND action = ?2 AND expires_at >= ?3
       ORDER BY created_at DESC LIMIT 1`,
    )
    .bind(entryId, action, now)
    .first<VaultRequest>();
}

export async function insertRequest(
  db: D1Database,
  r: Omit<VaultRequest, 'id' | 'status' | 'created_at' | 'expires_at'>,
  now: number,
): Promise<VaultRequest> {
  const req: VaultRequest = {
    id: crypto.randomUUID(),
    status: 'pending',
    created_at: now,
    expires_at: now + APPROVAL_WINDOW_MS,
    ...r,
  };
  await db
    .prepare(
      `INSERT INTO vault_requests (id, action, entry_id, title, payload, status, created_at, expires_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
    )
    .bind(req.id, req.action, req.entry_id, req.title, req.payload, req.status, req.created_at, req.expires_at)
    .run();
  return req;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Reuses a live read/update/delete request for the entry or opens one,
 * then waits up to [waitMs] for the phone. Returns the request as it
 * stands: approved/done, denied, or still pending.
 */
export async function requestAndWait(
  db: D1Database,
  r: { action: Exclude<VaultAction, 'create'>; entry_id: string; title: string; payload?: string },
  waitMs = timing.waitMs,
): Promise<VaultRequest> {
  const now = Date.now();
  await cleanupStatement(db, now).run();
  let req = await findLive(db, r.entry_id, r.action, now);
  // A change waits for its own approval; a different change replaces it.
  const wanted = r.payload ?? '';
  const same =
    req == null ||
    (req.status === 'done' ? req.payload === (wanted === '' ? '' : `sha256:${await sha256Hex(wanted)}`) : req.payload === wanted);
  if (req && r.action === 'update' && req.status !== 'denied' && !same) {
    if (req.status === 'pending') await db.prepare(`DELETE FROM vault_requests WHERE id = ?1`).bind(req.id).run();
    req = null;
  }
  // A "no" is reported once; asking again opens a new request.
  if (req && req.status === 'denied') {
    await db.prepare(`DELETE FROM vault_requests WHERE id = ?1`).bind(req.id).run();
    return req;
  }
  // Approved read (still readable) or an applied change: report it again.
  if (req && (req.status === 'approved' || req.status === 'done')) return req;
  req ??= await insertRequest(db, { ...r, payload: r.payload ?? '' }, now);
  const until = Date.now() + waitMs;
  while (Date.now() < until) {
    await sleep(timing.pollMs);
    const cur = await db.prepare(`SELECT * FROM vault_requests WHERE id = ?1`).bind(req.id).first<VaultRequest>();
    if (cur == null) return { ...req, status: 'denied' };
    if (cur.status === 'denied') {
      await db.prepare(`DELETE FROM vault_requests WHERE id = ?1`).bind(req.id).run();
      return cur;
    }
    if (cur.status !== 'pending') return cur;
  }
  return req;
}

// ---------------------------------------------------------- phone side

/** Checks `X-Device-Key` against the registered device. */
export async function deviceOk(db: D1Database, req: Request): Promise<boolean> {
  const key = req.headers.get('X-Device-Key') ?? '';
  if (key.length < 32) return false;
  const stored = await db.prepare(`SELECT value FROM meta WHERE key = 'device_hash'`).first<{ value: string }>();
  return stored != null && stored.value === (await sha256Hex(key));
}

/**
 * Registers the phone's device key. The first registration wins; the same
 * key again is fine. Returns false if another device is registered.
 */
export async function registerDevice(db: D1Database, key: unknown): Promise<boolean> {
  if (typeof key !== 'string' || key.length < 32) throw new VaultRequestError('key must be at least 32 characters');
  const hash = await sha256Hex(key);
  await db.prepare(`INSERT INTO meta (key, value) VALUES ('device_hash', ?1) ON CONFLICT(key) DO NOTHING`).bind(hash).run();
  const stored = await db.prepare(`SELECT value FROM meta WHERE key = 'device_hash'`).first<{ value: string }>();
  return stored?.value === hash;
}

/** What the phone has to act on: pending approvals and new entries. */
export async function openRequests(db: D1Database) {
  const now = Date.now();
  await cleanupStatement(db, now).run();
  const { results } = await db
    .prepare(
      `SELECT id, action, entry_id, title, payload, created_at, expires_at FROM vault_requests
       WHERE (action = 'create') OR (status = 'pending' AND expires_at >= ?1) ORDER BY created_at`,
    )
    .bind(now)
    .all<VaultRequest>();
  return {
    now,
    requests: results.map((r) => ({
      ...r,
      // Only a new or changed entry's fields go to the phone.
      payload: r.payload === '' ? null : (JSON.parse(r.payload) as unknown),
    })),
  };
}

/**
 * The phone's answer. read + approve: [entry] is kept for the MCP client
 * for [APPROVAL_WINDOW_MS]. update/delete + approve: the phone has already
 * applied it. create: stored on the phone, so the copy here is dropped.
 */
export async function answerRequest(db: D1Database, body: unknown) {
  if (body == null || typeof body !== 'object') throw new VaultRequestError('body must be a JSON object');
  const b = body as Record<string, unknown>;
  if (typeof b.id !== 'string') throw new VaultRequestError('"id" is required');
  const req = await db.prepare(`SELECT * FROM vault_requests WHERE id = ?1`).bind(b.id).first<VaultRequest>();
  if (req == null) return { ok: false, gone: true };
  const now = Date.now();
  if (req.action === 'create') {
    await db.prepare(`DELETE FROM vault_requests WHERE id = ?1`).bind(req.id).run();
    return { ok: true };
  }
  if (req.status !== 'pending' || req.expires_at < now) return { ok: false, gone: true };
  if (b.approve !== true) {
    await db.prepare(`UPDATE vault_requests SET status = 'denied', payload = '' WHERE id = ?1`).bind(req.id).run();
    return { ok: true };
  }
  if (req.action === 'read') {
    const entry: Record<string, unknown> = {};
    const src = (b.entry ?? {}) as Record<string, unknown>;
    for (const f of VAULT_FIELDS) if (typeof src[f] === 'string' || src[f] === null) entry[f] = src[f];
    await db
      .prepare(`UPDATE vault_requests SET status = 'approved', payload = ?2, expires_at = ?3 WHERE id = ?1`)
      .bind(req.id, JSON.stringify(entry), now + APPROVAL_WINDOW_MS)
      .run();
  } else {
    // Keep only a fingerprint of a change, to recognise the same call again.
    const mark = req.payload === '' ? '' : `sha256:${await sha256Hex(req.payload)}`;
    await db.prepare(`UPDATE vault_requests SET status = 'done', payload = ?2 WHERE id = ?1`).bind(req.id, mark).run();
  }
  return { ok: true };
}
