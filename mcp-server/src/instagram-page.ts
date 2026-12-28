/// The «پیج» grid: everything a page published (also straight in the
/// Instagram app), kept fresh with an on-demand sync, with each post's
/// numbers, story insights, and trial reels kept apart.
///
/// Zernio syncs posts published outside it only every ~90 minutes, so the
/// grid asks for a sync first (at most once a minute per page; a failure
/// falls back to the stored list and says so).
///
/// Instagram reports no trial flag: a reel counts as a trial when it was
/// published as one from Projeban (marked automatically) or the user marked
/// it by hand (table ig_trial_marks). Nothing is guessed.

import { IgError, Zernio, meta, setMeta, names, projectAccounts, trialOf, type Json } from './instagram';
import { localDate, localTime } from './time';

/** Replaced in tests. */
export const timing = { pollMs: 1000, polls: 6 };

const SYNC_GAP_MS = 60_000;
/** A page not synced for this long is shown as overdue. */
const SYNC_OVERDUE_MS = 3 * 3600_000;

export type GridKind = 'post' | 'reel' | 'carousel' | 'story';

export interface ExtPost {
  id?: string;
  platformPostId?: string;
  platformPostUrl?: string | null;
  content?: string | null;
  publishedAt?: string | null;
  mediaType?: string | null;
  mediaProductType?: string | null;
  thumbnailUrl?: string | null;
  mediaItems?: { type: string; url?: string | null; thumbnail?: string | null }[];
}

/** A post's kind as Instagram shows it: stories are stories, not reels or posts. */
export function extKind(p: ExtPost): GridKind {
  const product = (p.mediaProductType ?? '').toUpperCase();
  if (product === 'STORY' || /instagram\.com\/stories\//.test(p.platformPostUrl ?? '')) return 'story';
  if (product === 'REELS') return 'reel';
  if (p.mediaType === 'carousel' || (p.mediaItems?.length ?? 0) > 1) return 'carousel';
  if (p.mediaType === 'video') return 'reel';
  return 'post';
}

// ------------------------------------------------------------------ sync

interface SyncState {
  /** Last attempt (ms). */
  at: number;
  ok: boolean;
  error?: string | null;
  /** Last successful sync (ms). */
  done_at?: number | null;
}

async function syncState(db: D1Database, accountId: string): Promise<SyncState | null> {
  const raw = await meta(db, `ig_sync:${accountId}`);
  try {
    return raw ? (JSON.parse(raw) as SyncState) : null;
  } catch {
    return null;
  }
}

const sleep = (ms: number) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());

/**
 * Asks the publishing service to fetch the page's latest posts from
 * Instagram now. At most once a minute per page; never throws.
 */
export async function syncAccount(db: D1Database, z: Zernio, accountId: string, now = Date.now()): Promise<SyncState> {
  const prev = await syncState(db, accountId);
  if (prev && now - prev.at < SYNC_GAP_MS) return prev;
  let state: SyncState;
  try {
    let job = await z.req<{ id?: string; status?: string; errors?: { message?: string }[] }>(
      'POST',
      `/accounts/${encodeURIComponent(accountId)}/external-posts/syncs`,
      { body: {} },
    );
    for (let i = 0; i < timing.polls && job?.id && (job.status === 'queued' || job.status === 'running'); i++) {
      await sleep(timing.pollMs);
      job = await z.req('GET', `/jobs/${encodeURIComponent(job.id)}`);
    }
    if (job?.status === 'failed') throw new IgError(job.errors?.[0]?.message ?? 'the sync failed');
    state = { at: now, ok: true, error: null, done_at: Date.now() };
  } catch (e) {
    state = { at: now, ok: false, error: (e as Error).message.replace(/^Instagram service: /, ''), done_at: prev?.done_at ?? null };
  }
  await setMeta(db, `ig_sync:${accountId}`, JSON.stringify(state));
  return state;
}

function syncJson(states: (SyncState | null)[], tz: string, now = Date.now()): Json {
  const done = states.map((s) => s?.done_at ?? null);
  // The oldest page decides: one stale page makes the grid stale.
  const oldest = done.some((d) => d == null) ? null : Math.min(...(done as number[]));
  const failed = states.find((s) => s && !s.ok);
  return {
    last_sync_at: oldest == null ? null : new Date(oldest).toISOString(),
    last_sync_time: oldest == null ? null : localTime(oldest, tz),
    last_sync_date: oldest == null ? null : localDate(oldest, tz),
    ok: !failed,
    error: failed?.error ?? null,
    overdue: oldest == null || now - oldest > SYNC_OVERDUE_MS,
  };
}

// --------------------------------------------------------------- metrics

/** Zernio metric → our name. */
const METRICS: [string, string][] = [
  ['views', 'views'],
  ['reach', 'reach'],
  ['likes', 'likes'],
  ['comments', 'comments'],
  ['shares', 'shares'],
  ['saves', 'saves'],
  ['engagementRate', 'engagement_rate'],
  ['follows', 'follows'],
  ['profileViews', 'profile_views'],
  ['averageWatchTime', 'avg_watch_ms'],
  ['skipRate', 'skip_rate'],
];
export const METRIC_NAMES = METRICS.map(([, n]) => n);

export type Metrics = Record<string, number | null>;

/** A metric the platform has not reported is null, never 0. */
export function metricsJson(raw: Json | null | undefined): Metrics {
  const out: Metrics = {};
  for (const [z, n] of METRICS) {
    const v = raw?.[z];
    out[n] = typeof v === 'number' && Number.isFinite(v) ? v : null;
  }
  return out;
}

/** Stored numbers of posts by their Instagram ids, 100 at a time. */
export async function metricsFor(z: Zernio, ids: string[]): Promise<Map<string, { metrics: Metrics; at: string | null }>> {
  const out = new Map<string, { metrics: Metrics; at: string | null }>();
  const unique = [...new Set(ids.filter(Boolean))];
  for (let i = 0; i < unique.length; i += 100) {
    const r = await z.req<{ data: { platformPostId?: string; lastSyncedAt?: string | null; metrics?: Json | null }[] }>('GET', '/metrics/posts', {
      query: { platformPostId: unique.slice(i, i + 100).join(','), metrics: METRICS.map(([m]) => m).join(',') },
    });
    for (const row of r.data ?? []) {
      if (!row.platformPostId) continue;
      out.set(row.platformPostId, { metrics: metricsJson(row.metrics), at: row.lastSyncedAt ?? null });
    }
  }
  return out;
}

// ----------------------------------------------------------- trial marks

export interface TrialMark {
  account_id: string;
  platform_post_id: string;
  source: 'auto' | 'manual';
  graduation_strategy: string | null;
  marked_at: number;
  graduated_at: number | null;
}

export async function trialMarks(db: D1Database, accountIds: string[]): Promise<Map<string, TrialMark>> {
  const out = new Map<string, TrialMark>();
  if (accountIds.length === 0) return out;
  const qs = accountIds.map((_, i) => `?${i + 1}`).join(',');
  const r = await db
    .prepare(`SELECT * FROM ig_trial_marks WHERE account_id IN (${qs})`)
    .bind(...accountIds)
    .all<TrialMark>();
  for (const m of r.results ?? []) out.set(m.platform_post_id, m);
  return out;
}

function trialJson(m: TrialMark | undefined, tz: string): Json | null {
  if (!m) return null;
  return {
    source: m.source,
    strategy: m.graduation_strategy === 'SS_PERFORMANCE' ? 'performance' : m.graduation_strategy === 'MANUAL' ? 'manual' : null,
    marked_at: new Date(m.marked_at).toISOString(),
    graduated: m.graduated_at != null,
    graduated_date: m.graduated_at == null ? null : localDate(m.graduated_at, tz),
  };
}

/**
 * Marks (or unmarks) a published reel as a trial, on the user's word, and
 * records when they graduated it in the Instagram app.
 */
export async function markTrial(
  db: D1Database,
  tz: string,
  o: { accountId: string; postId: string; on: boolean; graduated?: boolean | null; strategy?: string | null },
  now = Date.now(),
): Promise<Json> {
  if (!o.postId.trim()) throw new IgError('post_id is required');
  if (!o.on) {
    await db.prepare(`DELETE FROM ig_trial_marks WHERE account_id = ?1 AND platform_post_id = ?2`).bind(o.accountId, o.postId).run();
    return { post_id: o.postId, account_id: o.accountId, trial: null };
  }
  const strategy = o.strategy === 'performance' ? 'SS_PERFORMANCE' : o.strategy === 'manual' ? 'MANUAL' : null;
  await db
    .prepare(
      `INSERT INTO ig_trial_marks (account_id, platform_post_id, source, graduation_strategy, marked_at, graduated_at)
       VALUES (?1, ?2, 'manual', ?3, ?4, ?5)
       ON CONFLICT(account_id, platform_post_id) DO UPDATE SET
         graduation_strategy = COALESCE(excluded.graduation_strategy, ig_trial_marks.graduation_strategy),
         graduated_at = CASE WHEN ?6 = 1 THEN excluded.graduated_at ELSE ig_trial_marks.graduated_at END`,
    )
    .bind(o.accountId, o.postId, strategy, now, o.graduated ? now : null, o.graduated != null ? 1 : 0)
    .run();
  const m = (await trialMarks(db, [o.accountId])).get(o.postId);
  return { post_id: o.postId, account_id: o.accountId, trial: trialJson(m, tz) };
}

/**
 * Trial reels published from Projeban mark themselves once Instagram gave
 * them an id: reads the page's recently published posts.
 */
export async function autoMarkTrials(db: D1Database, z: Zernio, accountId: string, now = Date.now()): Promise<number> {
  const r = await z.req<{ data: { platforms?: { platform: string; accountId: string; platformPostId?: string | null; platformOptions?: Json | null }[] }[] }>(
    'GET',
    '/posts',
    { query: { accountId, status: 'published', sort: 'scheduled-desc', limit: 50, include: 'platformOptions' } },
  );
  let n = 0;
  for (const p of r.data ?? []) {
    const ig = p.platforms?.find((x) => x.platform === 'instagram' && x.accountId === accountId);
    const trial = trialOf(ig as Parameters<typeof trialOf>[0]);
    if (!ig?.platformPostId || !trial) continue;
    const res = await db
      .prepare(
        `INSERT OR IGNORE INTO ig_trial_marks (account_id, platform_post_id, source, graduation_strategy, marked_at, graduated_at)
         VALUES (?1, ?2, 'auto', ?3, ?4, NULL)`,
      )
      .bind(accountId, ig.platformPostId, trial === 'performance' ? 'SS_PERFORMANCE' : 'MANUAL', now)
      .run();
    n += res.meta?.changes ?? 0;
  }
  return n;
}

// ------------------------------------------------------------------ grid

function postJson(p: ExtPost, accountId: string, page: string | null): Json {
  const media = (p.mediaItems ?? []).map((m) => ({ type: m.type === 'video' ? 'video' : 'image', url: m.url ?? null, thumbnail: m.thumbnail ?? null }));
  return {
    post_id: p.platformPostId ?? null,
    account_id: accountId,
    page,
    kind: extKind(p),
    caption: p.content ?? '',
    at: p.publishedAt ?? null,
    url: p.platformPostUrl ?? null,
    thumbnail: p.thumbnailUrl ?? media[0]?.thumbnail ?? media[0]?.url ?? null,
    media,
  };
}

const KIND_FILTERS = ['post', 'reel', 'carousel', 'story', 'trial'];

/**
 * Everything a page has published (also outside Projeban), newest first,
 * like its Instagram profile, each post with its numbers (null: not
 * reported yet) and whether it is a trial reel. The first page syncs first.
 */
export async function pagePosts(
  db: D1Database,
  tz: string,
  o: { projectId?: string | null; accountId?: string | null; cursor?: string; kind?: string; sync?: boolean },
): Promise<Json> {
  if (o.kind && !KIND_FILTERS.includes(o.kind)) throw new IgError(`kind must be one of: ${KIND_FILTERS.join(', ')}`);
  const z = await Zernio.load(db);
  const ids = await projectAccounts(db, o.projectId ?? null, o.accountId);
  const n = await names(db);
  const first = !o.cursor;
  const states = await Promise.all(
    ids.map((a) => (first && o.sync !== false ? syncAccount(db, z, a) : syncState(db, a))),
  );
  if (first) await Promise.all(ids.map((a) => autoMarkTrials(db, z, a).catch(() => 0)));
  const out: Json[] = [];
  let next: string | null = null;
  const lists = await Promise.all(
    ids.map((accountId) =>
      z.req<{ data: ExtPost[]; pagination?: { nextCursor?: string | null; hasMore?: boolean } }>('GET', '/external-posts', {
        query: { accountId, includeZernioPosts: 'true', limit: 24, cursor: ids.length === 1 ? o.cursor : undefined },
      }),
    ),
  );
  lists.forEach((r, i) => {
    for (const p of r.data ?? []) out.push(postJson(p, ids[i], n.get(ids[i]) ?? null));
    if (ids.length === 1 && r.pagination?.hasMore) next = r.pagination.nextCursor ?? null;
  });
  const marks = await trialMarks(db, ids);
  let metricsError: string | null = null;
  const m = await metricsFor(
    z,
    out.map((p) => p.post_id as string),
  ).catch((e: Error) => {
    metricsError = e.message.replace(/^Instagram service: /, '');
    return new Map<string, { metrics: Metrics; at: string | null }>();
  });
  for (const p of out) {
    const id = p.post_id as string;
    p.trial = trialJson(marks.get(id), tz);
    const got = m.get(id);
    p.metrics = got?.metrics ?? null;
    p.metrics_at = got?.at ?? null;
  }
  out.sort((a, b) => String(b.at ?? '').localeCompare(String(a.at ?? '')));
  const shown = !o.kind ? out : o.kind === 'trial' ? out.filter((p) => p.trial) : out.filter((p) => p.kind === o.kind);
  return { posts: shown, next_cursor: next, sync: syncJson(states, tz), metrics_error: metricsError, timezone: tz };
}

/** Story navigation numbers are only known while the story is live or from Meta's end-of-story report. */
const STORY_NAV = ['navigation', 'tapsForward', 'tapsBack', 'exits', 'swipesForward'];
const STORY_METRICS: [string, string][] = [
  ['views', 'views'],
  ['reach', 'reach'],
  ['comments', 'replies'],
  ['shares', 'shares'],
  ['follows', 'follows'],
  ['profileViews', 'profile_views'],
  ['navigation', 'navigation'],
  ['tapsForward', 'taps_forward'],
  ['tapsBack', 'taps_back'],
  ['exits', 'exits'],
  ['swipesForward', 'swipes_forward'],
];

/**
 * One post's numbers for its detail sheet; a story also gets its story
 * insights (live while it is up, Zernio's last reading after).
 */
export async function postStats(
  db: D1Database,
  tz: string,
  o: { accountId: string; postId: string; story?: boolean },
): Promise<Json> {
  if (!o.postId.trim()) throw new IgError('post_id is required');
  const z = await Zernio.load(db);
  const m = (await metricsFor(z, [o.postId])).get(o.postId);
  let story: Json | null = null;
  if (o.story) {
    try {
      const r = await z.req<{ data: { metrics?: Json }[]; meta?: { source?: string } }>('GET', '/metrics/insights', {
        query: { accountId: o.accountId, platformPostId: o.postId },
      });
      const raw = r.data?.[0]?.metrics ?? {};
      const source = r.meta?.source ?? null;
      const known = source === 'live' || source === 'cached';
      const s: Metrics = {};
      for (const [k, name] of STORY_METRICS) {
        const v = raw[k];
        s[name] = typeof v === 'number' && (known || !STORY_NAV.includes(k)) ? v : null;
      }
      story = { ...s, source };
    } catch (e) {
      story = { error: (e as Error).message.replace(/^Instagram service: /, '') };
    }
  }
  const mark = (await trialMarks(db, [o.accountId])).get(o.postId);
  return {
    post_id: o.postId,
    account_id: o.accountId,
    metrics: m?.metrics ?? null,
    metrics_at: m?.at ?? null,
    story,
    trial: trialJson(mark, tz),
  };
}

// ---------------------------------------------------------- trial stats

/** Rates and averages are averaged; counts are summed. */
const AVERAGED = new Set(['engagement_rate', 'avg_watch_ms', 'skip_rate']);

export function summarize(posts: { metrics: Metrics | null }[]): Json {
  const totals: Record<string, number | null> = {};
  const averages: Record<string, number | null> = {};
  for (const name of METRIC_NAMES) {
    const vals = posts.map((p) => p.metrics?.[name]).filter((v): v is number => typeof v === 'number');
    const sum = vals.reduce((a, b) => a + b, 0);
    totals[name] = vals.length === 0 || AVERAGED.has(name) ? null : sum;
    averages[name] = vals.length === 0 ? null : Math.round((sum / vals.length) * 100) / 100;
  }
  return {
    count: posts.length,
    collecting: posts.filter((p) => p.metrics == null || p.metrics.views == null).length,
    totals,
    averages,
  };
}

/**
 * Trial reels beside normal reels over the last [days] days: each trial's
 * numbers (most viewed first), and totals and averages of both groups.
 */
export async function trialStats(
  db: D1Database,
  tz: string,
  o: { projectId?: string | null; accountId?: string | null; days?: number },
): Promise<Json> {
  const z = await Zernio.load(db);
  const ids = await projectAccounts(db, o.projectId ?? null, o.accountId);
  const days = Math.min(Math.max(o.days ?? 90, 7), 365);
  const now = Date.now();
  const from = localDate(now - days * 86400_000, tz);
  const to = localDate(now, tz);
  const n = await names(db);
  await Promise.all(ids.map((a) => autoMarkTrials(db, z, a).catch(() => 0)));
  const reels: Json[] = [];
  for (const accountId of ids) {
    let cursor: string | undefined;
    for (let page = 0; page < 5; page++) {
      const r = await z.req<{ data: ExtPost[]; pagination?: { nextCursor?: string | null; hasMore?: boolean } }>('GET', '/external-posts', {
        query: { accountId, includeZernioPosts: 'true', limit: 100, fromDate: from, toDate: to, timezone: tz, cursor },
      });
      for (const p of r.data ?? []) {
        if (extKind(p) !== 'reel' || reels.some((x) => x.post_id === p.platformPostId)) continue;
        reels.push(postJson(p, accountId, n.get(accountId) ?? null));
      }
      if (!r.pagination?.hasMore || !r.pagination.nextCursor) break;
      cursor = r.pagination.nextCursor;
    }
  }
  const marks = await trialMarks(db, ids);
  const m = await metricsFor(
    z,
    reels.map((p) => p.post_id as string),
  );
  for (const p of reels) {
    const id = p.post_id as string;
    p.trial = trialJson(marks.get(id), tz);
    p.metrics = m.get(id)?.metrics ?? null;
  }
  const trial = reels.filter((p) => p.trial) as (Json & { metrics: Metrics | null })[];
  const normal = reels.filter((p) => !p.trial) as (Json & { metrics: Metrics | null })[];
  trial.sort((a, b) => (b.metrics?.views ?? -1) - (a.metrics?.views ?? -1));
  return {
    from,
    to,
    days,
    timezone: tz,
    trial: { ...summarize(trial), posts: trial },
    normal: summarize(normal),
    note: 'Instagram reports no trial flag: trials are the reels published as trials from Projeban and the ones marked by hand.',
  };
}
