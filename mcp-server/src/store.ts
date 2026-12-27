import { categoriesStatement, DEFAULT_CATEGORIES, parseCategories } from './categories';
import { activityStatements, deleteStatements, type Tombstone, upsertStatements } from './db';
import { DEFAULT_COLOR, type TableName, TABLES } from './schema';

/// In-memory mirror of the app's AppStore (lib/data/store.dart): the same
/// queries, progress rules and mutations, over rows loaded from D1. A
/// personal project manager holds little data, so each MCP call loads
/// everything, works in memory, then writes back only the changed rows.

export interface Project {
  id: string;
  title: string;
  description: string;
  kind: string;
  status: string;
  category: string;
  color: number;
  sort_order: number;
  current_phase_id: string | null;
  created_at: number;
  updated_at: number;
  seq?: number;
}

export interface Phase {
  id: string;
  project_id: string;
  title: string;
  notes: string;
  /** Branch name; '' = main trunk. */
  branch: string;
  sort_order: number;
  updated_at: number;
  seq?: number;
}

export interface Task {
  id: string;
  phase_id: string | null;
  parent_id: string | null;
  title: string;
  done: number;
  progress: number;
  how_to: string;
  how_done: string;
  stuck: number;
  stuck_note: string;
  sort_order: number;
  created_at: number;
  completed_at: number | null;
  updated_at: number;
  seq?: number;
  due_at: number | null;
  remind_at: number | null;
  /** 1 = the reminder rings as a loud alarm. */
  alarm: number;
  priority: number;
  time_spent_ms: number;
  timer_started_at: number | null;
  estimate_min: number | null;
  scheduled_date: string | null;
  scheduled_start: number | null;
  scheduled_minutes: number | null;
}

export interface Idea {
  id: string;
  text: string;
  category: string;
  project_id: string | null;
  created_at: number;
  updated_at: number;
  seq?: number;
  /** 1 while waiting in the drafts inbox (shared from other apps). */
  draft: number;
  /** Attached file's name and type; the file itself stays on the phone. */
  file_name: string | null;
  file_mime: string | null;
}

export type ResourceKind = 'link' | 'address' | 'file';

/** A project's link, address or file (files: metadata only). */
export interface Resource {
  id: string;
  project_id: string;
  kind: ResourceKind;
  title: string;
  value: string;
  notes: string;
  attach_mime: string | null;
  /** Task this is pinned to; null = project-wide. */
  task_id: string | null;
  created_at: number;
  updated_at: number;
  seq?: number;
}

/** A vault entry (password / API key), present only if the user shares it. */
export interface VaultEntry {
  id: string;
  project_id: string | null;
  title: string;
  username: string;
  secret: string;
  url: string;
  notes: string;
  created_at: number;
  updated_at: number;
  seq?: number;
}

export const PROJECT_COLORS = [
  0xff5b6cff, 0xffe5484d, 0xff12a594, 0xfff76b15, 0xff8e4ec6, 0xff0090ff, 0xffd6409f, 0xff46a758,
];

const sorted = <T extends { sort_order: number }>(items: Iterable<T>) =>
  [...items].sort((a, b) => a.sort_order - b.sort_order);

const nextOrder = (orders: number[]) => (orders.length === 0 ? 0 : Math.max(...orders) + 1);

export class Store {
  readonly projects = new Map<string, Project>();
  readonly phases = new Map<string, Phase>();
  readonly tasks = new Map<string, Task>();
  readonly ideas = new Map<string, Idea>();
  readonly resources = new Map<string, Resource>();
  readonly vault = new Map<string, VaultEntry>();
  private readonly dirty = Object.fromEntries(TABLES.map((t) => [t, new Set<string>()])) as Record<
    TableName,
    Set<string>
  >;
  readonly now = Date.now();
  /** The app shares its password vault (Settings › MCP). */
  vaultShared = false;
  /** Managed project categories (synced with the app through meta). */
  categories: string[] = [...DEFAULT_CATEGORIES];
  private categoriesChanged = false;
  /** Rows removed by MCP tools, written as tombstones on flush. */
  private readonly removed: Tombstone[] = [];

  constructor(private readonly db: D1Database) {}

  static async load(db: D1Database): Promise<Store> {
    const s = new Store(db);
    const res = await db.batch([
      ...TABLES.map((t) => db.prepare(`SELECT * FROM ${t} ORDER BY rowid`)),
      db.prepare(`SELECT value FROM meta WHERE key = 'vault_shared'`),
      db.prepare(`SELECT value FROM meta WHERE key = 'categories'`),
    ]);
    s.vaultShared = Number((res[TABLES.length].results[0] as { value?: unknown } | undefined)?.value ?? 0) === 1;
    const cats = parseCategories((res[TABLES.length + 1].results[0] as { value?: unknown } | undefined)?.value);
    if (cats) s.categories = cats.names;
    TABLES.forEach((t, i) => {
      const map = s.maps[t];
      for (const r of res[i].results as unknown as { id: string; updated_at: number }[]) map.set(r.id, r);
    });
    return s;
  }

  private get maps(): Record<TableName, Map<string, { id: string; updated_at: number }>> {
    return {
      projects: this.projects,
      phases: this.phases,
      tasks: this.tasks,
      ideas: this.ideas,
      resources: this.resources,
      vault: this.vault,
    };
  }

  private mark(table: TableName, id: string) {
    this.dirty[table].add(id);
  }

  get hasChanges() {
    return TABLES.some((t) => this.dirty[t].size > 0) || this.removed.length > 0 || this.categoriesChanged;
  }

  /** Writes changed rows (updated_at = now, new seq) and one activity line. */
  async flush(tool: string, summary: string): Promise<void> {
    const stmts: D1PreparedStatement[] = [];
    const maps = this.maps;
    for (const t of TABLES) {
      const rows = [...this.dirty[t]].map((id) => {
        const r = maps[t].get(id)!;
        r.updated_at = this.now;
        return r as unknown as Record<string, string | number | null>;
      });
      stmts.push(...upsertStatements(this.db, t, rows, 'force'));
      this.dirty[t].clear();
    }
    if (this.removed.length > 0) {
      stmts.push(...deleteStatements(this.db, this.removed.splice(0)));
    }
    if (this.categoriesChanged) {
      stmts.push(categoriesStatement(this.db, { names: this.categories, updated_at: this.now }));
      this.categoriesChanged = false;
    }
    stmts.push(...activityStatements(this.db, this.now, tool, summary));
    await this.db.batch(stmts);
  }

  // ---------------------------------------------------------------- queries

  project = (id: string) => this.projects.get(id);
  phase = (id: string) => this.phases.get(id);
  task = (id: string) => this.tasks.get(id);

  projectsOf(kind: string) {
    return sorted([...this.projects.values()].filter((p) => p.kind === kind));
  }

  get allProjects() {
    return sorted(this.projects.values());
  }

  phasesOf(projectId: string) {
    return sorted([...this.phases.values()].filter((p) => p.project_id === projectId));
  }

  tasksOfPhase(phaseId: string) {
    return sorted([...this.tasks.values()].filter((t) => t.phase_id === phaseId && t.parent_id == null));
  }

  subtasksOf(taskId: string) {
    return sorted([...this.tasks.values()].filter((t) => t.parent_id === taskId));
  }

  get standaloneTasks() {
    return sorted([...this.tasks.values()].filter((t) => t.phase_id == null && t.parent_id == null));
  }

  /** Filed ideas (not drafts), newest first. */
  get ideasNewestFirst() {
    return [...this.ideas.values()].filter((i) => !i.draft).sort((a, b) => b.created_at - a.created_at);
  }

  get draftsNewestFirst() {
    return [...this.ideas.values()].filter((i) => i.draft).sort((a, b) => b.created_at - a.created_at);
  }

  ideasOf(projectId: string) {
    return this.ideasNewestFirst.filter((i) => i.project_id === projectId);
  }

  idea = (id: string) => this.ideas.get(id);
  resource = (id: string) => this.resources.get(id);
  vaultEntry = (id: string) => this.vault.get(id);

  /** A project's links / addresses / files, newest first (like the app). */
  resourcesOf(projectId: string | null, kind?: ResourceKind) {
    return [...this.resources.values()]
      .filter((r) => (projectId == null || r.project_id === projectId) && (kind == null || r.kind === kind))
      .sort((a, b) => b.created_at - a.created_at);
  }

  /** Vault entries by title; projectId undefined = all, null = general ones. */
  vaultOf(projectId?: string | null) {
    return [...this.vault.values()]
      .filter((v) => projectId === undefined || v.project_id === projectId)
      .sort((a, b) => a.title.localeCompare(b.title));
  }

  phaseOfTask(t: Task): Phase | undefined {
    let cur = t;
    const seen = new Set<string>();
    while (cur.parent_id != null) {
      if (seen.has(cur.id)) return undefined;
      seen.add(cur.id);
      const parent = this.tasks.get(cur.parent_id);
      if (!parent) return undefined;
      cur = parent;
    }
    return cur.phase_id == null ? undefined : this.phases.get(cur.phase_id);
  }

  projectOfTask(t: Task): Project | undefined {
    const ph = this.phaseOfTask(t);
    return ph ? this.projects.get(ph.project_id) : undefined;
  }

  get stuckTasks() {
    return [...this.tasks.values()].filter((t) => t.stuck && !t.done);
  }

  openTaskCount(projectId: string) {
    let n = 0;
    for (const ph of this.phasesOf(projectId)) n += this.tasksOfPhase(ph.id).filter((t) => !t.done).length;
    return n;
  }

  // --------------------------------------------------------------- progress

  /** 0..100. Done = 100; with subtasks = their average; else manual. */
  taskProgress(t: Task, depth = 0): number {
    if (t.done) return 100;
    const subs = depth > 50 ? [] : this.subtasksOf(t.id);
    if (subs.length === 0) return t.progress;
    return subs.reduce((a, s) => a + this.taskProgress(s, depth + 1), 0) / subs.length;
  }

  phaseProgress(phaseId: string) {
    const ts = this.tasksOfPhase(phaseId);
    if (ts.length === 0) return 0;
    return ts.reduce((a, t) => a + this.taskProgress(t), 0) / ts.length;
  }

  projectProgress(projectId: string) {
    const ps = this.phasesOf(projectId);
    if (ps.length === 0) return 0;
    return ps.reduce((a, p) => a + this.phaseProgress(p.id), 0) / ps.length;
  }

  /** Manual choice if set, otherwise the first phase not yet at 100%. */
  currentPhase(projectId: string): Phase | undefined {
    const manual = this.projects.get(projectId)?.current_phase_id;
    if (manual != null && this.phases.has(manual)) return this.phases.get(manual);
    // Automatic current stage follows the trunk, not parallel branches.
    const trunk = this.phasesOf(projectId).filter((p) => !p.branch);
    const ps = trunk.length === 0 ? this.phasesOf(projectId) : trunk;
    for (const p of ps) if (this.phaseProgress(p.id) < 100) return p;
    return ps.length === 0 ? undefined : ps[ps.length - 1];
  }

  // -------------------------------------------------------------- mutations

  private touchProject(projectId: string | undefined) {
    if (projectId && this.projects.has(projectId)) this.mark('projects', projectId);
  }

  addProject(a: {
    title: string;
    kind?: string;
    description?: string;
    category?: string;
    status?: string;
  }): Project {
    const p: Project = {
      id: crypto.randomUUID(),
      title: a.title,
      description: a.description ?? '',
      kind: a.kind ?? 'personal',
      status: a.status ?? 'active',
      category: a.category ?? '',
      color: PROJECT_COLORS[this.projects.size % PROJECT_COLORS.length] ?? DEFAULT_COLOR,
      sort_order: nextOrder([...this.projects.values()].map((e) => e.sort_order)),
      current_phase_id: null,
      created_at: this.now,
      updated_at: this.now,
    };
    this.projects.set(p.id, p);
    this.mark('projects', p.id);
    if (p.category !== '') this.addCategory(p.category);
    return p;
  }

  saveProject(p: Project) {
    this.mark('projects', p.id);
  }

  addPhase(projectId: string, title: string, branch = ''): Phase {
    const ph: Phase = {
      id: crypto.randomUUID(),
      project_id: projectId,
      title,
      notes: '',
      branch: branch.trim(),
      sort_order: nextOrder(this.phasesOf(projectId).map((e) => e.sort_order)),
      updated_at: this.now,
    };
    this.phases.set(ph.id, ph);
    this.mark('phases', ph.id);
    this.touchProject(projectId);
    return ph;
  }

  /** phaseId for a phase task, parentId for a subtask, neither = standalone. */
  addTask(title: string, opts: { phaseId?: string | null; parentId?: string | null } = {}): Task {
    const { phaseId = null, parentId = null } = opts;
    const siblings = parentId != null ? this.subtasksOf(parentId) : phaseId != null ? this.tasksOfPhase(phaseId) : this.standaloneTasks;
    const t: Task = {
      id: crypto.randomUUID(),
      phase_id: parentId == null ? phaseId : null,
      parent_id: parentId,
      title,
      done: 0,
      progress: 0,
      how_to: '',
      how_done: '',
      stuck: 0,
      stuck_note: '',
      sort_order: nextOrder(siblings.map((e) => e.sort_order)),
      created_at: this.now,
      completed_at: null,
      updated_at: this.now,
      due_at: null,
      remind_at: null,
      alarm: 0,
      priority: 0,
      time_spent_ms: 0,
      timer_started_at: null,
      estimate_min: null,
      scheduled_date: null,
      scheduled_start: null,
      scheduled_minutes: null,
    };
    this.tasks.set(t.id, t);
    this.mark('tasks', t.id);
    if (parentId != null) this.syncParentDone(parentId);
    this.touchProject(this.projectOfTask(t)?.id);
    return t;
  }

  saveTask(t: Task) {
    this.mark('tasks', t.id);
    this.touchProject(this.projectOfTask(t)?.id);
  }

  /** Checking a task checks all its subtasks; a subtask change syncs its parent. */
  setDone(t: Task, done: boolean) {
    this.setDoneRecursive(t, done, done, 0);
    if (t.parent_id != null) this.syncParentDone(t.parent_id);
    this.touchProject(this.projectOfTask(t)?.id);
  }

  private setDoneRecursive(t: Task, done: boolean, cascade: boolean, depth: number) {
    t.done = done ? 1 : 0;
    t.completed_at = done ? (t.completed_at ?? this.now) : null;
    if (done) t.progress = 100;
    if (!done && t.progress === 100) t.progress = 0;
    this.mark('tasks', t.id);
    if (cascade && depth < 50) {
      for (const s of this.subtasksOf(t.id)) this.setDoneRecursive(s, done, true, depth + 1);
    }
  }

  private syncParentDone(parentId: string, depth = 0) {
    const parent = this.tasks.get(parentId);
    if (!parent || depth > 50) return;
    const subs = this.subtasksOf(parentId);
    const allDone = subs.length > 0 && subs.every((s) => s.done);
    if (!!parent.done !== allDone) {
      parent.done = allDone ? 1 : 0;
      parent.completed_at = allDone ? this.now : null;
      this.mark('tasks', parent.id);
      if (parent.parent_id != null) this.syncParentDone(parent.parent_id, depth + 1);
    }
  }

  setProgress(t: Task, progress: number) {
    t.progress = Math.max(0, Math.min(100, Math.round(progress)));
    const done = t.progress === 100;
    if (done !== !!t.done) this.setDone(t, done);
    else this.saveTask(t);
  }

  addIdea(text: string, opts: { category?: string; projectId?: string | null; draft?: boolean } = {}): Idea {
    const i: Idea = {
      id: crypto.randomUUID(),
      text,
      category: opts.category ?? '',
      project_id: opts.projectId ?? null,
      created_at: this.now,
      updated_at: this.now,
      draft: opts.draft ? 1 : 0,
      file_name: null,
      file_mime: null,
    };
    this.ideas.set(i.id, i);
    this.mark('ideas', i.id);
    return i;
  }

  saveIdea(i: Idea) {
    this.mark('ideas', i.id);
  }

  addResource(a: {
    projectId: string;
    kind: ResourceKind;
    title: string;
    value?: string;
    notes?: string;
    taskId?: string | null;
  }): Resource {
    const r: Resource = {
      id: crypto.randomUUID(),
      project_id: a.projectId,
      kind: a.kind,
      title: a.title,
      value: a.value ?? '',
      notes: a.notes ?? '',
      attach_mime: null,
      task_id: a.taskId ?? null,
      created_at: this.now,
      updated_at: this.now,
    };
    this.resources.set(r.id, r);
    this.mark('resources', r.id);
    return r;
  }

  saveResource(r: Resource) {
    this.mark('resources', r.id);
  }

  /** Adds a vault title (the secret itself stays on the phone). */
  addVaultEntry(a: { id?: string; title: string; project_id: string | null }): VaultEntry {
    const v: VaultEntry = {
      id: a.id ?? crypto.randomUUID(),
      project_id: a.project_id,
      title: a.title,
      username: '',
      secret: '',
      url: '',
      notes: '',
      created_at: this.now,
      updated_at: this.now,
    };
    this.vault.set(v.id, v);
    this.mark('vault', v.id);
    return v;
  }

  saveVaultEntry(v: VaultEntry) {
    this.mark('vault', v.id);
  }

  /** Links / files pinned to a task, newest first. */
  pinsOf(taskId: string) {
    return [...this.resources.values()]
      .filter((r) => r.task_id === taskId)
      .sort((a, b) => b.created_at - a.created_at);
  }

  deleteResource(id: string) {
    if (this.resources.has(id)) this.remove('resources', id);
  }

  deleteVaultEntry(id: string) {
    if (this.vault.has(id)) this.remove('vault', id);
  }

  savePhase(ph: Phase) {
    this.mark('phases', ph.id);
    this.touchProject(ph.project_id);
  }

  private remove(table: TableName, id: string) {
    const maps = this.maps;
    maps[table].delete(id);
    this.dirty[table].delete(id);
    this.removed.push({ table, id, deleted_at: this.now });
  }

  /** Removes a task with all its subtasks. */
  deleteTask(id: string, depth = 0) {
    if (depth < 50) for (const s of this.subtasksOf(id)) this.deleteTask(s.id, depth + 1);
    this.remove('tasks', id);
  }

  /** Removes a stage with its tasks (like the app). */
  deletePhase(id: string) {
    const ph = this.phases.get(id);
    if (!ph) return;
    for (const t of this.tasksOfPhase(id)) this.deleteTask(t.id);
    const p = this.projects.get(ph.project_id);
    if (p && p.current_phase_id === id) p.current_phase_id = null;
    this.remove('phases', id);
    this.touchProject(ph.project_id);
  }

  /** Stages of one branch ('' = main trunk), in order. */
  phasesOfBranch(projectId: string, branch: string) {
    return this.phasesOf(projectId).filter((p) => (p.branch ?? '') === branch);
  }

  /** Branch names of a project, in the order they first appear. */
  branchesOf(projectId: string) {
    const out: string[] = [];
    for (const p of this.phasesOf(projectId)) if (p.branch && !out.includes(p.branch)) out.push(p.branch);
    return out;
  }

  /**
   * Moves a stage to [index] inside its own branch. The branch keeps the
   * sort_order slots it had, so other branches are not disturbed.
   */
  movePhase(ph: Phase, index: number) {
    const group = this.phasesOfBranch(ph.project_id, ph.branch ?? '');
    const slots = group.map((g) => g.sort_order);
    const distinct = new Set(slots).size === slots.length;
    const list = group.filter((g) => g.id !== ph.id);
    list.splice(Math.max(0, Math.min(index, list.length)), 0, ph);
    list.forEach((g, i) => {
      g.sort_order = distinct ? slots[i] : i;
      this.mark('phases', g.id);
    });
    this.touchProject(ph.project_id);
  }

  renameBranch(projectId: string, from: string, to: string) {
    for (const ph of this.phasesOfBranch(projectId, from)) {
      ph.branch = to;
      this.mark('phases', ph.id);
    }
    this.touchProject(projectId);
  }

  // ------------------------------------------------------------- categories

  addCategory(name: string): string {
    const n = name.trim();
    if (n !== '' && !this.categories.includes(n)) {
      this.categories.push(n);
      this.categoriesChanged = true;
    }
    return n;
  }

  /** Renames everywhere: the managed list and every project in it. */
  renameCategory(from: string, to: string) {
    const n = to.trim();
    const i = this.categories.indexOf(from);
    if (i >= 0) {
      if (this.categories.includes(n)) this.categories.splice(i, 1);
      else this.categories[i] = n;
    } else if (!this.categories.includes(n)) this.categories.push(n);
    this.categoriesChanged = true;
    for (const p of this.projects.values()) {
      if (p.category === from) {
        p.category = n;
        this.mark('projects', p.id);
      }
    }
  }

  /** Removes a category; its projects become uncategorized (never deleted). */
  deleteCategory(name: string) {
    const i = this.categories.indexOf(name);
    if (i >= 0) this.categories.splice(i, 1);
    this.categoriesChanged = true;
    for (const p of this.projects.values()) {
      if (p.category === name) {
        p.category = '';
        this.mark('projects', p.id);
      }
    }
  }

  /** Projects per category, '' for uncategorized. */
  categoryCounts(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const p of this.projects.values()) out[p.category] = (out[p.category] ?? 0) + 1;
    return out;
  }
}
