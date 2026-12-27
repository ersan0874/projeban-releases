import { columnNames, type Row, type TableName, TABLES } from './schema';

/// Write helpers. Rows are passed to SQLite as one JSON array per statement
/// (via json_each) so a sync push of hundreds of rows is still only a handful
/// of D1 statements. Each statement list is meant to run inside one
/// `db.batch()` (a transaction), which keeps the seq counter consistent:
/// rows get `meta.seq + index + 1`, then the counter is advanced by the
/// array length (unused numbers just leave gaps).

const SEQ = `(SELECT value FROM meta WHERE key = 'seq')`;
const MAX_CHUNK_BYTES = 800_000;

function chunks<T>(items: T[]): string[] {
  const out: string[] = [];
  let cur: T[] = [];
  let size = 2;
  for (const it of items) {
    const s = JSON.stringify(it).length + 1;
    if (cur.length > 0 && size + s > MAX_CHUNK_BYTES) {
      out.push(JSON.stringify(cur));
      cur = [];
      size = 2;
    }
    cur.push(it);
    size += s;
  }
  if (cur.length > 0) out.push(JSON.stringify(cur));
  return out;
}

const bump = (db: D1Database, json: string) =>
  db.prepare(`UPDATE meta SET value = value + json_array_length(?1) WHERE key = 'seq'`).bind(json);

/**
 * Upserts [rows] (already normalized) into [table].
 * - `sync`: last-write-wins. A row is applied only if it is new or its
 *   updated_at >= the stored one, and never if a tombstone newer than its
 *   updated_at exists. A tombstone older than (or equal to) the applied
 *   row's updated_at is dropped (the row was resurrected).
 * - `force`: always written (MCP writes, stamped with Date.now()).
 */
export function upsertStatements(
  db: D1Database,
  table: TableName,
  rows: Row[],
  mode: 'sync' | 'force',
): D1PreparedStatement[] {
  if (rows.length === 0) return [];
  const cols = columnNames(table);
  const select = cols.map((c) => `json_extract(j.value, '$.${c}')`).join(', ');
  const set = [...cols.filter((c) => c !== 'id'), 'seq'].map((c) => `${c} = excluded.${c}`).join(', ');
  const sql =
    mode === 'sync'
      ? `INSERT INTO ${table} (${cols.join(', ')}, seq)
         SELECT ${select}, ${SEQ} + j.key + 1 FROM json_each(?1) AS j
         WHERE NOT EXISTS (
           SELECT 1 FROM deleted d WHERE d.table_name = '${table}'
             AND d.id = json_extract(j.value, '$.id')
             AND d.deleted_at > json_extract(j.value, '$.updated_at'))
         ON CONFLICT(id) DO UPDATE SET ${set}
         WHERE excluded.updated_at >= ${table}.updated_at`
      : `INSERT INTO ${table} (${cols.join(', ')}, seq)
         SELECT ${select}, ${SEQ} + j.key + 1 FROM json_each(?1) AS j WHERE true
         ON CONFLICT(id) DO UPDATE SET ${set}`;
  const out: D1PreparedStatement[] = [];
  for (const json of chunks(rows)) {
    out.push(db.prepare(sql).bind(json), bump(db, json));
    if (mode === 'sync') {
      out.push(
        db
          .prepare(
            `DELETE FROM deleted WHERE table_name = '${table}'
             AND id IN (SELECT json_extract(value, '$.id') FROM json_each(?1))
             AND deleted_at <= (SELECT t.updated_at FROM ${table} t WHERE t.id = deleted.id)`,
          )
          .bind(json),
      );
    }
  }
  return out;
}

export interface Tombstone {
  table: TableName;
  id: string;
  deleted_at: number;
}

/**
 * Applies deletions: the row is removed when deleted_at >= its updated_at
 * (or it does not exist), and then the tombstone is stored with a new seq.
 * A deletion older than the stored row loses and leaves no tombstone.
 */
export function deleteStatements(db: D1Database, items: Tombstone[]): D1PreparedStatement[] {
  const out: D1PreparedStatement[] = [];
  for (const table of TABLES) {
    const mine = items.filter((d) => d.table === table).map((d) => ({ id: d.id, deleted_at: d.deleted_at }));
    for (const json of chunks(mine)) {
      out.push(
        db
          .prepare(
            `INSERT INTO deleted (table_name, id, deleted_at, seq)
             SELECT '${table}', json_extract(j.value, '$.id'), json_extract(j.value, '$.deleted_at'), ${SEQ} + j.key + 1
             FROM json_each(?1) AS j
             WHERE NOT EXISTS (
               SELECT 1 FROM ${table} t WHERE t.id = json_extract(j.value, '$.id')
                 AND t.updated_at > json_extract(j.value, '$.deleted_at'))
             ON CONFLICT(table_name, id) DO UPDATE SET
               deleted_at = max(deleted.deleted_at, excluded.deleted_at), seq = excluded.seq`,
          )
          .bind(json),
        bump(db, json),
        db
          .prepare(
            `DELETE FROM ${table} WHERE EXISTS (
               SELECT 1 FROM json_each(?1) AS j
               WHERE json_extract(j.value, '$.id') = ${table}.id
                 AND json_extract(j.value, '$.deleted_at') >= ${table}.updated_at)`,
          )
          .bind(json),
      );
    }
  }
  return out;
}

export function activityStatements(db: D1Database, at: number, tool: string, summary: string): D1PreparedStatement[] {
  return [
    db.prepare(`INSERT INTO activity (seq, at, tool, summary) VALUES (${SEQ} + 1, ?1, ?2, ?3)`).bind(at, tool, summary),
    db.prepare(`UPDATE meta SET value = value + 1 WHERE key = 'seq'`),
  ];
}

export async function currentSeq(db: D1Database): Promise<number> {
  const r = await db.prepare(`SELECT value FROM meta WHERE key = 'seq'`).first<{ value: number }>();
  return Number(r?.value ?? 0);
}
