/// Column definitions shared by sync and the MCP store. The server keeps
/// exactly these columns; anything else a client sends is ignored.

export type TableName = 'projects' | 'phases' | 'tasks' | 'ideas' | 'resources' | 'vault';
export const TABLES: TableName[] = ['projects', 'phases', 'tasks', 'ideas', 'resources', 'vault'];

type Kind = 'text' | 'int';

interface Column {
  name: string;
  kind: Kind;
  nullable: boolean;
  /** Default when the column is missing or has the wrong type. */
  def?: string | number | null;
  /** The app's name for this column, read when [name] is missing. */
  from?: string;
}

const text = (name: string, def = ''): Column => ({ name, kind: 'text', nullable: false, def });
const textN = (name: string): Column => ({ name, kind: 'text', nullable: true, def: null });
const int = (name: string, def = 0): Column => ({ name, kind: 'int', nullable: false, def });
const intN = (name: string): Column => ({ name, kind: 'int', nullable: true, def: null });
/** Timestamps whose default is "now" (filled in by [normalizeRow]). */
const time = (name: string): Column => ({ name, kind: 'int', nullable: false });

export const DEFAULT_COLOR = 0xff5b6cff;

/** Columns per table, without `seq` (the server assigns that). */
export const COLUMNS: Record<TableName, Column[]> = {
  projects: [
    text('id'),
    text('title'),
    text('description'),
    text('kind', 'personal'),
    text('status', 'active'),
    text('category'),
    int('color', DEFAULT_COLOR),
    int('sort_order'),
    textN('current_phase_id'),
    time('created_at'),
    time('updated_at'),
  ],
  phases: [
    text('id'),
    text('project_id'),
    text('title'),
    text('notes'),
    // Branch name; '' = main trunk. Missing from old clients = trunk.
    text('branch'),
    int('sort_order'),
    time('updated_at'),
  ],
  tasks: [
    text('id'),
    textN('phase_id'),
    textN('parent_id'),
    text('title'),
    int('done'),
    int('progress'),
    text('how_to'),
    text('how_done'),
    int('stuck'),
    text('stuck_note'),
    int('sort_order'),
    time('created_at'),
    intN('completed_at'),
    time('updated_at'),
    intN('due_at'),
    intN('remind_at'),
    // 1 = the reminder rings as an alarm.
    int('alarm'),
    int('priority'),
    int('time_spent_ms'),
    intN('timer_started_at'),
    intN('estimate_min'),
    textN('scheduled_date'),
    intN('scheduled_start'),
    intN('scheduled_minutes'),
  ],
  ideas: [
    text('id'),
    text('text'),
    text('category'),
    textN('project_id'),
    time('created_at'),
    time('updated_at'),
    { ...int('draft'), from: 'inbox' },
    { ...textN('file_name'), from: 'attach_name' },
    { ...textN('file_mime'), from: 'attach_mime' },
  ],
  resources: [
    text('id'),
    text('project_id'),
    text('kind', 'link'),
    text('title'),
    text('value'),
    text('notes'),
    textN('attach_mime'),
    // Pinned to this task; null = project-wide.
    textN('task_id'),
    time('created_at'),
    time('updated_at'),
  ],
  vault: [
    text('id'),
    textN('project_id'),
    text('title'),
    text('username'),
    text('secret'),
    text('url'),
    text('notes'),
    time('created_at'),
    time('updated_at'),
  ],
};

const ENUMS: Record<string, string[]> = {
  'projects.kind': ['personal', 'work'],
  'projects.status': ['active', 'paused', 'done', 'idea'],
  'resources.kind': ['link', 'address', 'file'],
};

export type Row = Record<string, string | number | null>;

function toInt(v: unknown): number | undefined {
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'number' && Number.isFinite(v)) return Math.round(v);
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) {
    return Math.round(Number(v));
  }
  return undefined;
}

/**
 * Turns an incoming (client) row into exactly the server's columns with
 * sensible defaults. Returns null when the row has no usable id.
 */
export function normalizeRow(table: TableName, raw: unknown, now: number): Row | null {
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const src = raw as Record<string, unknown>;
  if (typeof src.id !== 'string' || src.id === '') return null;
  const out: Row = {};
  for (const c of COLUMNS[table]) {
    const v = src[c.name] === undefined && c.from ? src[c.from] : src[c.name];
    if (c.kind === 'text') {
      if (typeof v === 'string') out[c.name] = v;
      else if (typeof v === 'number' && !c.nullable) out[c.name] = String(v);
      else out[c.name] = c.nullable ? null : (c.def as string);
    } else {
      const n = toInt(v);
      if (n !== undefined) out[c.name] = n;
      else if (c.def !== undefined) out[c.name] = c.def as number | null;
      else out[c.name] = -1; // timestamp placeholder, fixed below
    }
  }
  for (const [key, allowed] of Object.entries(ENUMS)) {
    const [t, col] = key.split('.');
    if (t === table && !allowed.includes(out[col] as string)) {
      out[col] = COLUMNS[table].find((c) => c.name === col)!.def as string;
    }
  }
  if (out.updated_at === -1) out.updated_at = now;
  if (out.created_at === -1) out.created_at = out.updated_at;
  // Secrets stay on the phone (encrypted); the server keeps titles only.
  if (table === 'vault') for (const c of VAULT_PRIVATE) out[c] = '';
  if (table === 'ideas') out.draft = out.draft ? 1 : 0;
  if (table === 'tasks') {
    for (const b of ['done', 'stuck']) out[b] = out[b] ? 1 : 0;
    out.progress = Math.max(0, Math.min(100, out.progress as number));
    out.priority = Math.max(0, Math.min(3, out.priority as number));
  }
  return out;
}

/** Vault columns that never leave the phone. */
export const VAULT_PRIVATE = ['username', 'secret', 'url', 'notes'];

export function columnNames(table: TableName): string[] {
  return COLUMNS[table].map((c) => c.name);
}
