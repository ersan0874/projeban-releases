import { type Idea, type Phase, type Project, type Resource, type ResourceKind, Store, type Task, type VaultEntry } from './store';
import { BRANCH_PRESETS, DEFAULT_STAGES } from './categories';
import * as ig from './instagram';
import { postInput, ruleInput } from './ig-api';
import * as auto from './instagram-auto';
import * as page from './instagram-page';
import { insertRequest, requestAndWait, VAULT_FIELDS } from './vault';
import { addDays, jalali, weekdayFa } from './time';
import { hhmm, isValidDate, localDate, localTime, DUE_HOUR, DUE_MINUTE, parseDue, parseHhMm, today } from './time';

/// MCP (Model Context Protocol) JSON-RPC handler. Mirrors
/// lib/mcp/mcp_handler.dart: same tools, arguments and output shapes, plus
/// due dates / priority / estimates and day planning (get_day,
/// schedule_task, unschedule_task), the drafts inbox, each project's links /
/// addresses / files, managed categories, stages and branches, and the
/// password vault. Deleting is limited to stages and categories (a deleted
/// category leaves its projects uncategorized). Passwords can be added
/// freely; reading, changing or deleting one waits for approval on the
/// phone (see vault.ts).

export const PROTOCOL_VERSION = '2025-06-18';
const SUPPORTED_VERSIONS = new Set(['2025-06-18', '2025-03-26', '2024-11-05']);

export class ToolError extends Error {}
class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

type Args = Record<string, unknown>;
type Json = Record<string, unknown>;

interface Ctx {
  store: Store;
  db: D1Database;
  /** For instagram_* tools: the Instagram time zone of this call. */
  tz: string;
  /** The server's own time zone (env TIMEZONE). */
  serverTz: string;
  /** This server's origin, for links back to it. */
  origin: string;
  /** What the app shares beyond projects/tasks/ideas. */
  shared: { vault: boolean };
  /** Records the activity summary; a tool that calls this writes data. */
  log(summary: string): void;
}

interface Tool {
  name: string;
  description: string;
  properties: Json;
  required?: string[];
  run(a: Args, ctx: Ctx): Json | Promise<Json>;
}

const PRIORITIES = ['none', 'low', 'medium', 'high'];

const str = (description: string) => ({ type: 'string', description });
const enumOf = (values: string[], description: string) => ({ type: 'string', enum: values, description });

// ------------------------------------------------------------------ helpers

function reqStr(a: Args, key: string): string {
  const v = a[key];
  if (typeof v !== 'string' || v.trim() === '') throw new ToolError(`"${key}" is required`);
  return v.trim();
}

function optStr(a: Args, key: string): string | undefined {
  const v = a[key];
  if (v == null) return undefined;
  if (typeof v !== 'string') throw new ToolError(`"${key}" must be a string`);
  return v;
}

function optBool(a: Args, key: string): boolean | undefined {
  const v = a[key];
  if (v == null) return undefined;
  if (typeof v !== 'boolean') throw new ToolError(`"${key}" must be true or false`);
  return v;
}

function optEnum(a: Args, key: string, values: string[]): string | undefined {
  const v = a[key];
  if (v == null) return undefined;
  if (typeof v !== 'string' || !values.includes(v)) {
    throw new ToolError(`"${key}" must be one of: ${values.join(', ')}`);
  }
  return v;
}

function optInt(a: Args, key: string, min: number, max: number): number | null | undefined {
  const v = a[key];
  if (v === undefined) return undefined;
  if (v === null) return null;
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isFinite(n)) throw new ToolError(`"${key}" must be a number`);
  const r = Math.round(n);
  if (r < min || r > max) throw new ToolError(`"${key}" must be between ${min} and ${max}`);
  return r;
}

function getProject(s: Store, a: Args): Project {
  const p = s.project(reqStr(a, 'project_id'));
  if (!p) throw new ToolError(`No project with id ${a.project_id}`);
  return p;
}

function getTask(s: Store, a: Args): Task {
  const t = s.task(reqStr(a, 'task_id'));
  if (!t) throw new ToolError(`No task with id ${a.task_id}`);
  return t;
}

function projectSummary(s: Store, p: Project): Json {
  return {
    id: p.id,
    title: p.title,
    kind: p.kind,
    status: p.status,
    category: p.category,
    progress: Math.round(s.projectProgress(p.id)),
    current_phase: s.currentPhase(p.id)?.title ?? null,
    open_tasks: s.openTaskCount(p.id),
  };
}

function taskJson(s: Store, t: Task, tz: string, depth = 0): Json {
  const subs = depth > 50 ? [] : s.subtasksOf(t.id);
  const out: Json = {
    id: t.id,
    title: t.title,
    done: !!t.done,
    progress: Math.round(s.taskProgress(t)),
  };
  if (t.how_to) out.how_to = t.how_to;
  if (t.how_done) out.how_done = t.how_done;
  if (t.stuck) out.stuck = true;
  if (t.stuck_note) out.stuck_note = t.stuck_note;
  if (t.priority > 0) out.priority = PRIORITIES[t.priority];
  if (t.due_at != null) {
    out.due_date = localDate(t.due_at, tz);
    const time = localTime(t.due_at, tz);
    if (time !== hhmm(DUE_HOUR * 60 + DUE_MINUTE)) out.due_time = time;
  }
  if (t.estimate_min != null) out.estimate_minutes = t.estimate_min;
  if (t.remind_at != null) out.remind_at = `${localDate(t.remind_at, tz)}T${localTime(t.remind_at, tz)}`;
  if (t.alarm) out.alarm = true;
  const pins = s.pinsOf(t.id);
  if (pins.length > 0) out.pinned = pins.map((r) => pinJson(r));
  if (t.scheduled_date != null) {
    out.scheduled = {
      date: t.scheduled_date,
      start: t.scheduled_start == null ? null : hhmm(t.scheduled_start),
      minutes: t.scheduled_minutes,
    };
  }
  if (t.time_spent_ms > 0) out.time_spent_minutes = Math.round(t.time_spent_ms / 60000);
  if (subs.length > 0) out.subtasks = subs.map((x) => taskJson(s, x, tz, depth + 1));
  return out;
}

const LINK_RE = /https?:\/\/[^\s]+/i;

function ideaJson(i: Idea): Json {
  const out: Json = { id: i.id, text: i.text };
  if (i.category) out.category = i.category;
  if (i.project_id != null) out.project_id = i.project_id;
  if (i.draft) out.draft = true;
  const link = LINK_RE.exec(i.text)?.[0];
  if (link) out.link = link;
  if (i.file_name || i.file_mime) {
    // The file itself stays on the phone.
    out.file = { name: i.file_name, type: i.file_mime, on_phone_only: true };
  }
  out.created_at = new Date(i.created_at).toISOString();
  return out;
}

function getIdea(s: Store, a: Args, key = 'idea_id'): Idea {
  const i = s.idea(reqStr(a, key));
  if (!i) throw new ToolError(`No idea or draft with id ${a[key]}`);
  return i;
}

function getPhase(s: Store, a: Args): Phase {
  const ph = s.phase(reqStr(a, 'phase_id'));
  if (!ph) throw new ToolError(`No phase with id ${a.phase_id}`);
  return ph;
}

/** A link / address / file pinned to a task, short form. */
function pinJson(r: Resource): Json {
  const out: Json = { id: r.id, kind: r.kind, title: r.title };
  if (r.value) out.value = r.value;
  if (r.notes) out.notes = r.notes;
  if (r.kind === 'file') out.file = { type: r.attach_mime, on_phone_only: true };
  return out;
}

function resourceJson(s: Store, r: Resource): Json {
  const out: Json = { id: r.id, kind: r.kind, title: r.title };
  if (r.value) out.value = r.value;
  if (r.notes) out.notes = r.notes;
  if (r.kind === 'file') out.file = { type: r.attach_mime, on_phone_only: true };
  out.project_id = r.project_id;
  out.project = s.project(r.project_id)?.title ?? null;
  if (r.task_id != null) {
    out.task_id = r.task_id;
    out.task = s.task(r.task_id)?.title ?? null;
  }
  out.created_at = new Date(r.created_at).toISOString();
  return out;
}

/** A vault entry as the server knows it: title and project only. */
function vaultJson(s: Store, v: VaultEntry): Json {
  return {
    id: v.id,
    title: v.title,
    project_id: v.project_id,
    project: v.project_id == null ? null : (s.project(v.project_id)?.title ?? null),
  };
}

const PENDING_NOTE =
  'Waiting for the user to approve this on their phone. Ask them to open ' +
  'Projeban and tap approve, then call this tool again with the same ' +
  'arguments. The request stays open for 10 minutes.';

const DENIED = 'The user declined this request on their phone.';

/** Fields of a vault entry given to save_password, as stored in a request. */
function vaultFields(s: Store, a: Args): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const f of VAULT_FIELDS) {
    if (f === 'project_id') {
      const pid = optProjectId(s, a);
      if (pid !== undefined) out.project_id = pid;
    } else {
      const v = optStr(a, f);
      if (v != null) out[f] = f === 'title' ? v.trim() : v;
    }
  }
  return out;
}

function getVaultEntry(s: Store, a: Args): VaultEntry {
  const v = s.vaultEntry(reqStr(a, 'password_id'));
  if (!v) throw new ToolError(`No vault entry with id ${a.password_id}`);
  return v;
}

function optProjectId(s: Store, a: Args): string | null | undefined {
  const v = a.project_id;
  if (v === undefined) return undefined;
  if (v === null || v === '') return null;
  if (typeof v !== 'string' || !s.project(v)) throw new ToolError(`No project with id ${String(v)}`);
  return v;
}

const VAULT_OFF =
  'The password vault is not shared with this server. In the Projeban app: ' +
  'Settings › Sync/MCP › turn on "Passwords for AI (MCP)". (Adding a new ' +
  'password with save_password works without it.)';

/** Flat task line for day planning, with where it belongs. */
/** 0xAARRGGBB to '#RRGGBB'. */
/** Stage created for calendar items when a project has none (same as the app). */
const CALENDAR_PHASE = 'برنامه‌ها';

function colorHex(c: number): string {
  return '#' + ((c >>> 0) & 0xffffff).toString(16).padStart(6, '0');
}

function dayItem(s: Store, t: Task, tz: string): Json {
  const project = s.projectOfTask(t);
  const phase = s.phaseOfTask(t);
  const parent = t.parent_id ? s.task(t.parent_id) : undefined;
  const out: Json = {
    id: t.id,
    title: t.title,
    done: !!t.done,
    progress: Math.round(s.taskProgress(t)),
    priority: PRIORITIES[t.priority] ?? 'none',
    project: project?.title ?? null,
    project_id: project?.id ?? null,
    phase: phase?.title ?? null,
  };
  if (project) out.project_color = colorHex(project.color);
  if (parent) out.parent_task = parent.title;
  if (t.remind_at != null) out.remind_at = `${localDate(t.remind_at, tz)}T${localTime(t.remind_at, tz)}`;
  if (t.alarm) out.alarm = true;
  const pins = s.pinsOf(t.id).length;
  if (pins > 0) out.pinned_count = pins;
  if (t.scheduled_date != null) {
    out.date = t.scheduled_date;
    out.start = t.scheduled_start == null ? null : hhmm(t.scheduled_start);
    out.minutes = t.scheduled_minutes;
    if (t.scheduled_start != null && t.scheduled_minutes != null) {
      out.end = hhmm(t.scheduled_start + t.scheduled_minutes);
    }
  }
  if (t.due_at != null) out.due_date = localDate(t.due_at, tz);
  if (t.estimate_min != null) out.estimate_minutes = t.estimate_min;
  if (t.stuck) out.stuck = true;
  return out;
}

/** Applies due_date / priority / estimate_minutes (shared by add/update). */
function applyPlanningArgs(t: Task, a: Args, tz: string) {
  if (a.due_date !== undefined) {
    if (a.due_date === null || a.due_date === '') t.due_at = null;
    else {
      if (typeof a.due_date !== 'string') throw new ToolError('"due_date" must be a string');
      const due = parseDue(a.due_date, tz);
      if (due == null) throw new ToolError('"due_date" must be YYYY-MM-DD or an ISO date-time');
      t.due_at = due;
    }
  }
  const pr = optEnum(a, 'priority', PRIORITIES);
  if (pr !== undefined) t.priority = PRIORITIES.indexOf(pr);
  const est = optInt(a, 'estimate_minutes', 1, 100000);
  if (est !== undefined) t.estimate_min = est;
}

const planningProps = {
  due_date: str("Due date 'YYYY-MM-DD' (end of that day) or ISO date-time; null clears"),
  priority: enumOf(PRIORITIES, 'Priority'),
  estimate_minutes: { type: 'integer', minimum: 1, description: 'Estimated minutes of work' },
};

/** Tasks scheduled on [date] whose times overlap, as pairs of titles. */
function conflictsOn(s: Store, date: string): Json[] {
  const timed = [...s.tasks.values()]
    .filter((t) => t.scheduled_date === date && t.scheduled_start != null && !t.done)
    .sort((x, y) => x.scheduled_start! - y.scheduled_start!);
  const out: Json[] = [];
  for (let i = 0; i < timed.length; i++) {
    const a = timed[i];
    const aEnd = a.scheduled_start! + (a.scheduled_minutes ?? 0);
    for (let j = i + 1; j < timed.length && timed[j].scheduled_start! < aEnd; j++) {
      const b = timed[j];
      out.push({ date, start: hhmm(b.scheduled_start!), tasks: [a.title, b.title], task_ids: [a.id, b.id] });
    }
  }
  return out;
}

/** Free gaps of at least 15 minutes between [from] and [to] (minutes) on a day. */
function freeSlots(s: Store, date: string, from: number, to: number): Json[] {
  const busy = [...s.tasks.values()]
    .filter((t) => t.scheduled_date === date && t.scheduled_start != null)
    .map((t) => [t.scheduled_start!, t.scheduled_start! + (t.scheduled_minutes ?? 30)] as const)
    .sort((x, y) => x[0] - y[0]);
  const out: Json[] = [];
  let cur = from;
  for (const [st, en] of busy) {
    if (st - cur >= 15 && st > cur) out.push({ start: hhmm(cur), end: hhmm(Math.min(st, to)), minutes: Math.min(st, to) - cur });
    cur = Math.max(cur, en);
    if (cur >= to) break;
  }
  if (to - cur >= 15) out.push({ start: hhmm(cur), end: hhmm(to), minutes: to - cur });
  return out.filter((x) => (x.minutes as number) >= 15);
}

/** Validates and applies one {task_id, date, start?, minutes?}. */
function scheduleOne(s: Store, a: Args, tz: string): Task {
  const t = getTask(s, a);
  const date = reqStr(a, 'date');
  if (!isValidDate(date)) throw new ToolError('"date" must be YYYY-MM-DD');
  let start: number | null = null;
  if (a.start != null && a.start !== '') {
    start = parseHhMm(a.start);
    if (start == null) throw new ToolError('"start" must be HH:MM (24-hour)');
  }
  const minutes = optInt(a, 'minutes', 1, 1440);
  t.scheduled_date = date;
  t.scheduled_start = start;
  t.scheduled_minutes = minutes ?? t.estimate_min ?? null;
  applyAlarmArgs(t, a, tz);
  s.saveTask(t);
  return t;
}

const alarmProps = {
  alarm: {
    type: 'boolean',
    description:
      'true: ring a loud alarm on the phone at the start time (minus remind_before_minutes); false: turn the alarm off',
  },
  remind_before_minutes: { type: 'integer', minimum: 0, maximum: 10080, description: 'With alarm: ring this many minutes before the start (default 0)' },
};

/** alarm / remind_before_minutes on a scheduled task: sets remind_at from its start. */
function applyAlarmArgs(t: Task, a: Args, tz: string) {
  const alarm = optBool(a, 'alarm');
  if (alarm == null) return;
  if (!alarm) {
    t.alarm = 0;
    return;
  }
  if (t.scheduled_date == null) throw new ToolError('An alarm needs a date (schedule the task, or use update_task with remind_at)');
  const before = optInt(a, 'remind_before_minutes', 0, 10080) ?? 0;
  const start = t.scheduled_start ?? 9 * 60;
  const at = parseDue(`${t.scheduled_date}T${hhmm(start)}`, tz);
  if (at == null) throw new ToolError('Could not work out the alarm time');
  t.remind_at = at - before * 60000;
  t.alarm = 1;
}

// -------------------------------------------------------------------- tools

const TOOLS: Tool[] = [
  {
    name: 'list_projects',
    description:
      'List projects with progress (0-100), current phase and open task ' +
      'count. kind: "personal" (default dashboard) or "work" (job tab); ' +
      'omit for both.',
    properties: { kind: enumOf(['personal', 'work'], 'Filter by tab') },
    run(a, { store }) {
      const kind = optEnum(a, 'kind', ['personal', 'work']);
      const list = kind == null ? store.allProjects : store.projectsOf(kind);
      return { projects: list.map((p) => projectSummary(store, p)) };
    },
  },
  {
    name: 'get_project',
    description:
      'Full project: phases (with progress), their tasks and subtasks ' +
      '(with done, progress, notes, stuck), linked ideas, and the project\'s ' +
      'links, addresses, files and passwords (titles only; get_password ' +
      'for the secret).',
    properties: { project_id: str('Project id') },
    required: ['project_id'],
    run(a, { store, tz }) {
      const p = getProject(store, a);
      return {
        ...projectSummary(store, p),
        description: p.description,
        phases: store.phasesOf(p.id).map((ph) => ({
          id: ph.id,
          title: ph.title,
          notes: ph.notes,
          branch: ph.branch ?? '',
          progress: Math.round(store.phaseProgress(ph.id)),
          tasks: store.tasksOfPhase(ph.id).map((t) => taskJson(store, t, tz)),
        })),
        ideas: store.ideasOf(p.id).map(ideaJson),
        links: store.resourcesOf(p.id, 'link').map((r) => resourceJson(store, r)),
        addresses: store.resourcesOf(p.id, 'address').map((r) => resourceJson(store, r)),
        files: store.resourcesOf(p.id, 'file').map((r) => resourceJson(store, r)),
        passwords: store.vaultOf(p.id).map((v) => vaultJson(store, v)),
      };
    },
  },
  {
    name: 'create_project',
    description:
      'Create a project, optionally with phases (stages) and tasks in one ' +
      'go. phases: list of {title, branch?, tasks?: [string]}. ' +
      'default_stages: start with ' + DEFAULT_STAGES.join(' → ') + ' (before any phases given).',
    properties: {
      default_stages: { type: 'boolean', description: 'Start with the default stage template' },
      title: str('Project name'),
      kind: enumOf(['personal', 'work'], 'Tab; default personal'),
      description: str('Notes about the project'),
      category: str('Category, e.g. زیرساخت، تجاری، شخصی'),
      status: enumOf(['active', 'paused', 'done', 'idea'], 'Default active'),
      phases: {
        type: 'array',
        description: 'Phases in order',
        items: {
          type: 'object',
          properties: {
            title: { type: 'string' },
            branch: { type: 'string' },
            tasks: { type: 'array', items: { type: 'string' } },
          },
          required: ['title'],
        },
      },
    },
    required: ['title'],
    run(a, { store, log }) {
      const title = reqStr(a, 'title');
      const kind = optEnum(a, 'kind', ['personal', 'work']);
      const status = optEnum(a, 'status', ['active', 'paused', 'done', 'idea']);
      const phases = a.phases ?? [];
      if (!Array.isArray(phases)) throw new ToolError('"phases" must be an array');
      const parsed = phases.map((raw, i) => {
        const m = (typeof raw === 'string' ? { title: raw } : raw) as Args;
        if (m == null || typeof m !== 'object') throw new ToolError(`phases[${i}] must be an object`);
        const ptitle = typeof m.title === 'string' ? m.title.trim() : '';
        if (!ptitle) throw new ToolError(`phases[${i}].title is required`);
        const tasks = (m.tasks ?? []) as unknown[];
        if (!Array.isArray(tasks)) throw new ToolError(`phases[${i}].tasks must be an array`);
        const branch = typeof m.branch === 'string' ? m.branch.trim() : '';
        return { title: ptitle, branch, tasks: tasks.map((t) => String(t)).filter((t) => t.trim() !== '') };
      });
      const p = store.addProject({
        title,
        kind,
        status,
        description: optStr(a, 'description') ?? '',
        category: optStr(a, 'category') ?? '',
      });
      if (optBool(a, 'default_stages')) for (const t of DEFAULT_STAGES) store.addPhase(p.id, t);
      for (const ph of parsed) {
        const phase = store.addPhase(p.id, ph.title, ph.branch);
        for (const t of ph.tasks) store.addTask(t.trim(), { phaseId: phase.id });
      }
      log(p.title);
      return { created: true, ...projectSummary(store, p) };
    },
  },
  {
    name: 'update_project',
    description:
      "Change a project's title, description, category, status, tab (kind) " +
      'or current phase (current_phase_id; null = automatic).',
    properties: {
      project_id: str('Project id'),
      title: str('New name'),
      description: str('New notes'),
      category: str('New label'),
      status: enumOf(['active', 'paused', 'done', 'idea'], 'New status'),
      kind: enumOf(['personal', 'work'], 'Move to this tab'),
      current_phase_id: str('Phase to mark as current; null for automatic'),
    },
    required: ['project_id'],
    run(a, { store, log }) {
      const p = getProject(store, a);
      const title = optStr(a, 'title');
      const description = optStr(a, 'description');
      const category = optStr(a, 'category');
      const status = optEnum(a, 'status', ['active', 'paused', 'done', 'idea']);
      const kind = optEnum(a, 'kind', ['personal', 'work']);
      if (a.current_phase_id !== undefined) {
        const cp = a.current_phase_id;
        if (cp === null || cp === '') p.current_phase_id = null;
        else {
          const ph = typeof cp === 'string' ? store.phase(cp) : undefined;
          if (!ph || ph.project_id !== p.id) throw new ToolError(`No phase with id ${String(cp)} in this project`);
          p.current_phase_id = ph.id;
        }
      }
      if (title != null) p.title = title;
      if (description != null) p.description = description;
      if (category != null) p.category = category;
      if (status != null) p.status = status;
      if (kind != null) p.kind = kind;
      store.saveProject(p);
      log(p.title);
      return projectSummary(store, p);
    },
  },
  {
    name: 'add_phase',
    description: 'Add a phase (stage) at the end of a project, optionally in a branch and with tasks. Empty branch = main trunk.',
    properties: {
      project_id: str('Project id'),
      title: str('Phase name'),
      branch: str('Branch name; empty = main trunk'),
      tasks: { type: 'array', items: { type: 'string' }, description: 'Task titles' },
    },
    required: ['project_id', 'title'],
    run(a, { store, log }) {
      const p = getProject(store, a);
      const title = reqStr(a, 'title');
      const tasks = (a.tasks ?? []) as unknown[];
      if (!Array.isArray(tasks)) throw new ToolError('"tasks" must be an array');
      const ph = store.addPhase(p.id, title, optStr(a, 'branch') ?? '');
      for (const t of tasks) if (String(t).trim()) store.addTask(String(t).trim(), { phaseId: ph.id });
      log(`${p.title} › ${ph.title}`);
      return { id: ph.id, title: ph.title, branch: ph.branch, project_id: p.id };
    },
  },
  {
    name: 'add_task',
    description:
      'Add a task. Give phase_id for a project task, parent_task_id for a ' +
      'subtask, or neither for a standalone task (Tasks tab). Optional due ' +
      'date, priority and time estimate.',
    properties: {
      title: str('Task title'),
      phase_id: str('Phase to add to'),
      parent_task_id: str('Parent task, to add a subtask'),
      how_to: str('Notes on how to do it'),
      ...planningProps,
    },
    required: ['title'],
    run(a, { store, tz, log }) {
      const title = reqStr(a, 'title');
      const phaseId = optStr(a, 'phase_id') || null;
      const parentId = optStr(a, 'parent_task_id') || null;
      if (phaseId != null && !store.phase(phaseId)) throw new ToolError(`No phase with id ${phaseId}`);
      if (parentId != null && !store.task(parentId)) throw new ToolError(`No task with id ${parentId}`);
      const howTo = optStr(a, 'how_to');
      // Validate planning args before creating anything.
      applyPlanningArgs({ ...({} as Task) }, a, tz);
      const t = store.addTask(title, { phaseId, parentId });
      if (howTo != null) t.how_to = howTo;
      applyPlanningArgs(t, a, tz);
      store.saveTask(t);
      log(t.title);
      return taskJson(store, t, tz);
    },
  },
  {
    name: 'update_task',
    description:
      'Update a task: done, progress (0-100, for tasks without subtasks), ' +
      'title, how_to, how_done (what was done), stuck and stuck_note; also ' +
      'due_date, priority, estimate_minutes, remind_at (a phone ' +
      'notification) and alarm (make that reminder ring as an alarm).',
    properties: {
      task_id: str('Task id'),
      remind_at: str("Reminder 'YYYY-MM-DDTHH:MM' (user's time zone); null clears"),
      alarm: { type: 'boolean', description: 'true: the reminder rings as a loud alarm instead of a notification' },
      done: { type: 'boolean' },
      progress: { type: 'integer', minimum: 0, maximum: 100 },
      title: str('New title'),
      how_to: str('How to do it'),
      how_done: str('How it was done'),
      stuck: { type: 'boolean' },
      stuck_note: str('Where it is stuck'),
      ...planningProps,
    },
    required: ['task_id'],
    run(a, { store, tz, log }) {
      const t = getTask(store, a);
      const title = optStr(a, 'title');
      const howTo = optStr(a, 'how_to');
      const howDone = optStr(a, 'how_done');
      const stuck = optBool(a, 'stuck');
      const stuckNote = optStr(a, 'stuck_note');
      const progress = optInt(a, 'progress', 0, 100);
      const done = optBool(a, 'done');
      applyPlanningArgs({ ...t }, a, tz); // validate first
      let remind: number | null | undefined;
      if (a.remind_at === null || a.remind_at === '') remind = null;
      else if (a.remind_at !== undefined) {
        remind = typeof a.remind_at === 'string' && a.remind_at.includes('T') ? parseDue(a.remind_at, tz) : null;
        if (remind == null) throw new ToolError('"remind_at" must be YYYY-MM-DDTHH:MM');
      }
      if (remind !== undefined) t.remind_at = remind;
      const alarm = optBool(a, 'alarm');
      if (alarm != null) t.alarm = alarm ? 1 : 0;
      if (title != null) t.title = title;
      if (howTo != null) t.how_to = howTo;
      if (howDone != null) t.how_done = howDone;
      if (stuck != null) t.stuck = stuck ? 1 : 0;
      if (stuckNote != null) t.stuck_note = stuckNote;
      applyPlanningArgs(t, a, tz);
      store.saveTask(t);
      if (progress != null) store.setProgress(t, progress);
      if (done != null) store.setDone(t, done);
      log(t.title);
      return taskJson(store, t, tz);
    },
  },
  {
    name: 'list_tasks',
    description: 'Standalone tasks (Tasks tab) and all tasks flagged as stuck.',
    properties: {},
    run(_a, { store, tz }) {
      return {
        standalone: store.standaloneTasks.map((t) => taskJson(store, t, tz)),
        stuck: store.stuckTasks.map((t) => ({
          ...taskJson(store, t, tz),
          project: store.projectOfTask(t)?.title ?? null,
        })),
      };
    },
  },
  {
    name: 'add_idea',
    description: 'Save an idea or thought, optionally with a category and a project.',
    properties: {
      text: str('The idea'),
      category: str('e.g. ایده ویدیو'),
      project_id: str('Link to this project'),
    },
    required: ['text'],
    run(a, { store, log }) {
      const projectId = optStr(a, 'project_id') || null;
      if (projectId != null && !store.project(projectId)) throw new ToolError(`No project with id ${projectId}`);
      const i = store.addIdea(reqStr(a, 'text'), { category: optStr(a, 'category') ?? '', projectId });
      log(i.text);
      return ideaJson(i);
    },
  },
  {
    name: 'list_ideas',
    description: 'All saved ideas, newest first (drafts are in list_drafts).',
    properties: {},
    run(_a, { store }) {
      return { ideas: store.ideasNewestFirst.map(ideaJson) };
    },
  },
  {
    name: 'get_day',
    description:
      "Plan a day. Returns tasks scheduled on that date (by start time), " +
      'open tasks due on or before it that are not scheduled that day ' +
      '(overdue first), open high-priority tasks, and other open tasks of ' +
      'active projects (most important first, up to 40). Use schedule_task to ' +
      "place tasks. date: 'YYYY-MM-DD' in the user's time zone; default today.",
    properties: { date: str("'YYYY-MM-DD'; default today") },
    run(a, { store, tz }) {
      const date = optStr(a, 'date') ?? today(tz);
      if (!isValidDate(date)) throw new ToolError('"date" must be YYYY-MM-DD');
      const all = [...store.tasks.values()];
      const scheduled = all
        .filter((t) => t.scheduled_date === date)
        .sort((x, y) => (x.scheduled_start ?? 1e9) - (y.scheduled_start ?? 1e9) || x.sort_order - y.sort_order);
      const onDay = new Set(scheduled.map((t) => t.id));
      const due = all
        .filter((t) => !t.done && !onDay.has(t.id) && t.due_at != null && localDate(t.due_at, tz) <= date)
        .sort((x, y) => x.due_at! - y.due_at! || y.priority - x.priority);
      const listed = new Set([...onDay, ...due.map((t) => t.id)]);
      const high = all
        .filter((t) => !t.done && t.priority === 3 && !listed.has(t.id))
        .sort((x, y) => (x.due_at ?? Infinity) - (y.due_at ?? Infinity) || x.created_at - y.created_at);
      const listed2 = new Set([...listed, ...high.map((t) => t.id)]);
      const open = all
        .filter((t) => {
          if (t.done || listed2.has(t.id) || store.subtasksOf(t.id).length > 0) return false;
          const p = store.projectOfTask(t);
          return p == null || p.status === 'active';
        })
        .sort((x, y) => y.priority - x.priority || (x.due_at ?? 1e15) - (y.due_at ?? 1e15) || x.sort_order - y.sort_order)
        .slice(0, 40);
      return {
        date,
        today: today(tz),
        timezone: tz,
        scheduled: scheduled.map((t) => dayItem(store, t, tz)),
        scheduled_minutes: scheduled.reduce((n, t) => n + (t.scheduled_minutes ?? 0), 0),
        due: due.map((t) => dayItem(store, t, tz)),
        high_priority: high.map((t) => dayItem(store, t, tz)),
        other_open: open.map((t) => dayItem(store, t, tz)),
      };
    },
  },
  {
    name: 'schedule_task',
    description:
      "Put a task on the calendar: date 'YYYY-MM-DD', start 'HH:MM' (24h, " +
      "user's time zone; omit for any time that day) and minutes (default: " +
      'its estimate).',
    properties: {
      task_id: str('Task id'),
      date: str("'YYYY-MM-DD'"),
      start: str("'HH:MM' 24-hour"),
      minutes: { type: 'integer', minimum: 1, maximum: 1440, description: 'Duration' },
      ...alarmProps,
    },
    required: ['task_id', 'date'],
    run(a, { store, tz, log }) {
      const t = scheduleOne(store, a, tz);
      const date = t.scheduled_date!;
      log(`${t.title} → ${date}${t.scheduled_start == null ? '' : ' ' + hhmm(t.scheduled_start)}`);
      const conflicts = conflictsOn(store, date).filter((c) => (c.task_ids as string[]).includes(t.id));
      return { ...dayItem(store, t, tz), ...(conflicts.length > 0 ? { conflicts } : {}) };
    },
  },
  {
    name: 'schedule_tasks',
    description:
      'Plan several tasks at once (a day or a week): items of {task_id, ' +
      "date 'YYYY-MM-DD', start? 'HH:MM', minutes?}. Returns the plan and " +
      'any overlapping times. Use get_calendar first to see free time.',
    properties: {
      items: {
        type: 'array',
        description: 'Tasks to put on the calendar',
        items: {
          type: 'object',
          properties: {
            task_id: { type: 'string' },
            date: { type: 'string' },
            start: { type: 'string' },
            minutes: { type: 'integer', minimum: 1, maximum: 1440 },
            alarm: { type: 'boolean' },
            remind_before_minutes: { type: 'integer', minimum: 0, maximum: 10080 },
          },
          required: ['task_id', 'date'],
        },
      },
    },
    required: ['items'],
    run(a, { store, tz, log }) {
      const items = a.items;
      if (!Array.isArray(items) || items.length === 0) throw new ToolError('"items" must be a non-empty array');
      if (items.length > 100) throw new ToolError('At most 100 items at once');
      // Validate everything before changing anything.
      items.forEach((raw, i) => {
        if (raw == null || typeof raw !== 'object') throw new ToolError(`items[${i}] must be an object`);
        const m = raw as Args;
        getTask(store, m);
        if (!isValidDate(m.date)) throw new ToolError(`items[${i}].date must be YYYY-MM-DD`);
        if (m.start != null && m.start !== '' && parseHhMm(m.start) == null) throw new ToolError(`items[${i}].start must be HH:MM`);
      });
      const done = items.map((raw) => scheduleOne(store, raw as Args, tz));
      const dates = [...new Set(done.map((t) => t.scheduled_date!))].sort();
      log(`${done.length} تسک در تقویم`);
      return {
        scheduled: done.map((t) => dayItem(store, t, tz)),
        conflicts: dates.flatMap((d) => conflictsOn(store, d)),
      };
    },
  },
  {
    name: 'get_calendar',
    description:
      'The calendar for several days (default: 7 days from today): per day ' +
      'the Shamsi date and weekday, scheduled tasks by time, open tasks due ' +
      'that day, overlapping times, and free slots between day_start and ' +
      'day_end. Use it to plan a week, then schedule_tasks.',
    properties: {
      from: str("'YYYY-MM-DD'; default today"),
      days: { type: 'integer', minimum: 1, maximum: 31, description: 'Number of days; default 7' },
      day_start: str("Working day start 'HH:MM'; default 09:00"),
      day_end: str("Working day end 'HH:MM'; default 22:00"),
      project_id: str("Only this project's calendar (its work calendar in the app)"),
    },
    async run(a, { store, tz, db }) {
      const projectId = a.project_id == null || a.project_id === '' ? null : getProject(store, a).id;
      const from = optStr(a, 'from') ?? today(tz);
      if (!isValidDate(from)) throw new ToolError('"from" must be YYYY-MM-DD');
      const n = optInt(a, 'days', 1, 31) ?? 7;
      const dayStart = a.day_start == null ? 9 * 60 : parseHhMm(a.day_start);
      const dayEnd = a.day_end == null ? 22 * 60 : parseHhMm(a.day_end);
      if (dayStart == null || dayEnd == null || dayEnd <= dayStart) throw new ToolError('day_start/day_end must be HH:MM, start before end');
      const all = [...store.tasks.values()].filter((t) => projectId == null || store.projectOfTask(t)?.id === projectId);
      const days = [];
      for (let i = 0; i < n; i++) {
        const date = addDays(from, i);
        const scheduled = all
          .filter((t) => t.scheduled_date === date)
          .sort((x, y) => (x.scheduled_start ?? 1e9) - (y.scheduled_start ?? 1e9) || x.sort_order - y.sort_order);
        const due = all.filter((t) => !t.done && t.due_at != null && localDate(t.due_at, tz) === date && t.scheduled_date !== date);
        days.push({
          date,
          shamsi: jalali(date),
          weekday: weekdayFa(date),
          scheduled: scheduled.map((t) => dayItem(store, t, tz)),
          scheduled_minutes: scheduled.reduce((m, t) => m + (t.scheduled_minutes ?? 0), 0),
          due: due.map((t) => dayItem(store, t, tz)),
          conflicts: conflictsOn(store, date),
          free: freeSlots(store, date, dayStart, dayEnd),
        });
      }
      const last = addDays(from, n - 1);
      const overdue = all
        .filter((t) => !t.done && t.due_at != null && localDate(t.due_at, tz) < from && (t.scheduled_date == null || t.scheduled_date < from))
        .map((t) => dayItem(store, t, tz));
      const out: Json = { from, to: last, today: today(tz), timezone: tz, days, overdue_unscheduled: overdue };
      if (projectId != null) {
        const p = store.project(projectId)!;
        out.project = { id: p.id, title: p.title, color: colorHex(p.color) };
        // The project's scheduled Instagram posts, on their days.
        if ((await ig.configured(db)) && (await ig.links(db, projectId)).length > 0) {
          try {
            const q = (await ig.queue(db, tz, { projectId, from, days: n, withPublished: true })) as { posts: Json[] };
            for (const d of days as Json[]) d.instagram = q.posts.filter((x) => x.date === d.date);
          } catch (e) {
            out.instagram_error = (e as Error).message;
          }
        }
      }
      return out;
    },
  },
  {
    name: 'add_calendar_item',
    description:
      "Add a plan to a project's work calendar: creates a task in the " +
      'project (in phase_id, else its current stage) and schedules it on ' +
      "date at start for minutes. alarm: true rings a loud alarm on the " +
      'phone at the start (or remind_before_minutes earlier). Pin links ' +
      'to it afterwards with add_resource task_id.',
    properties: {
      project_id: str('Project id'),
      title: str('What to do'),
      date: str("'YYYY-MM-DD'"),
      start: str("'HH:MM' 24-hour; omit for any time that day"),
      minutes: { type: 'integer', minimum: 1, maximum: 1440, description: 'Duration' },
      phase_id: str('Stage to add it to; default the current stage'),
      how_to: str('Notes'),
      ...alarmProps,
      ...planningProps,
    },
    required: ['project_id', 'title', 'date'],
    run(a, { store, tz, log }) {
      const p = getProject(store, a);
      const title = reqStr(a, 'title');
      if (!isValidDate(a.date)) throw new ToolError('"date" must be YYYY-MM-DD');
      if (a.start != null && a.start !== '' && parseHhMm(a.start) == null) throw new ToolError('"start" must be HH:MM (24-hour)');
      const phaseId = optStr(a, 'phase_id') || null;
      let phase = phaseId == null ? store.currentPhase(p.id) : store.phase(phaseId);
      if (phaseId != null && (!phase || phase.project_id !== p.id)) throw new ToolError(`No stage ${phaseId} in this project`);
      applyPlanningArgs({ ...({} as Task) }, a, tz);
      if (!phase) phase = store.addPhase(p.id, CALENDAR_PHASE);
      const t = store.addTask(title, { phaseId: phase.id, parentId: null });
      const howTo = optStr(a, 'how_to');
      if (howTo != null) t.how_to = howTo;
      applyPlanningArgs(t, a, tz);
      scheduleOne(store, { ...a, task_id: t.id }, tz);
      log(`${p.title} › ${t.title} → ${t.scheduled_date}`);
      return taskJson(store, t, tz);
    },
  },
  {
    name: 'unschedule_task',
    description: 'Remove a task from the calendar (keeps the task).',
    properties: { task_id: str('Task id') },
    required: ['task_id'],
    run(a, { store, tz, log }) {
      const t = getTask(store, a);
      t.scheduled_date = null;
      t.scheduled_start = null;
      t.scheduled_minutes = null;
      store.saveTask(t);
      log(t.title);
      return dayItem(store, t, tz);
    },
  },
  {
    name: 'update_phase',
    description: "Rename a phase, change its notes, or move it to a branch ('' = main trunk).",
    properties: { phase_id: str('Phase id'), title: str('New name'), notes: str('Notes'), branch: str('Branch name') },
    required: ['phase_id'],
    run(a, { store, log }) {
      const ph = getPhase(store, a);
      const title = optStr(a, 'title');
      const notes = optStr(a, 'notes');
      if (title != null && title.trim() !== '') ph.title = title.trim();
      if (notes != null) ph.notes = notes;
      const branch = optStr(a, 'branch');
      if (branch != null) ph.branch = branch.trim();
      store.savePhase(ph);
      log(ph.title);
      return { id: ph.id, title: ph.title, notes: ph.notes, branch: ph.branch, project_id: ph.project_id };
    },
  },
  {
    name: 'update_idea',
    description: "Edit an idea's text, category or linked project (project_id null unlinks).",
    properties: {
      idea_id: str('Idea id'),
      text: str('New text'),
      category: str('New category'),
      project_id: str('Project to link; null unlinks'),
    },
    required: ['idea_id'],
    run(a, { store, log }) {
      const i = getIdea(store, a);
      const text = optStr(a, 'text');
      const category = optStr(a, 'category');
      const projectId = optProjectId(store, a);
      if (text != null && text.trim() !== '') i.text = text;
      if (category != null) i.category = category;
      if (projectId !== undefined) i.project_id = projectId;
      store.saveIdea(i);
      log(i.text);
      return ideaJson(i);
    },
  },
  {
    name: 'list_drafts',
    description:
      'The drafts inbox: links, text, images, videos and files the user ' +
      'shared into the app and has not filed yet, newest first. Files stay ' +
      'on the phone; you see their name and type.',
    properties: {},
    run(_a, { store }) {
      return { drafts: store.draftsNewestFirst.map(ideaJson) };
    },
  },
  {
    name: 'add_draft',
    description: 'Put a note or link into the drafts inbox, to sort out later in the app.',
    properties: { text: str('The note or link') },
    required: ['text'],
    run(a, { store, log }) {
      const i = store.addIdea(reqStr(a, 'text'), { draft: true });
      log(i.text);
      return ideaJson(i);
    },
  },
  {
    name: 'file_draft',
    description:
      'File a draft out of the inbox as an idea, optionally with a category ' +
      'and a project (like the app\'s "file" button). To turn it into a ' +
      'task, also call add_task.',
    properties: {
      draft_id: str('Draft id'),
      category: str('Idea category'),
      project_id: str('Project to link'),
      text: str('Optional new text'),
    },
    required: ['draft_id'],
    run(a, { store, log }) {
      const i = getIdea(store, a, 'draft_id');
      if (!i.draft) throw new ToolError('That item is not in the drafts inbox');
      const projectId = optProjectId(store, a);
      const text = optStr(a, 'text');
      i.draft = 0;
      i.category = optStr(a, 'category') ?? '';
      i.project_id = projectId ?? null;
      if (text != null && text.trim() !== '') i.text = text;
      store.saveIdea(i);
      log(i.text);
      return ideaJson(i);
    },
  },
  {
    name: 'list_resources',
    description:
      "A project's links, addresses (servers, IPs, places…) and files, " +
      'newest first. Omit project_id for every project. Files stay on the ' +
      'phone; you see their title and type.',
    properties: {
      project_id: str('Project id; omit for all'),
      kind: enumOf(['link', 'address', 'file'], 'Only this kind'),
      task_id: str('Only what is pinned to this task'),
    },
    run(a, { store }) {
      if (a.task_id != null && a.task_id !== '') {
        const t = getTask(store, a);
        return { resources: store.pinsOf(t.id).map((r) => resourceJson(store, r)) };
      }
      const projectId = a.project_id == null || a.project_id === '' ? null : getProject(store, a).id;
      const kind = optEnum(a, 'kind', ['link', 'address', 'file']) as ResourceKind | undefined;
      return { resources: store.resourcesOf(projectId, kind).map((r) => resourceJson(store, r)) };
    },
  },
  {
    name: 'add_resource',
    description:
      "Save a link or an address in a project's files-and-links tab. value " +
      'is the URL or the address text. Give task_id to pin it to that task ' +
      '(e.g. a download link it needs); project_id is then optional. ' +
      '(Files can only be added on the phone.)',
    properties: {
      project_id: str('Project id'),
      task_id: str('Pin to this task'),
      kind: enumOf(['link', 'address'], 'link or address'),
      title: str('Name shown in the list'),
      value: str('URL or address'),
      notes: str('Notes'),
    },
    required: ['kind', 'value'],
    run(a, { store, log }) {
      const task = a.task_id == null || a.task_id === '' ? null : getTask(store, a);
      const taskProject = task ? store.projectOfTask(task) : undefined;
      if (task && a.project_id == null && !taskProject) throw new ToolError('This task is not in a project; give project_id');
      const p = a.project_id == null && taskProject ? taskProject : getProject(store, a);
      const kind = optEnum(a, 'kind', ['link', 'address']) as ResourceKind;
      if (kind == null) throw new ToolError('"kind" is required');
      const value = reqStr(a, 'value');
      const title = optStr(a, 'title')?.trim() || value;
      const r = store.addResource({ projectId: p.id, kind, title, value, notes: optStr(a, 'notes') ?? '', taskId: task?.id ?? null });
      log(`${p.title} › ${r.title}`);
      return resourceJson(store, r);
    },
  },
  {
    name: 'update_resource',
    description: "Change a project link / address / file's title, value or notes, or pin it to a task (task_id).",
    properties: {
      resource_id: str('Resource id'),
      title: str('New name'),
      value: str('New URL or address (not for files)'),
      notes: str('New notes'),
      task_id: str("Pin to this task; '' unpins (stays in the project)"),
    },
    required: ['resource_id'],
    run(a, { store, log }) {
      const r = store.resource(reqStr(a, 'resource_id'));
      if (!r) throw new ToolError(`No resource with id ${a.resource_id}`);
      const title = optStr(a, 'title');
      const value = optStr(a, 'value');
      const notes = optStr(a, 'notes');
      if (value != null && r.kind === 'file') throw new ToolError('Files have no value to change');
      if (title != null && title.trim() !== '') r.title = title.trim();
      if (value != null) r.value = value;
      if (notes != null) r.notes = notes;
      if (a.task_id === '' || a.task_id === null) r.task_id = null;
      else if (a.task_id !== undefined) r.task_id = getTask(store, a).id;
      store.saveResource(r);
      log(r.title);
      return resourceJson(store, r);
    },
  },
  {
    name: 'delete_resource',
    description: 'Delete a project link / address / file entry (a file is also removed from the phone).',
    properties: { resource_id: str('Resource id') },
    required: ['resource_id'],
    run(a, { store, log }) {
      const r = store.resource(reqStr(a, 'resource_id'));
      if (!r) throw new ToolError(`No resource with id ${a.resource_id}`);
      store.deleteResource(r.id);
      log(r.title);
      return { deleted: r.id, title: r.title };
    },
  },
  // ------------------------------------------------- categories & stages
  {
    name: 'list_categories',
    description: 'The managed project categories, in order, with how many projects each has ("" = uncategorized).',
    properties: {},
    run(_a, { store }) {
      const counts = store.categoryCounts();
      return {
        categories: store.categories.map((name) => ({ name, projects: counts[name] ?? 0 })),
        uncategorized: counts[''] ?? 0,
      };
    },
  },
  {
    name: 'add_category',
    description: 'Add a project category (e.g. بازی‌سازی). Use update_project to put a project in it.',
    properties: { name: str('Category name') },
    required: ['name'],
    run(a, { store, log }) {
      const name = reqStr(a, 'name');
      if (store.categories.includes(name)) return { name, created: false, categories: store.categories };
      store.addCategory(name);
      log(name);
      return { name, created: true, categories: store.categories };
    },
  },
  {
    name: 'rename_category',
    description: 'Rename a category; its projects move with it. Renaming onto an existing category merges them.',
    properties: { name: str('Current name'), new_name: str('New name') },
    required: ['name', 'new_name'],
    run(a, { store, log }) {
      const from = reqStr(a, 'name');
      const to = reqStr(a, 'new_name');
      if (!store.categories.includes(from) && !(from in store.categoryCounts())) {
        throw new ToolError(`No category named ${from}`);
      }
      if (from !== to) store.renameCategory(from, to);
      log(`${from} → ${to}`);
      return { categories: store.categories };
    },
  },
  {
    name: 'delete_category',
    description: 'Delete a category. Its projects are kept and become uncategorized.',
    properties: { name: str('Category name') },
    required: ['name'],
    run(a, { store, log }) {
      const name = reqStr(a, 'name');
      const projects = store.categoryCounts()[name] ?? 0;
      if (!store.categories.includes(name) && projects === 0) throw new ToolError(`No category named ${name}`);
      store.deleteCategory(name);
      log(name);
      return { deleted: name, projects_uncategorized: projects, categories: store.categories };
    },
  },
  {
    name: 'delete_phase',
    description: 'Delete a phase (stage) with all its tasks. Cannot be undone.',
    properties: { phase_id: str('Phase id') },
    required: ['phase_id'],
    run(a, { store, log }) {
      const ph = getPhase(store, a);
      const tasks = store.tasksOfPhase(ph.id).length;
      store.deletePhase(ph.id);
      log(ph.title);
      return { deleted: ph.id, title: ph.title, tasks_deleted: tasks };
    },
  },
  {
    name: 'move_phase',
    description: 'Move a phase (stage) to a position inside its own branch (0 = first). Other branches keep their order.',
    properties: { phase_id: str('Phase id'), position: { type: 'integer', minimum: 0, description: '0-based position' } },
    required: ['phase_id', 'position'],
    run(a, { store, log }) {
      const ph = getPhase(store, a);
      const pos = optInt(a, 'position', 0, 10000);
      if (pos == null) throw new ToolError('"position" is required');
      store.movePhase(ph, pos);
      log(ph.title);
      return {
        branch: ph.branch ?? '',
        phases: store.phasesOfBranch(ph.project_id, ph.branch ?? '').map((x) => ({ id: x.id, title: x.title })),
      };
    },
  },
  {
    name: 'add_branch',
    description:
      'After launch a project can split into branches, each with its own stages. Presets: ' +
      Object.entries(BRANCH_PRESETS)
        .map(([k, v]) => `${k} (${v.join('، ')})`)
        .join('; ') +
      '. Give stages to override; a custom name with no stages gets one stage named after it.',
    properties: {
      project_id: str('Project id'),
      name: str('Branch name'),
      stages: { type: 'array', items: { type: 'string' }, description: 'Stage names in order' },
    },
    required: ['project_id', 'name'],
    run(a, { store, log }) {
      const p = getProject(store, a);
      const name = reqStr(a, 'name');
      if (store.branchesOf(p.id).includes(name)) throw new ToolError(`Branch ${name} already exists`);
      const given = a.stages;
      if (given != null && !Array.isArray(given)) throw new ToolError('"stages" must be an array');
      const list = (given as unknown[] | undefined)?.map((x) => String(x).trim()).filter((x) => x !== '') ?? [];
      const stages = list.length > 0 ? list : (BRANCH_PRESETS[name] ?? [name]);
      const made = stages.map((t) => store.addPhase(p.id, t, name));
      log(`${p.title} › ${name}`);
      return { branch: name, phases: made.map((x) => ({ id: x.id, title: x.title })) };
    },
  },
  {
    name: 'rename_branch',
    description: 'Rename a branch of a project; its stages move with it.',
    properties: { project_id: str('Project id'), name: str('Current name'), new_name: str('New name') },
    required: ['project_id', 'name', 'new_name'],
    run(a, { store, log }) {
      const p = getProject(store, a);
      const from = reqStr(a, 'name');
      const to = reqStr(a, 'new_name');
      if (!store.branchesOf(p.id).includes(from)) throw new ToolError(`No branch named ${from}`);
      store.renameBranch(p.id, from, to);
      log(`${p.title} › ${to}`);
      return { branches: store.branchesOf(p.id) };
    },
  },
  // ------------------------------------------------------------- vault
  {
    name: 'list_passwords',
    description:
      'Password-vault entries (passwords, API keys, tokens): title and ' +
      'project only. project_id filters; "none" = entries not tied to a ' +
      'project. Use get_password for the secret (needs approval on the phone).',
    properties: { project_id: str('Project id, or "none"') },
    run(a, { store, shared }) {
      if (!shared.vault) return { shared: false, passwords: [], note: VAULT_OFF };
      const pid = a.project_id == null || a.project_id === '' ? undefined : a.project_id === 'none' ? null : getProject(store, a).id;
      return { shared: true, passwords: store.vaultOf(pid).map((v) => vaultJson(store, v)) };
    },
  },
  {
    name: 'get_password',
    description:
      'One vault entry with its secret, username, url and notes. Asks the ' +
      'user to approve on their phone first (waits ~25 s); once approved ' +
      'the entry stays readable for 10 minutes. Only ask when needed and ' +
      'do not repeat the secret needlessly.',
    properties: { password_id: str('Entry id from list_passwords') },
    required: ['password_id'],
    async run(a, { store, shared, db }) {
      if (!shared.vault) throw new ToolError(VAULT_OFF);
      const v = getVaultEntry(store, a);
      const r = await requestAndWait(db, { action: 'read', entry_id: v.id, title: v.title });
      if (r.status === 'denied') throw new ToolError(DENIED);
      if (r.status !== 'approved') return { status: 'pending', id: v.id, title: v.title, note: PENDING_NOTE };
      const entry = JSON.parse(r.payload || '{}') as Json;
      return {
        status: 'approved',
        ...vaultJson(store, v),
        ...entry,
        readable_until: new Date(r.expires_at).toISOString(),
      };
    },
  },
  {
    name: 'save_password',
    description:
      'Add a vault entry (no approval needed; the phone stores it encrypted ' +
      'at its next sync), or change one (give password_id; the user must ' +
      'approve the change on their phone).',
    properties: {
      password_id: str('Entry to change; omit to add'),
      title: str('Name, e.g. "Cloudflare API token"'),
      project_id: str('Project it belongs to; null for none'),
      username: str('Username / email'),
      secret: str('Password, key or token'),
      url: str('Website'),
      notes: str('Notes'),
    },
    async run(a, { store, shared, db, log }) {
      const fields = vaultFields(store, a);
      if (a.password_id == null || a.password_id === '') {
        const title = reqStr(a, 'title');
        const id = crypto.randomUUID();
        const entry = { username: '', secret: '', url: '', notes: '', project_id: null, ...fields, title };
        await insertRequest(db, { action: 'create', entry_id: id, title, payload: JSON.stringify(entry) }, Date.now());
        let out: Json = { id, title, project_id: entry.project_id, stored: 'on the phone at its next sync' };
        // While the vault is shared the title is listed right away.
        if (shared.vault) out = vaultJson(store, store.addVaultEntry({ id, title, project_id: entry.project_id ?? null }));
        // The secret is not written to the activity log.
        log(title);
        return { created: true, ...out };
      }
      if (!shared.vault) throw new ToolError(VAULT_OFF);
      const v = getVaultEntry(store, a);
      if (Object.keys(fields).length === 0) throw new ToolError('Nothing to change');
      const r = await requestAndWait(db, { action: 'update', entry_id: v.id, title: v.title, payload: JSON.stringify(fields) });
      if (r.status === 'denied') throw new ToolError(DENIED);
      if (r.status !== 'done') return { status: 'pending', id: v.id, title: v.title, note: PENDING_NOTE };
      if (fields.title) v.title = fields.title;
      if (fields.project_id !== undefined) v.project_id = fields.project_id;
      store.saveVaultEntry(v);
      log(v.title);
      return { status: 'changed', ...vaultJson(store, v) };
    },
  },
  {
    name: 'delete_password',
    description: 'Delete a vault entry. The user must approve it on their phone.',
    properties: { password_id: str('Entry id from list_passwords') },
    required: ['password_id'],
    async run(a, { store, shared, db, log }) {
      if (!shared.vault) throw new ToolError(VAULT_OFF);
      const v = getVaultEntry(store, a);
      const r = await requestAndWait(db, { action: 'delete', entry_id: v.id, title: v.title });
      if (r.status === 'denied') throw new ToolError(DENIED);
      if (r.status !== 'done') return { status: 'pending', id: v.id, title: v.title, note: PENDING_NOTE };
      store.deleteVaultEntry(v.id);
      log(v.title);
      return { status: 'deleted', id: v.id, title: v.title };
    },
  },
  // ------------------------------------------------------------ Instagram
  {
    name: 'instagram_status',
    description:
      'Instagram setup: whether the app has connected the publishing service, ' +
      'whether posts from MCP publish without phone approval, the pages of each project, and the Instagram ' +
      'time zone with its current date and time.',
    properties: {},
    run: (_a, { db, tz }) => ig.status(db, tz),
  },
  {
    name: 'instagram_accounts',
    description:
      "A project's Instagram pages, plus connected pages not in it yet (link one with instagram_link_account).",
    properties: { project_id: str('Project id') },
    required: ['project_id'],
    run: (a, { store, db }) => ig.listAccounts(db, getProject(store, a).id),
  },
  {
    name: 'instagram_link_account',
    description: 'Add an already connected Instagram page to a project (a project can have several).',
    properties: { project_id: str('Project id'), account_id: str('Page account_id from instagram_accounts') },
    required: ['project_id', 'account_id'],
    async run(a, { store, db, log }) {
      const p = getProject(store, a);
      const out = await ig.linkAccount(db, p.id, reqStr(a, 'account_id'));
      log(`${p.title} › اینستاگرام @${out.username}`);
      return out;
    },
  },
  {
    name: 'instagram_unlink_account',
    description: 'Remove an Instagram page from a project (the page stays connected).',
    properties: { project_id: str('Project id'), account_id: str('Page account_id') },
    required: ['project_id', 'account_id'],
    async run(a, { store, db, log }) {
      const p = getProject(store, a);
      const out = await ig.unlinkAccount(db, p.id, reqStr(a, 'account_id'));
      log(`${p.title} › حذف اینستاگرام`);
      return out;
    },
  },
  {
    name: 'instagram_connect_link',
    description:
      "A link to Instagram's own sign-in page that adds a NEW page to a project. " +
      'Give it to the user to open; the page joins the project when they allow access.',
    properties: { project_id: str('Project id') },
    required: ['project_id'],
    run: (a, { store, db, origin }) => ig.connectUrl(db, getProject(store, a).id, origin),
  },
  {
    name: 'instagram_limits',
    description:
      'Free-tier limits and live usage: connected pages vs the 2 free ones, posts today per page ' +
      'vs the daily cap (100), inbox messages this month, API requests per minute.',
    properties: { project_id: str('Only this project’s pages (optional)') },
    run: (a, { store, db }) => ig.limits(db, a.project_id ? getProject(store, a).id : null),
  },
  {
    name: 'instagram_queue',
    description:
      "A project's Instagram queue: posts scheduled, waiting for approval, publishing and failed, " +
      'soonest first, with date/time in the Instagram time zone (default Asia/Tehran). Published posts ' +
      'leave the queue: see instagram_archive. Each post has thumbnail (its picture: the reel cover or ' +
      'the first photo) and cover. Default: from 3 days ago for 60 days.',
    properties: {
      project_id: str('Project id'),
      account_id: str('Only this page (optional)'),
      from: str("'YYYY-MM-DD' (optional)"),
      days: { type: 'integer', minimum: 1, maximum: 120, description: 'Days to cover (optional)' },
    },
    required: ['project_id'],
    run: (a, { store, db, tz }) =>
      ig.queue(db, tz, {
        projectId: getProject(store, a).id,
        accountId: optStr(a, 'account_id'),
        from: optStr(a, 'from'),
        days: optInt(a, 'days', 1, 120) ?? undefined,
      }),
  },
  {
    name: 'instagram_archive',
    description:
      "A project's published Instagram posts (the archive: posts scheduled here that have been published), " +
      'newest first, with their Instagram link, thumbnail and cover. Default: the last 90 days.',
    properties: {
      project_id: str('Project id'),
      account_id: str('Only this page (optional)'),
      days: { type: 'integer', minimum: 1, maximum: 365, description: 'Days back; default 90' },
    },
    required: ['project_id'],
    run: (a, { store, db, tz }) =>
      ig.archive(db, tz, {
        projectId: getProject(store, a).id,
        accountId: optStr(a, 'account_id'),
        days: optInt(a, 'days', 1, 365) ?? undefined,
      }),
  },
  {
    name: 'instagram_set_timezone',
    description:
      'Set the time zone that Instagram dates and times are read and scheduled in (the same setting as in ' +
      'the app; default Asia/Tehran). Give an IANA name such as Asia/Tehran or Europe/Berlin; empty goes back ' +
      'to the default. Any single instagram_* call can also take its own timezone.',
    properties: { timezone: str('IANA time zone name, e.g. Asia/Tehran; empty for the default') },
    required: ['timezone'],
    async run(a, { db, serverTz, log }) {
      const out = await ig.setTimeZone(db, a.timezone, serverTz);
      log(`منطقهٔ زمانی اینستاگرام: ${out.timezone}`);
      return out;
    },
  },
  {
    name: 'instagram_create_post',
    description:
      'Schedule an Instagram post, reel, story or carousel for a project page at date/time (in the ' +
      'Instagram time zone, default Asia/Tehran; or pass timezone). media_urls must be public http(s) links to photos/videos. Unless the user turned ' +
      'on direct publishing, the post waits for their approval on the phone (needs_phone_approval) ' +
      'and is never published before that. It also shows in the project calendar.',
    properties: {
      project_id: str('Project id'),
      account_id: str('Page account_id; required when the project has several pages'),
      kind: enumOf([...ig.POST_KINDS], 'post (photo), reel (one video), story, carousel (2-20 items); default from the media'),
      caption: str('Caption, with hashtags'),
      media_urls: { type: 'array', items: { type: 'string' }, description: 'Public photo/video URLs, in order' },
      date: str("'YYYY-MM-DD'"),
      time: str("'HH:MM' 24-hour; default 12:00"),
      cover: str(
        'Reels only: public https link to a separate cover picture (JPEG or PNG, up to 8 MB). It is copied to the ' +
          'publishing storage; if it cannot be, the call fails with the reason.',
      ),
      trial: enumOf(
        ['manual', 'performance'],
        'Reels only: publish as a TRIAL reel, shown to non-followers first and not on the profile grid until it graduates. ' +
          'manual: the user graduates it in the Instagram app; performance: Instagram graduates it if it does well. ' +
          'Instagram never reports trial status or graduation back. Needs 200+ followers; Instagram sometimes refuses ' +
          'trials for about a day (the post then fails; it is never re-sent as a normal reel).',
      ),
      recycle: {
        type: 'object',
        description: 'Optional: re-post it every N weeks/months: { every, unit: week|month, times }',
        properties: {
          every: { type: 'integer', minimum: 1, maximum: 52 },
          unit: { type: 'string', enum: ['week', 'month'] },
          times: { type: 'integer', minimum: 1, maximum: 100 },
        },
      },
    },
    required: ['project_id', 'media_urls', 'date'],
    async run(a, { store, db, tz, log }) {
      const p = getProject(store, a);
      const out = await ig.createPost(db, tz, p.id, optStr(a, 'account_id') ?? null, postInput(a), 'mcp');
      log(`${p.title} › پست اینستاگرام ${out.date} ${out.time}`);
      return out;
    },
  },
  {
    name: 'instagram_update_post',
    description:
      'Edit a queued Instagram post: caption, media, kind, reel cover, date or time. A change to an already ' +
      'approved post asks the user to approve it again (unless direct publishing is on).',
    properties: {
      post_id: str('Post id from instagram_queue'),
      kind: enumOf([...ig.POST_KINDS], 'New kind'),
      caption: str('New caption'),
      media_urls: { type: 'array', items: { type: 'string' }, description: 'Replace the media' },
      date: str("New 'YYYY-MM-DD'"),
      time: str("New 'HH:MM'"),
      cover: str('Reels: https link to a new cover picture (JPEG/PNG, copied to the publishing storage); empty string removes it'),
      trial: enumOf(['manual', 'performance', 'none'], 'Reels: make it a trial reel (manual/performance) or a normal reel (none)'),
    },
    required: ['post_id'],
    async run(a, { db, tz, log }) {
      const out = await ig.updatePost(db, tz, reqStr(a, 'post_id'), postInput(a), 'mcp');
      log(`ویرایش پست اینستاگرام ${out.date ?? ''}`);
      return out;
    },
  },
  {
    name: 'instagram_delete_post',
    description: 'Delete a queued (not yet published) Instagram post.',
    properties: { post_id: str('Post id') },
    required: ['post_id'],
    async run(a, { db, log }) {
      const out = await ig.deletePost(db, reqStr(a, 'post_id'));
      log('حذف پست اینستاگرام');
      return out;
    },
  },
  {
    name: 'instagram_conversations',
    description:
      "Instagram direct messages of a project's pages (or one page), newest first; unread = unread incoming messages " +
      '(0 when read). Reading them here does not mark them read: use instagram_mark_read.',
    properties: { project_id: str('Project id'), account_id: str('Only this page'), cursor: str('next_cursor of the previous page') },
    run(a, { store, db }) {
      return ig.conversations(db, {
        projectId: a.project_id ? getProject(store, a).id : null,
        accountId: optStr(a, 'account_id'),
        cursor: optStr(a, 'cursor'),
      });
    },
  },
  {
    name: 'instagram_mark_read',
    description: 'Mark an Instagram conversation read in Projeban (the contact gets no "seen" receipt).',
    properties: { conversation_id: str('Conversation id') },
    required: ['conversation_id'],
    run: (a, { db }) => ig.markRead(db, reqStr(a, 'conversation_id')),
  },
  {
    name: 'instagram_messages',
    description: 'The messages of one Instagram conversation, oldest first.',
    properties: { conversation_id: str('Conversation id'), cursor: str('next_cursor') },
    required: ['conversation_id'],
    run: (a, { db }) => ig.messages(db, reqStr(a, 'conversation_id'), optStr(a, 'cursor')),
  },
  {
    name: 'instagram_send_message',
    description: 'Reply in an Instagram direct conversation, as the page. Real people read it.',
    properties: { conversation_id: str('Conversation id'), text: str('Message') },
    required: ['conversation_id', 'text'],
    async run(a, { db, log }) {
      const out = await ig.sendMessage(db, reqStr(a, 'conversation_id'), reqStr(a, 'text'));
      log('پیام دایرکت اینستاگرام');
      return out;
    },
  },
  {
    name: 'instagram_commented_posts',
    description: "Recent posts of a project's pages that have comments, with counts.",
    properties: { project_id: str('Project id'), account_id: str('Only this page') },
    run(a, { store, db }) {
      return ig.commentedPosts(db, { projectId: a.project_id ? getProject(store, a).id : null, accountId: optStr(a, 'account_id') });
    },
  },
  {
    name: 'instagram_page_posts',
    description:
      "Everything a project's Instagram pages have published (also posted straight in the Instagram app), newest first: " +
      'kind (post/reel/carousel/story), caption, link, thumbnail, media, metrics (views, reach, likes, comments, shares, ' +
      'saves, engagement_rate, follows, profile_views, avg_watch_ms, skip_rate; null = not reported yet, NOT zero) and ' +
      'trial (set when the reel is a trial). The first page first asks Instagram for the newest posts (at most once a ' +
      'minute per page); sync says when the list was last refreshed and whether that failed. post_id works with ' +
      'instagram_comments, instagram_post_stats and instagram_mark_trial.',
    properties: {
      project_id: str('Project id'),
      account_id: str('Only this page'),
      kind: enumOf(['post', 'reel', 'carousel', 'story', 'trial'], 'Only this kind (trial: trial reels)'),
      cursor: str('next_cursor of the previous page (one page only)'),
    },
    required: ['project_id'],
    run: (a, { store, db, tz }) =>
      page.pagePosts(db, tz, {
        projectId: getProject(store, a).id,
        accountId: optStr(a, 'account_id'),
        kind: optStr(a, 'kind'),
        cursor: optStr(a, 'cursor'),
      }),
  },
  {
    name: 'instagram_post_stats',
    description:
      "One published post's numbers (null = not reported yet; Instagram reach can lag ~24 h). For a story " +
      '(story=true) also its story insights: views, reach, replies, shares, follows, profile_views and navigation ' +
      '(taps_forward, taps_back, exits, swipes_forward; only known while the story is live or from its end report).',
    properties: {
      account_id: str('Page account_id'),
      post_id: str('post_id from instagram_page_posts'),
      story: { type: 'boolean', description: 'true for a story' },
    },
    required: ['account_id', 'post_id'],
    run: (a, { db, tz }) => page.postStats(db, tz, { accountId: reqStr(a, 'account_id'), postId: reqStr(a, 'post_id'), story: optBool(a, 'story') === true }),
  },
  {
    name: 'instagram_mark_trial',
    description:
      'Mark a published reel as a trial reel (or unmark it with on=false), e.g. a trial the user published by hand in the ' +
      'Instagram app: Instagram reports no trial flag, so only marked reels and trials published from Projeban count as ' +
      'trials in instagram_trial_stats. graduated=true records that the user graduated it in the app (Instagram does ' +
      'not report graduation). Only on the user’s word; never guess.',
    properties: {
      account_id: str('Page account_id'),
      post_id: str('post_id from instagram_page_posts'),
      on: { type: 'boolean', description: 'false removes the mark; default true' },
      graduated: { type: 'boolean', description: 'true: graduated in the Instagram app; false: not (yet)' },
      strategy: enumOf(['manual', 'performance'], 'How it graduates, if known'),
    },
    required: ['account_id', 'post_id'],
    async run(a, { db, tz, log }) {
      const out = await page.markTrial(db, tz, {
        accountId: reqStr(a, 'account_id'),
        postId: reqStr(a, 'post_id'),
        on: optBool(a, 'on') !== false,
        graduated: optBool(a, 'graduated') ?? null,
        strategy: optStr(a, 'strategy') ?? null,
      });
      log(out.trial ? 'علامت ریل ترایال' : 'حذف علامت ترایال');
      return out;
    },
  },
  {
    name: 'instagram_trial_stats',
    description:
      "Trial reels beside normal reels over the last days (default 90): each trial reel's numbers (most viewed first), " +
      'and count, totals and averages of both groups (views, reach, likes, comments, shares, saves, follows, skip_rate, ' +
      'avg_watch_ms...). collecting counts reels whose numbers are not reported yet.',
    properties: {
      project_id: str('Project id'),
      account_id: str('Only this page'),
      days: { type: 'integer', minimum: 7, maximum: 365, description: 'Days back; default 90' },
    },
    required: ['project_id'],
    run: (a, { store, db, tz }) =>
      page.trialStats(db, tz, { projectId: getProject(store, a).id, accountId: optStr(a, 'account_id'), days: optInt(a, 'days', 7, 365) ?? undefined }),
  },
  {
    name: 'instagram_media_check',
    description:
      'Diagnostics: whether this server can load an Instagram picture or video (the phone loads all media through it). ' +
      "Give url, or project_id to try the newest post's picture. Returns status, content type, bytes and time.",
    properties: { url: str('https link of a picture or video (optional)'), project_id: str('Project id (optional)') },
    run: (a, { store, db }) =>
      ig.mediaCheck(db, { url: optStr(a, 'url'), projectId: a.project_id ? getProject(store, a).id : null }),
  },
  {
    name: 'instagram_unread',
    description: 'Instagram conversations with unread messages, on all linked pages.',
    properties: {},
    run: (_a, { db }) => ig.unreadConversations(db),
  },
  {
    name: 'instagram_comments',
    description: 'The comments (and replies) of one Instagram post.',
    properties: { post_id: str('post_id from instagram_commented_posts'), account_id: str('Page account_id') },
    required: ['post_id', 'account_id'],
    run: (a, { db }) => ig.comments(db, reqStr(a, 'post_id'), reqStr(a, 'account_id')),
  },
  {
    name: 'instagram_reply_comment',
    description: 'Reply to an Instagram comment, as the page. Public.',
    properties: { comment_id: str('Comment id from instagram_comments'), text: str('Reply') },
    required: ['comment_id', 'text'],
    async run(a, { db, log }) {
      const out = await ig.replyComment(db, reqStr(a, 'comment_id'), reqStr(a, 'text'));
      log('پاسخ به کامنت اینستاگرام');
      return out;
    },
  },
  {
    name: 'instagram_hide_comment',
    description: 'Hide (or show again) an Instagram comment.',
    properties: { comment_id: str('Comment id'), hide: { type: 'boolean', description: 'false shows it again; default true' } },
    required: ['comment_id'],
    async run(a, { db, log }) {
      const out = await ig.hideComment(db, reqStr(a, 'comment_id'), optBool(a, 'hide') !== false);
      log('مخفی کردن کامنت اینستاگرام');
      return out;
    },
  },
  {
    name: 'instagram_auto_rules',
    description:
      "A project's Instagram auto-replies: keyword rules on post comments, live comments, story replies, " +
      'story mentions and DMs, and the welcome DM. Each shows its status (active, paused, waiting for approval).',
    properties: { project_id: str('Project id'), account_id: str('Only this page') },
    required: ['project_id'],
    run: (a, { store, db }) => auto.listRules(db, getProject(store, a).id, optStr(a, 'account_id')),
  },
  {
    name: 'instagram_create_auto_rule',
    description:
      'Create an Instagram auto-reply. type: comment (keyword in a post/reel comment; post_id limits it to one ' +
      'post, else all posts), live_comment, story_reply, story_mention (no keywords), dm_keyword, welcome (first DM, ' +
      'no keywords). Sends dm_text as a DM (optional link button link_title ≤20 chars + link_url); comment rules can ' +
      'also post reply_text publicly under the comment. {{first_name}} and {{username}} are filled in. Each DM sent ' +
      'counts as one automation run (2,000 a month included). Unless direct publishing is on, the rule waits for ' +
      'approval on the phone before it runs.',
    properties: {
      project_id: str('Project id'),
      account_id: str('Page account_id; required when the project has several pages'),
      type: enumOf([...auto.RULE_TYPES], 'What starts it'),
      keywords: { type: 'array', items: { type: 'string' }, description: 'Words that trigger it (contains match)' },
      dm_text: str('The DM to send'),
      link_title: str('Optional button label'),
      link_url: str('Optional button link'),
      reply_text: str('Optional public reply under the comment (comment and live_comment)'),
      post_id: str('Optional: only this post (platform post id, as instagram_commented_posts gives)'),
      name: str('Optional name'),
    },
    required: ['project_id', 'type', 'dm_text'],
    async run(a, { store, db, log }) {
      const p = getProject(store, a);
      const out = await auto.createRule(db, p.id, optStr(a, 'account_id') ?? null, ruleInput(a), 'mcp');
      log(`${p.title} › پاسخ خودکار ${out.type_fa}`);
      return out;
    },
  },
  {
    name: 'instagram_set_auto_rule_active',
    description:
      'Turn an auto-reply on or off. A rule waiting for approval can only be approved on the phone; turning it ' +
      'off removes it.',
    properties: { rule_id: str('Rule id'), on: { type: 'boolean', description: 'true on, false off' } },
    required: ['rule_id', 'on'],
    async run(a, { db, log }) {
      const out = await auto.setRuleActive(db, reqStr(a, 'rule_id'), optBool(a, 'on') !== false, false);
      log(`پاسخ خودکار ${optBool(a, 'on') !== false ? 'روشن' : 'خاموش'}`);
      return out;
    },
  },
  {
    name: 'instagram_delete_auto_rule',
    description: 'Delete an auto-reply.',
    properties: { rule_id: str('Rule id') },
    required: ['rule_id'],
    async run(a, { db, log }) {
      const out = await auto.deleteRule(db, reqStr(a, 'rule_id'));
      log('حذف پاسخ خودکار');
      return out;
    },
  },
  {
    name: 'instagram_ice_breakers',
    description: 'The ready-made questions (up to 4) people see when they open a new DM chat with the page.',
    properties: { account_id: str('Page account_id') },
    required: ['account_id'],
    run: (a, { db }) => auto.getIceBreakers(db, reqStr(a, 'account_id')),
  },
  {
    name: 'instagram_set_ice_breakers',
    description: 'Replace the ready-made DM questions (up to 4, 80 characters each; empty list removes them).',
    properties: {
      account_id: str('Page account_id'),
      questions: { type: 'array', items: { type: 'string' }, description: 'Questions' },
    },
    required: ['account_id', 'questions'],
    async run(a, { db, log }) {
      const out = await auto.setIceBreakers(db, reqStr(a, 'account_id'), a.questions);
      log('سؤال‌های آمادهٔ دایرکت');
      return out;
    },
  },
  {
    name: 'instagram_stats',
    description:
      "Stats of a project's pages for the last days (default 30): followers and growth (with a daily series), " +
      'reach, likes, comments, shares, saves, engagement rate, the 5 best posts, and the best weekday/hours to post ' +
      '(in the user’s time zone, from how past posts did).',
    properties: {
      project_id: str('Project id'),
      account_id: str('Only this page'),
      days: { type: 'integer', minimum: 7, maximum: 90, description: 'Days back; default 30' },
    },
    required: ['project_id'],
    run: (a, { store, db, tz }) => auto.stats(db, tz, getProject(store, a).id, optStr(a, 'account_id'), optInt(a, 'days', 7, 90) ?? 30),
  },
  {
    name: 'instagram_set_recycling',
    description:
      'Re-post a post automatically every N weeks or months (times: how many times; omit for until turned off), ' +
      'or stop it with on=false. Works on published posts too.',
    properties: {
      post_id: str('Post id from instagram_queue'),
      on: { type: 'boolean', description: 'false stops recycling' },
      every: { type: 'integer', minimum: 1, maximum: 52, description: 'Gap; default 1' },
      unit: enumOf(['week', 'month'], 'default month'),
      times: { type: 'integer', minimum: 1, maximum: 100, description: 'How many re-posts' },
    },
    required: ['post_id'],
    async run(a, { db, log }) {
      const out = await auto.setRecycling(db, reqStr(a, 'post_id'), {
        on: optBool(a, 'on') !== false,
        every: optInt(a, 'every', 1, 52) ?? undefined,
        unit: optEnum(a, 'unit', ['week', 'month']) as 'week' | 'month' | undefined,
        times: optInt(a, 'times', 1, 100) ?? null,
      });
      log('تکرار خودکار پست');
      return out;
    },
  },
];

export const TOOL_NAMES

 = TOOLS.map((t) => t.name);

/** Every Instagram tool can take its own time zone for dates and times. */
const takesTimeZone = (name: string) => name.startsWith('instagram_') && name !== 'instagram_set_timezone';

const TIMEZONE_ARG = str(
  'Optional IANA time zone for the dates and times of this call (e.g. Asia/Tehran); default: the Instagram time ' +
    'zone set in the app (Asia/Tehran unless changed), never the phone’s clock',
);

function toolSchema(t: Tool) {
  return {
    name: t.name,
    description: t.description,
    inputSchema: {
      type: 'object',
      properties: takesTimeZone(t.name) ? { ...t.properties, timezone: TIMEZONE_ARG } : t.properties,
      ...(t.required && t.required.length > 0 ? { required: t.required } : {}),
    },
  };
}

// ----------------------------------------------------------------- JSON-RPC

export class McpHandler {
  constructor(
    private readonly db: D1Database,
    private readonly tz: string,
    private readonly origin = '',
  ) {}

  /** One JSON-RPC message → response, or null for notifications/responses. */
  async handle(msg: unknown): Promise<Json | null> {
    if (msg == null || typeof msg !== 'object' || Array.isArray(msg)) {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
    }
    const m = msg as Json;
    const id = m.id;
    if (typeof m.method !== 'string') {
      // A response from the client (we never send requests) — ignore.
      if (id !== undefined && ('result' in m || 'error' in m)) return null;
      return { jsonrpc: '2.0', id: id ?? null, error: { code: -32600, message: 'Invalid Request' } };
    }
    if (id === undefined || id === null) return null; // notification
    const params = (m.params && typeof m.params === 'object' ? m.params : {}) as Json;
    try {
      let result: Json;
      switch (m.method) {
        case 'initialize':
          result = this.initialize(params);
          break;
        case 'ping':
          result = {};
          break;
        case 'tools/list':
          result = { tools: TOOLS.map(toolSchema) };
          break;
        case 'tools/call':
          result = await this.callTool(params);
          break;
        default:
          throw new RpcError(-32601, `Method not found: ${m.method}`);
      }
      return { jsonrpc: '2.0', id, result };
    } catch (e) {
      if (e instanceof RpcError) return { jsonrpc: '2.0', id, error: { code: e.code, message: e.message } };
      return { jsonrpc: '2.0', id, error: { code: -32603, message: `Internal error: ${(e as Error).message}` } };
    }
  }

  private initialize(params: Json): Json {
    const requested = params.protocolVersion as string | undefined;
    return {
      protocolVersion: requested && SUPPORTED_VERSIONS.has(requested) ? requested : PROTOCOL_VERSION,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'projeban', title: 'پروژه‌بان', version: '1.0.0' },
      instructions:
        "Projeban is the user's personal project manager (Persian UI). " +
        'Projects contain phases, phases contain tasks, tasks can have ' +
        'subtasks. Progress is computed from tasks. Use list_projects ' +
        "first to find ids. Write titles in the user's language. " +
        `Dates are in the user's time zone (${this.tz}); today is ${today(this.tz)}. ` +
        'Use get_day to see a day, get_calendar for several days, and ' +
        'schedule_task / schedule_tasks to plan. Passwords: adding needs no ' +
        'approval; reading, changing or deleting one asks the user on their phone. ' +
        'Instagram (instagram_* tools): each project can have several pages; ' +
        'schedule posts with instagram_create_post (they wait for approval on ' +
        'the phone unless direct publishing is on), read and answer direct ' +
        'messages and comments, set auto-replies (instagram_create_auto_rule), read ' +
        'stats and best times (instagram_stats). Sending a message or reply reaches real people.',
    };
  }

  private async callTool(params: Json): Promise<Json> {
    const name = params.name;
    const args = (params.arguments && typeof params.arguments === 'object' ? params.arguments : {}) as Args;
    const tool = TOOLS.find((t) => t.name === name);
    if (!tool) throw new RpcError(-32602, `Unknown tool: ${String(name)}`);
    const store = await Store.load(this.db);
    let summary: string | null = null;
    try {
      const tz = takesTimeZone(tool.name) ? await ig.igTimeZone(this.db, args.timezone, this.tz) : this.tz;
      const out = await tool.run(args, { store, db: this.db, tz, serverTz: this.tz, origin: this.origin, shared: { vault: store.vaultShared }, log: (s) => (summary = s) });
      if (summary !== null || store.hasChanges) await store.flush(tool.name, (summary ?? '').slice(0, 300));
      return {
        content: [{ type: 'text', text: JSON.stringify(out, null, 1) }],
        structuredContent: out,
      };
    } catch (e) {
      // Tool failures are results the model can read and correct.
      const message = e instanceof ToolError || e instanceof ig.IgError ? e.message : `Error: ${(e as Error).message}`;
      return { content: [{ type: 'text', text: message }], isError: true };
    }
  }
}
