import { currentSeq, deleteStatements, type Tombstone, upsertStatements } from './db';
import { categoriesStatement, parseCategories } from './categories';
import { normalizeRow, type Row, type TableName, TABLES } from './schema';

export class BadRequest extends Error {}

function parseAfter(url: URL): number {
  const raw = url.searchParams.get('after');
  if (raw == null || raw === '') return 0;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new BadRequest('"after" must be a non-negative number');
  return Math.floor(n);
}

/** GET /api/sync?after=N */
export async function pull(db: D1Database, url: URL) {
  const after = parseAfter(url);
  // One batch = one transaction, so `seq` matches the rows returned.
  const res = await db.batch([
    db.prepare(`SELECT value FROM meta WHERE key = 'seq'`),
    ...TABLES.map((t) => db.prepare(`SELECT * FROM ${t} WHERE seq > ?1 ORDER BY seq`).bind(after)),
    db.prepare(`SELECT table_name, id, deleted_at FROM deleted WHERE seq > ?1 ORDER BY seq`).bind(after),
    db.prepare(`SELECT value FROM meta WHERE key = 'categories'`),
  ]);
  const seqRow = res[0].results[0] as { value: number } | undefined;
  const out: Record<string, unknown> = { seq: Number(seqRow?.value ?? 0) };
  TABLES.forEach((t, i) => (out[t] = res[i + 1].results));
  // The phone is the only home of the vault: it is never sent back (the
  // server keeps titles only, for MCP). New entries from MCP reach the
  // phone through /api/vault/requests instead.
  out.vault = [];
  out.deleted = (res[TABLES.length + 1].results as { table_name: string; id: string; deleted_at: number }[]).map(
    (d) => ({ table: d.table_name, id: d.id, deleted_at: d.deleted_at }),
  );
  const cats = parseCategories((res[TABLES.length + 2].results[0] as { value?: unknown } | undefined)?.value);
  if (cats) out.categories = cats;
  return out;
}

/** POST /api/sync */
export async function push(db: D1Database, body: unknown) {
  if (body == null || typeof body !== 'object' || Array.isArray(body)) {
    throw new BadRequest('body must be a JSON object');
  }
  const b = body as Record<string, unknown>;
  const now = Date.now();
  const stmts: D1PreparedStatement[] = [];
  // The user turned off sharing the vault: forget every entry, without
  // tombstones (those would delete the passwords on the phone).
  if (b.vault_purge === true) {
    stmts.push(db.prepare(`DELETE FROM vault`), db.prepare(`DELETE FROM deleted WHERE table_name = 'vault'`));
  }
  if (typeof b.vault_shared === 'boolean') {
    stmts.push(
      db
        .prepare(`INSERT INTO meta (key, value) VALUES ('vault_shared', ?1) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
        .bind(b.vault_shared ? 1 : 0),
    );
  }
  if (b.categories != null) {
    const c = parseCategories(b.categories);
    if (c == null) throw new BadRequest('"categories" must be {names: [...], updated_at}');
    stmts.push(categoriesStatement(db, c));
  }
  for (const t of TABLES) {
    const list = b[t];
    if (list == null) continue;
    if (!Array.isArray(list)) throw new BadRequest(`"${t}" must be an array`);
    const rows = list.map((r) => normalizeRow(t, r, now)).filter((r): r is Row => r != null);
    stmts.push(...upsertStatements(db, t, rows, 'sync'));
  }
  if (b.deleted != null) {
    if (!Array.isArray(b.deleted)) throw new BadRequest('"deleted" must be an array');
    const items: Tombstone[] = [];
    for (const d of b.deleted as Record<string, unknown>[]) {
      if (d == null || typeof d !== 'object') continue;
      const table = (d.table ?? d.table_name) as TableName;
      const at = Number(d.deleted_at ?? now);
      if (!TABLES.includes(table) || typeof d.id !== 'string' || d.id === '' || !Number.isFinite(at)) continue;
      items.push({ table, id: d.id, deleted_at: Math.round(at) });
    }
    stmts.push(...deleteStatements(db, items));
  }
  if (stmts.length === 0) return { seq: await currentSeq(db) };
  stmts.push(db.prepare(`SELECT value FROM meta WHERE key = 'seq'`));
  const res = await db.batch(stmts);
  const last = res[res.length - 1].results[0] as { value: number };
  return { seq: Number(last.value) };
}

/** GET /api/activity?after=N */
export async function activity(db: D1Database, url: URL) {
  const after = parseAfter(url);
  const limit = Math.min(Math.max(Number(url.searchParams.get('limit') ?? 1000) || 1000, 1), 5000);
  const { results } = await db
    .prepare(`SELECT seq, at, tool, summary FROM activity WHERE seq > ?1 ORDER BY seq LIMIT ?2`)
    .bind(after, limit)
    .all();
  return { items: results };
}
