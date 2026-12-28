/// Instagram for each project, through Zernio (https://docs.zernio.com).
///
/// One Zernio API key, sent once by the phone, stays on this server
/// (meta 'zernio_key'); neither the MCP URL nor the app's screens show it.
/// Pages are connected to the Zernio profile and linked to projects here
/// (table ig_accounts); a project can hold several pages and a page can be
/// in several projects. Posts live in Zernio: the queue, edits, the inbox
/// and comments are read and written there live.
///
/// Safety: a post created over MCP waits for approval on the phone unless
/// the user turned on "publish from MCP without approval"
/// (meta 'ig_mcp_direct'). Approving is a phone-only call (X-Device-Key).

import { localDate, localTime, isValidDate, parseHhMm, hhmm, DEFAULT_TZ } from './time';
import { MONTHLY_AUTOMATION_RUNS, recyclingBody } from './instagram-auto';

export const ZERNIO_API = 'https://api.zernio.com/v2';
export const ZERNIO_API_V1 = 'https://zernio.com/api/v1';

/** Free tier facts shown with the live counters (Zernio pricing, 2026-12). */
export const FREE_ACCOUNTS = 2;
export const DAILY_POST_CAP = 100;
export const INBOX_MONTHLY_MESSAGES = 10_000;
export const API_REQUESTS_PER_MINUTE = 60;

export const POST_KINDS = ['post', 'reel', 'story', 'carousel'] as const;
export type PostKind = (typeof POST_KINDS)[number];

/** Replaced in tests. */
export const net = { fetch: (input: RequestInfo, init?: RequestInit) => fetch(input, init) };

export class IgError extends Error {}

export type Json = Record<string, unknown>;

// ------------------------------------------------------------- settings

export async function meta(db: D1Database, key: string): Promise<string | null> {
  const r = await db.prepare(`SELECT value FROM meta WHERE key = ?1`).bind(key).first<{ value: string }>();
  return r?.value == null ? null : String(r.value);
}

export async function setMeta(db: D1Database, key: string, value: string | null) {
  if (value == null) await db.prepare(`DELETE FROM meta WHERE key = ?1`).bind(key).run();
  else
    await db
      .prepare(`INSERT INTO meta (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
      .bind(key, value)
      .run();
}

export async function mcpDirect(db: D1Database): Promise<boolean> {
  return (await meta(db, 'ig_mcp_direct')) === '1';
}

export async function setMcpDirect(db: D1Database, on: boolean) {
  await setMeta(db, 'ig_mcp_direct', on ? '1' : null);
}

/** Whether [tz] is an IANA time zone name this runtime knows. */
export function isTimeZone(tz: unknown): tz is string {
  if (typeof tz !== 'string' || tz.trim() === '') return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz.trim() });
    return true;
  } catch {
    return false;
  }
}

/**
 * The time zone Instagram dates and times are read and written in: the one
 * given with the call, else the one set in the app (meta 'ig_timezone'),
 * else the server's (Asia/Tehran). Never the phone's clock.
 */
export async function igTimeZone(db: D1Database, given: unknown, fallback: string): Promise<string> {
  if (given != null && given !== '') {
    if (!isTimeZone(given)) throw new IgError(`Unknown time zone "${String(given)}"; use an IANA name such as Asia/Tehran.`);
    return given.trim();
  }
  const saved = await meta(db, 'ig_timezone');
  return isTimeZone(saved) ? saved : isTimeZone(fallback) ? fallback : DEFAULT_TZ;
}

/** Sets the Instagram time zone (null: back to the server's default). */
export async function setTimeZone(db: D1Database, tz: unknown, fallback: string): Promise<Json> {
  if (tz != null && tz !== '' && !isTimeZone(tz)) {
    throw new IgError(`Unknown time zone "${String(tz)}"; use an IANA name such as Asia/Tehran.`);
  }
  await setMeta(db, 'ig_timezone', tz == null || tz === '' ? null : (tz as string).trim());
  return timeNow(await igTimeZone(db, null, fallback));
}

/** The current date and time in [tz]. */
export function timeNow(tz: string, now = Date.now()): Json {
  return { timezone: tz, today: localDate(now, tz), now: localTime(now, tz) };
}

// ---------------------------------------------------------------- client

export class Zernio {
  constructor(
    private readonly key: string,
    readonly profileId: string,
  ) {}

  static async load(db: D1Database): Promise<Zernio> {
    const key = await meta(db, 'zernio_key');
    const profile = await meta(db, 'zernio_profile');
    if (!key || !profile) {
      throw new IgError('Instagram is not set up yet: enter the Zernio API key in the app (Settings › Instagram).');
    }
    return new Zernio(key, profile);
  }

  async req<T = Json>(method: string, path: string, opts: { query?: Json; body?: unknown; v1?: boolean } = {}): Promise<T> {
    const url = new URL((opts.v1 ? ZERNIO_API_V1 : ZERNIO_API) + path);
    for (const [k, v] of Object.entries(opts.query ?? {})) if (v != null && v !== '') url.searchParams.set(k, String(v));
    const headers: Record<string, string> = { Authorization: `Bearer ${this.key}`, Accept: 'application/json' };
    if (opts.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      if (method === 'POST') headers['Idempotency-Key'] = crypto.randomUUID();
    }
    const r = await net.fetch(url.toString(), {
      method,
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
    const text = await r.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!r.ok) {
      const err = (data as { error?: { message?: string; code?: string } | string } | null)?.error;
      const msg = typeof err === 'string' ? err : (err?.message ?? `HTTP ${r.status}`);
      if (r.status === 401) throw new IgError('The Zernio API key was refused; enter a new one in the app.');
      if (r.status === 429) throw new IgError('Zernio rate limit reached (60 requests a minute); try again in a minute.');
      throw new IgError(`Instagram service: ${msg}`);
    }
    return data as T;
  }
}

/** Checks a key and stores it with the default profile. */
export async function setKey(db: D1Database, key: unknown): Promise<Json> {
  if (typeof key !== 'string' || !/^sk_[A-Za-z0-9]{20,}$/.test(key.trim())) {
    throw new IgError('That does not look like a Zernio API key (it starts with sk_).');
  }
  const k = key.trim();
  const z = new Zernio(k, '');
  const profiles = await z.req<{ data: { id: string; isDefault?: boolean; name?: string }[] }>('GET', '/profiles', {
    query: { limit: 50 },
  });
  const p = profiles.data.find((x) => x.isDefault) ?? profiles.data[0];
  let profileId = p?.id;
  if (!profileId) {
    const created = await z.req<{ id: string }>('POST', '/profiles', { body: { name: 'Projeban' } });
    profileId = created.id;
  }
  await setMeta(db, 'zernio_key', k);
  await setMeta(db, 'zernio_profile', profileId);
  return { ok: true };
}

export async function clearKey(db: D1Database) {
  await setMeta(db, 'zernio_key', null);
  await setMeta(db, 'zernio_profile', null);
}

export async function configured(db: D1Database): Promise<boolean> {
  return (await meta(db, 'zernio_key')) != null;
}

// -------------------------------------------------------------- accounts

interface ZAccount {
  id: string;
  platform: string;
  username?: string;
  displayName?: string;
  profilePicture?: string;
  status?: string;
  needsReconnection?: boolean;
  followersCount?: number;
  profileUrl?: string;
}

interface Link {
  project_id: string;
  account_id: string;
  username: string;
  display_name: string;
  picture: string;
  added_at: number;
}

async function zAccounts(z: Zernio): Promise<ZAccount[]> {
  const r = await z.req<{ data: ZAccount[] }>('GET', '/accounts', { query: { platform: 'instagram', limit: 100 } });
  return r.data;
}

function accountJson(a: ZAccount | undefined, l?: Link): Json {
  return {
    account_id: a?.id ?? l?.account_id,
    username: a?.username ?? l?.username ?? '',
    name: a?.displayName ?? l?.display_name ?? '',
    picture: a?.profilePicture ?? l?.picture ?? '',
    followers: a?.followersCount ?? null,
    url: a?.profileUrl ?? (a?.username ? `https://instagram.com/${a.username}` : null),
    connected: a != null && a.status !== 'disconnected' && !a.needsReconnection,
  };
}

export async function links(db: D1Database, projectId?: string | null): Promise<Link[]> {
  const q = projectId
    ? db.prepare(`SELECT * FROM ig_accounts WHERE project_id = ?1 ORDER BY added_at`).bind(projectId)
    : db.prepare(`SELECT * FROM ig_accounts ORDER BY added_at`);
  return (await q.all<Link>()).results;
}

/** Pages of a project, and the connected pages not in it yet. */
export async function listAccounts(db: D1Database, projectId: string): Promise<Json> {
  const z = await Zernio.load(db);
  const all = await zAccounts(z);
  const mine = await links(db, projectId);
  const ids = new Set(mine.map((l) => l.account_id));
  return {
    project_id: projectId,
    accounts: mine.map((l) => accountJson(all.find((a) => a.id === l.account_id), l)),
    available: all.filter((a) => !ids.has(a.id)).map((a) => accountJson(a)),
  };
}

export async function linkAccount(db: D1Database, projectId: string, accountId: string): Promise<Json> {
  const z = await Zernio.load(db);
  const a = (await zAccounts(z)).find((x) => x.id === accountId);
  if (!a) throw new IgError(`No connected Instagram page with id ${accountId}`);
  await db
    .prepare(
      `INSERT INTO ig_accounts (project_id, account_id, username, display_name, picture, added_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6)
       ON CONFLICT(project_id, account_id) DO UPDATE SET username = excluded.username,
         display_name = excluded.display_name, picture = excluded.picture`,
    )
    .bind(projectId, a.id, a.username ?? '', a.displayName ?? '', a.profilePicture ?? '', Date.now())
    .run();
  return accountJson(a);
}

export async function unlinkAccount(db: D1Database, projectId: string, accountId: string): Promise<Json> {
  const r = await db.prepare(`DELETE FROM ig_accounts WHERE project_id = ?1 AND account_id = ?2`).bind(projectId, accountId).run();
  return { removed: r.meta.changes > 0 };
}

const CONNECT_TTL_MS = 30 * 60 * 1000;

/**
 * Instagram's own sign-in page for adding a page to [projectId]. Instagram
 * sends the browser back to /ig/connected here, which links the new page.
 */
export async function connectUrl(db: D1Database, projectId: string, origin: string): Promise<Json> {
  const z = await Zernio.load(db);
  const nonce = crypto.randomUUID().replace(/-/g, '');
  await db.prepare(`DELETE FROM meta WHERE key LIKE 'ig_connect:%' AND json_extract(value, '$.exp') < ?1`).bind(Date.now()).run();
  await setMeta(db, `ig_connect:${nonce}`, JSON.stringify({ project_id: projectId, exp: Date.now() + CONNECT_TTL_MS }));
  const redirect = `${origin}/ig/connected?n=${nonce}`;
  const r = await z.req<{ authUrl: string }>('GET', '/connect/instagram', {
    v1: true,
    query: { profileId: z.profileId, redirect_url: redirect },
  });
  return { url: r.authUrl, expires_in_minutes: CONNECT_TTL_MS / 60000 };
}

/** Where Instagram sends the browser back. No token: the nonce proves it. */
export async function connected(db: D1Database, url: URL): Promise<Response> {
  const nonce = url.searchParams.get('n') ?? '';
  const raw = /^[a-f0-9]{32}$/.test(nonce) ? await meta(db, `ig_connect:${nonce}`) : null;
  const page = (title: string, body: string) =>
    new Response(
      `<!doctype html><html lang="fa" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
        `<title>${title}</title><body style="font-family:Tahoma,sans-serif;text-align:center;padding:48px 24px;color:#1f2937">` +
        `<h2>${title}</h2><p>${body}</p></body></html>`,
      { headers: { 'Content-Type': 'text/html; charset=utf-8' } },
    );
  if (!raw) return page('لینک منقضی شده', 'از داخل پروژه‌بان دوباره «افزودن اینستاگرام» را بزن.');
  const { project_id, exp } = JSON.parse(raw) as { project_id: string; exp: number };
  if (exp < Date.now()) return page('لینک منقضی شده', 'از داخل پروژه‌بان دوباره «افزودن اینستاگرام» را بزن.');
  const error = url.searchParams.get('error');
  const accountId = url.searchParams.get('accountId');
  if (error || !accountId) return page('اتصال انجام نشد', 'اجازهٔ اینستاگرام داده نشد. دوباره امتحان کن.');
  await setMeta(db, `ig_connect:${nonce}`, null);
  let username = url.searchParams.get('username') ?? '';
  try {
    const a = await linkAccount(db, project_id, accountId);
    username = String(a.username || username);
  } catch {
    await db
      .prepare(
        `INSERT OR IGNORE INTO ig_accounts (project_id, account_id, username, added_at) VALUES (?1, ?2, ?3, ?4)`,
      )
      .bind(project_id, accountId, username, Date.now())
      .run();
  }
  return page('اینستاگرام وصل شد', `${username ? '@' + username + ' ' : ''}به پروژه اضافه شد. به پروژه‌بان برگرد.`);
}

/** The project's page ids; one account_id narrows to it (and checks it). */
export async function projectAccounts(db: D1Database, projectId: string | null, accountId?: string | null): Promise<string[]> {
  if (accountId) {
    if (projectId) {
      const ok = (await links(db, projectId)).some((l) => l.account_id === accountId);
      if (!ok) throw new IgError('That Instagram page is not in this project; add it first.');
    }
    return [accountId];
  }
  if (!projectId) throw new IgError('Give project_id or account_id.');
  const ids = (await links(db, projectId)).map((l) => l.account_id);
  if (ids.length === 0) throw new IgError('This project has no Instagram page yet.');
  return ids;
}

// ---------------------------------------------------------------- limits

export async function limits(db: D1Database, projectId?: string | null): Promise<Json> {
  const z = await Zernio.load(db);
  const ls = await links(db, projectId ?? null);
  const seen = new Map<string, string>();
  for (const l of ls) seen.set(l.account_id, l.username);
  // All at once: the page opens as fast as the slowest read.
  const [usage, perAccount] = await Promise.all([
    z.req<{
      planName?: string;
      connectedAccounts?: number;
      currentPeriod?: { messages?: number; automationRuns?: number };
    }>('GET', '/usage'),
    Promise.all(
      [...seen].map(async ([id, username]) => {
        try {
          const d = await z.req<{ used: number; limit: number; remaining: number; resetsAt: string }>(
            'GET',
            `/accounts/${encodeURIComponent(id)}/daily-post-usage`,
          );
          return { account_id: id, username, posts_today: d.used, daily_cap: d.limit, remaining_today: d.remaining, resets_at: d.resetsAt };
        } catch {
          return { account_id: id, username, posts_today: null, daily_cap: DAILY_POST_CAP, remaining_today: null };
        }
      }),
    ),
  ]);
  const connectedCount = usage.connectedAccounts ?? 0;
  const messages = usage.currentPeriod?.messages ?? 0;
  const runs = usage.currentPeriod?.automationRuns ?? 0;
  return {
    plan: usage.planName ?? null,
    connected_accounts: connectedCount,
    free_accounts: FREE_ACCOUNTS,
    free_accounts_left: Math.max(0, FREE_ACCOUNTS - connectedCount),
    messages_this_month: messages,
    inbox_monthly_messages: INBOX_MONTHLY_MESSAGES,
    messages_left: Math.max(0, INBOX_MONTHLY_MESSAGES - messages),
    automation_runs_this_month: runs,
    automation_runs_monthly: MONTHLY_AUTOMATION_RUNS,
    automation_runs_left: Math.max(0, MONTHLY_AUTOMATION_RUNS - runs),
    api_requests_per_minute: API_REQUESTS_PER_MINUTE,
    accounts: perAccount,
  };
}

// ----------------------------------------------------------------- posts

interface ZPost {
  id: string;
  status: string;
  content?: string | null;
  scheduledFor?: string | null;
  mediaItems?: { type: string; url?: string; thumbnail?: string }[];
  platforms?: {
    platform: string;
    accountId: string;
    status?: string;
    platformPostUrl?: string | null;
    platformError?: { message?: string | null } | null;
    errorMessage?: string | null;
    platformPostId?: string | null;
    isTrialReel?: boolean;
    platformOptions?: { contentType?: string; thumbnailUrl?: string; trialParams?: { graduationStrategy?: string } } & Json | null;
  }[];
  isTrialReel?: boolean;
  metadata?: Json | null;
  recycling?: { enabled?: boolean; gap?: number; gapFreq?: string; expireCount?: number | null } | null;
}

export interface PostInput {
  kind?: PostKind;
  caption?: string;
  media?: { url: string; type?: string }[];
  date?: string;
  time?: string;
  /** Re-post every [every] weeks/months, [times] times (null: until turned off). */
  recycle?: { every?: number; unit?: string; times?: number | null } | null;
  /** Reels: a separate cover picture (an uploaded image's url); null removes it. */
  cover?: string | null;
  /** Reels: publish as a trial reel (shown to non-followers first); null makes it a normal reel. */
  trial?: Trial | null;
}

export const TRIALS = ['manual', 'performance'] as const;
export type Trial = (typeof TRIALS)[number];
const GRADUATION: Record<Trial, string> = { manual: 'MANUAL', performance: 'SS_PERFORMANCE' };

/** What a stored post asked for: a trial reel graduated by hand or by Instagram, or none. */
export function trialOf(ig: { isTrialReel?: boolean; platformOptions?: { trialParams?: { graduationStrategy?: string } } | null } | undefined): Trial | null {
  const g = ig?.platformOptions?.trialParams?.graduationStrategy;
  if (g === 'MANUAL') return 'manual';
  if (g === 'SS_PERFORMANCE') return 'performance';
  return null;
}

function checkTrial(trial: unknown, kind: PostKind | undefined) {
  if (trial == null) return;
  if (!TRIALS.includes(trial as Trial)) throw new IgError(`trial must be one of: ${TRIALS.join(', ')}`);
  if (kind && kind !== 'reel') throw new IgError('A trial is only for reels (exactly one video).');
}

/**
 * The Instagram entry of a post. Options merge: a trial reel with a cover
 * sends both; [base] keeps the other options a stored post already has.
 */
export function igEntry(accountId: string, kind: PostKind, cover?: string | null, trial?: Trial | null, base?: Json | null): Json {
  if (kind === 'story') return { platform: 'instagram', accountId, platformOptions: { contentType: 'story' } };
  const opts: Json = { ...(base ?? {}) };
  delete opts.contentType;
  delete opts.thumbnailUrl;
  delete opts.trialParams;
  if (kind === 'reel' && cover) opts.thumbnailUrl = cover;
  if (kind === 'reel' && trial) opts.trialParams = { graduationStrategy: GRADUATION[trial] };
  return Object.keys(opts).length > 0 ? { platform: 'instagram', accountId, platformOptions: opts } : { platform: 'instagram', accountId };
}

function checkCover(cover: unknown, kind: PostKind | undefined) {
  if (cover == null) return;
  if (typeof cover !== 'string' || !/^https:\/\//.test(cover)) throw new IgError('cover must be an https link to an image');
  if (kind && kind !== 'reel') throw new IgError('A cover is only for reels.');
}

/** Files already in the publishing service's own storage. */
const OWN_STORAGE = /^https:\/\/media\.zernio\.com\//;
const COVER_TYPES = ['image/jpeg', 'image/png'];
const COVER_MAX_BYTES = 8 * 1024 * 1024;

/**
 * Copies a cover picture from any link into the publishing service's
 * storage (as the app's upload does), so Instagram can always fetch it.
 * Throws a clear error when the link is not a JPEG/PNG picture it can read.
 */
export async function rehostCover(z: Zernio, cover: string): Promise<string> {
  if (OWN_STORAGE.test(cover)) return cover;
  let r: Response;
  try {
    r = await fetchMedia(mediaUrl(cover));
  } catch (e) {
    throw new IgError(`Cover not saved: its link could not be opened (${String(e)}).`);
  }
  const type = (r.headers.get('Content-Type') ?? '').split(';')[0].trim().toLowerCase();
  if (!r.ok) throw new IgError(`Cover not saved: its link answered HTTP ${r.status}. Give a public JPEG or PNG link.`);
  if (!COVER_TYPES.includes(type)) {
    throw new IgError(`Cover not saved: the link is "${type || 'unknown'}", not a JPEG or PNG picture.`);
  }
  const bytes = await r.arrayBuffer();
  if (bytes.byteLength === 0) throw new IgError('Cover not saved: the picture is empty.');
  if (bytes.byteLength > COVER_MAX_BYTES) throw new IgError('Cover not saved: the picture is over 8 MB.');
  const name = (new URL(cover).pathname.split('/').pop() || 'cover').replace(/[^\w.-]/g, '_').slice(-60);
  const filename = /\.(jpe?g|png)$/i.test(name) ? name : `${name}.${type === 'image/png' ? 'png' : 'jpg'}`;
  const up = await z.req<{ id: string; uploadUrl: string; url?: string; publicUrl?: string }>('POST', '/media/uploads', {
    body: { filename, contentType: type, size: bytes.byteLength },
  });
  const put = await net.fetch(up.uploadUrl, { method: 'PUT', headers: { 'Content-Type': type }, body: bytes });
  if (!put.ok) throw new IgError(`Cover not saved: copying it to the publishing storage failed (HTTP ${put.status}).`);
  let url: string | null = null;
  try {
    const done = await z.req<{ url?: string; publicUrl?: string }>('POST', `/media/uploads/${encodeURIComponent(up.id)}/complete`, { body: {} });
    url = done.url ?? done.publicUrl ?? null;
  } catch {
    // Some uploads are already complete; the address from the start works.
  }
  url ??= up.url ?? up.publicUrl ?? null;
  if (!url) throw new IgError('Cover not saved: the publishing storage gave no address for it.');
  return url;
}

/** After a save: a requested trial must be on the post, never a normal reel by accident. */
function confirmTrial(post: ZPost, want: Trial | null | undefined) {
  if (!want) return;
  const ig = post.platforms?.find((x) => x.platform === 'instagram');
  if (trialOf(ig) !== want) {
    throw new IgError(
      `The post was saved (id ${post.id}) but the publishing service did not keep the trial setting, so it would publish ` +
        'as a NORMAL reel. Delete it or set trial again with instagram_update_post before it publishes.',
    );
  }
}

/** After a save: the cover must be on the post, never dropped silently. */
function confirmCover(post: ZPost, want: string | null | undefined) {
  if (!want) return;
  const ig = post.platforms?.find((x) => x.platform === 'instagram');
  if (ig?.platformOptions?.thumbnailUrl !== want) {
    throw new IgError(
      `The post was saved (id ${post.id}) but the publishing service did not keep the cover. ` +
        'Set it again with instagram_update_post (cover) or in the app.',
    );
  }
}

function mediaType(m: { url: string; type?: string }): 'image' | 'video' {
  if (m.type === 'video' || m.type === 'image') return m.type;
  return /\.(mp4|mov|m4v|webm|avi|mpe?g)(\?|$)/i.test(m.url) ? 'video' : 'image';
}

function kindOf(p: ZPost): PostKind {
  const ig = p.platforms?.find((x) => x.platform === 'instagram');
  if (ig?.platformOptions?.contentType === 'story') return 'story';
  const media = p.mediaItems ?? [];
  if (media.length > 1) return 'carousel';
  if (media[0]?.type === 'video') return 'reel';
  return 'post';
}

/** Published posts leave the queue for the archive. */
const ARCHIVED = new Set(['published']);

const STATUS_FA: Record<string, string> = {
  draft: 'پیش‌نویس',
  pending_approval: 'منتظر تأیید تو',
  scheduled: 'در صف انتشار',
  publishing: 'در حال انتشار',
  published: 'منتشر شد',
  partial: 'بخشی منتشر شد',
  failed: 'ناموفق',
  cancelled: 'لغو شد',
};

/**
 * A small picture for each media item: its own thumbnail, else the picture
 * itself, else (a video) the reel's cover. A video with none gets null and
 * the phone shows a frame of the video instead.
 */
function thumbOf(m: { type: string; url?: string; thumbnail?: string }, cover: string | null): string | null {
  if (m.thumbnail) return m.thumbnail;
  if (m.type === 'image' && m.url) return m.url;
  return cover;
}

export function postJson(p: ZPost, tz: string, names: Map<string, string>): Json {
  const ig = p.platforms?.find((x) => x.platform === 'instagram') ?? p.platforms?.[0];
  const at = p.scheduledFor ? Date.parse(p.scheduledFor) : NaN;
  const meta = (p.metadata ?? {}) as Json;
  const cover = ig?.platformOptions?.thumbnailUrl ?? null;
  const media = (p.mediaItems ?? []).map((m) => ({ type: m.type, url: m.url ?? null, thumbnail: thumbOf(m, cover) }));
  return {
    id: p.id,
    status: p.status,
    status_fa: STATUS_FA[p.status] ?? p.status,
    kind: kindOf(p),
    caption: p.content ?? '',
    media,
    /** The post's picture in lists: the reel cover, else the first media's. */
    thumbnail: cover ?? media.find((m) => m.thumbnail)?.thumbnail ?? null,
    scheduled_for: Number.isNaN(at) ? null : new Date(at).toISOString(),
    date: Number.isNaN(at) ? null : localDate(at, tz),
    time: Number.isNaN(at) ? null : localTime(at, tz),
    account_id: ig?.accountId ?? null,
    username: ig ? (names.get(ig.accountId) ?? null) : null,
    permalink: ig?.platformPostUrl ?? null,
    error: ig?.platformError?.message ?? ig?.errorMessage ?? null,
    from_mcp: meta.via === 'mcp',
    cover,
    trial: trialOf(ig),
    platform_post_id: ig?.platformPostId ?? null,
    timezone: tz,
    recycle: p.recycling?.enabled
      ? { every: p.recycling.gap ?? 1, unit: p.recycling.gapFreq ?? 'month', times: p.recycling.expireCount ?? null }
      : null,
    editable: ['draft', 'pending_approval', 'scheduled', 'failed', 'partial', 'cancelled'].includes(p.status),
    archived: ARCHIVED.has(p.status),
  };
}

export async function names(db: D1Database): Promise<Map<string, string>> {
  const m = new Map<string, string>();
  for (const l of await links(db)) if (l.username) m.set(l.account_id, l.username);
  return m;
}

/**
 * The project's posts in Zernio from [from] (default 3 days ago) for
 * [days] days (default 60), soonest first.
 */
export async function queue(
  db: D1Database,
  tz: string,
  o: {
    projectId?: string | null;
    accountId?: string | null;
    from?: string;
    days?: number;
    status?: string;
    /** Also the published posts (the calendar shows them); the queue leaves them to the archive. */
    withPublished?: boolean;
  },
): Promise<Json> {
  const z = await Zernio.load(db);
  const ids = await projectAccounts(db, o.projectId ?? null, o.accountId);
  const fromMs = o.from ? Date.parse(`${o.from}T00:00:00Z`) - 4 * 3600_000 : Date.now() - 3 * 86400_000;
  const toMs = fromMs + (o.days ?? 60) * 86400_000 + 8 * 3600_000;
  const pages = await Promise.all(
    ids.map((accountId) =>
      z.req<{ data: ZPost[] }>('GET', '/posts', {
        query: {
          accountId,
          fromDate: new Date(fromMs).toISOString(),
          toDate: new Date(toMs).toISOString(),
          sort: 'scheduled-asc',
          limit: 100,
          status: o.status,
          include: 'metadata,platformOptions',
        },
      }),
    ),
  );
  const posts: ZPost[] = [];
  for (const r of pages) for (const p of r.data) if (!posts.some((x) => x.id === p.id)) posts.push(p);
  const n = await names(db);
  const out = posts.filter((p) => o.withPublished || o.status || !ARCHIVED.has(p.status)).map((p) => postJson(p, tz, n));
  out.sort((a, b) => String(a.scheduled_for ?? '9').localeCompare(String(b.scheduled_for ?? '9')));
  return { posts: out, timezone: tz };
}

/**
 * The archive: the project's posts that were scheduled here and have been
 * published, newest first, from the last [days] days (default 90).
 */
export async function archive(
  db: D1Database,
  tz: string,
  o: { projectId?: string | null; accountId?: string | null; days?: number; cursor?: string },
): Promise<Json> {
  const z = await Zernio.load(db);
  const ids = await projectAccounts(db, o.projectId ?? null, o.accountId);
  const days = Math.min(Math.max(o.days ?? 90, 1), 365);
  const fromMs = Date.now() - days * 86400_000;
  const pages = await Promise.all(
    ids.map((accountId) =>
      z.req<{ data: ZPost[] }>('GET', '/posts', {
        query: {
          accountId,
          status: 'published',
          fromDate: new Date(fromMs).toISOString(),
          toDate: new Date(Date.now() + 86400_000).toISOString(),
          sort: 'scheduled-desc',
          limit: 100,
          include: 'metadata,platformOptions',
        },
      }),
    ),
  );
  const posts: ZPost[] = [];
  for (const r of pages) for (const p of r.data) if (!posts.some((x) => x.id === p.id)) posts.push(p);
  const n = await names(db);
  const out = posts.map((p) => postJson(p, tz, n));
  out.sort((a, b) => String(b.scheduled_for ?? '').localeCompare(String(a.scheduled_for ?? '')));
  return { posts: out, timezone: tz };
}

function validate(i: PostInput, creating: boolean) {
  if (i.kind != null && !POST_KINDS.includes(i.kind)) throw new IgError(`kind must be one of: ${POST_KINDS.join(', ')}`);
  if (i.date != null && !isValidDate(i.date)) throw new IgError('date must be YYYY-MM-DD');
  if (i.time != null && parseHhMm(i.time) == null) throw new IgError('time must be HH:MM (24-hour)');
  if (i.media) {
    if (!Array.isArray(i.media)) throw new IgError('media must be a list');
    for (const m of i.media) if (!m || typeof m.url !== 'string' || !/^https?:\/\//.test(m.url)) throw new IgError('each media item needs a public http(s) url');
  }
  if (creating) {
    if (!i.media || i.media.length === 0) throw new IgError('Instagram needs at least one photo or video.');
    if (!i.date) throw new IgError('date is required');
    const kind = i.kind ?? (i.media.length > 1 ? 'carousel' : 'post');
    if (kind === 'reel' && (i.media.length !== 1 || mediaType(i.media[0]) !== 'video')) throw new IgError('A reel is exactly one video.');
    if (kind === 'carousel' && (i.media.length < 2 || i.media.length > 20)) throw new IgError('A carousel has 2 to 20 items.');
  }
}

function whenOf(i: PostInput, tz: string): { scheduledFor: string; timezone: string } {
  const t = i.time ? hhmm(parseHhMm(i.time)!) : '12:00';
  return { scheduledFor: `${i.date}T${t}`, timezone: tz };
}

export async function createPost(
  db: D1Database,
  tz: string,
  projectId: string,
  accountId: string | null,
  i: PostInput,
  via: 'app' | 'mcp',
): Promise<Json> {
  validate(i, true);
  const [acc, ...rest] = await projectAccounts(db, projectId, accountId);
  if (!accountId && rest.length > 0) throw new IgError('This project has several Instagram pages; give account_id.');
  const z = await Zernio.load(db);
  const needsApproval = via === 'mcp' && !(await mcpDirect(db));
  const kind = i.kind ?? (i.media!.length > 1 ? 'carousel' : 'post');
  checkCover(i.cover, kind);
  checkTrial(i.trial, kind);
  if (i.trial && (i.media!.length !== 1 || mediaType(i.media![0]) !== 'video')) throw new IgError('A trial is only for reels (exactly one video).');
  const cover = i.cover ? await rehostCover(z, i.cover) : null;
  const media = kind === 'story' ? i.media!.slice(0, 1) : i.media!;
  const body: Json = {
    content: i.caption ?? '',
    mediaItems: media.map((m) => ({ type: mediaType(m), url: m.url })),
    platforms: [igEntry(acc, kind, cover, i.trial ?? null)],
    // No profileId: Zernio files a platform-less draft under profileId and
    // (v2) rejects profileId together with platforms:
    // "profileId files a draft with no platforms: send isDraft true and
    // leave platforms out". Platforms are always set here.
    metadata: { source: 'projeban', via, project_id: projectId },
    ...whenOf(i, tz),
    ...(needsApproval ? { requiresApproval: true } : {}),
    ...(i.recycle ? { recycling: recyclingBody(i.recycle) } : {}),
  };
  const r = await z.req<ZPost | { post: ZPost }>('POST', '/posts', { body });
  const created = 'post' in r ? r.post : r;
  // The answer leaves out platformOptions (story, cover): read the post
  // back to show and check them.
  const post = await getPost(z, created.id).catch(() => created);
  confirmTrial(post, i.trial);
  confirmCover(post, cover);
  return { ...postJson(post, tz, await names(db)), needs_phone_approval: needsApproval };
}

async function getPost(z: Zernio, id: string): Promise<ZPost> {
  const r = await z.req<ZPost | { post: ZPost }>('GET', `/posts/${encodeURIComponent(id)}`, { query: { include: 'metadata,platformOptions' } });
  return 'post' in r ? r.post : r;
}

export async function updatePost(db: D1Database, tz: string, postId: string, i: PostInput, via: 'app' | 'mcp'): Promise<Json> {
  validate(i, false);
  const z = await Zernio.load(db);
  const cur = await getPost(z, postId);
  const body: Json = {};
  let newCover: string | null = null;
  if (i.caption != null) body.content = i.caption;
  if (i.media) {
    if (i.media.length === 0) throw new IgError('Instagram needs at least one photo or video.');
    body.mediaItems = i.media.map((m) => ({ type: mediaType(m), url: m.url }));
  }
  if (i.date != null || i.time != null) {
    const at = cur.scheduledFor ? Date.parse(cur.scheduledFor) : Date.now();
    body.scheduledFor = `${i.date ?? localDate(at, tz)}T${i.time ? hhmm(parseHhMm(i.time)!) : localTime(at, tz)}`;
    body.timezone = tz;
  }
  let newTrial: Trial | null = null;
  if (i.kind != null || i.cover !== undefined || i.trial !== undefined) {
    const ig = cur.platforms?.find((x) => x.platform === 'instagram');
    const kind = i.kind ?? kindOf(cur);
    checkCover(i.cover, kind);
    checkTrial(i.trial, kind);
    if (ig) {
      newCover = i.cover !== undefined ? (i.cover ? await rehostCover(z, i.cover) : null) : (ig.platformOptions?.thumbnailUrl ?? null);
      // A queued trial reel stays a trial when its caption, time or cover changes.
      newTrial = i.trial !== undefined ? i.trial : trialOf(ig);
      if (kind !== 'reel') {
        newCover = null;
        newTrial = null;
      }
      body.platforms = [igEntry(ig.accountId, kind, newCover, newTrial, ig.platformOptions ?? null)];
    }
  }
  // A change over MCP to a post that was already approved asks again.
  if (via === 'mcp' && cur.status === 'scheduled' && !(await mcpDirect(db))) body.requiresApproval = true;
  if (Object.keys(body).length === 0) throw new IgError('Nothing to change.');
  await z.req('PATCH', `/posts/${encodeURIComponent(postId)}`, { body });
  const post = await getPost(z, postId);
  if (body.platforms) {
    confirmTrial(post, newTrial);
    confirmCover(post, newCover);
  }
  return postJson(post, tz, await names(db));
}

export async function deletePost(db: D1Database, postId: string): Promise<Json> {
  const z = await Zernio.load(db);
  await z.req('DELETE', `/posts/${encodeURIComponent(postId)}`);
  return { deleted: true, id: postId };
}

/** Phone only. A time already past moves to two minutes from now. */
export async function approvePost(db: D1Database, tz: string, postId: string, approve: boolean): Promise<Json> {
  const z = await Zernio.load(db);
  const cur = await getPost(z, postId);
  if (cur.status !== 'pending_approval') throw new IgError('This post is not waiting for approval.');
  if (approve && cur.scheduledFor && Date.parse(cur.scheduledFor) < Date.now() + 60_000) {
    const soon = Date.now() + 2 * 60_000;
    await z.req('PATCH', `/posts/${encodeURIComponent(postId)}`, {
      body: { scheduledFor: `${localDate(soon, tz)}T${localTime(soon, tz)}`, timezone: tz },
    });
  }
  try {
    await z.req('POST', `/posts/${encodeURIComponent(postId)}/reviews`, { body: { decision: approve ? 'approve' : 'reject' } });
  } catch (e) {
    if (!approve) throw e;
    await z.req('PATCH', `/posts/${encodeURIComponent(postId)}`, { body: { requiresApproval: false } });
  }
  return postJson(await getPost(z, postId), tz, await names(db));
}

export async function retryPost(db: D1Database, tz: string, postId: string): Promise<Json> {
  const z = await Zernio.load(db);
  await z.req('POST', `/posts/${encodeURIComponent(postId)}/retries`, { body: {} });
  return postJson(await getPost(z, postId), tz, await names(db));
}

// ----------------------------------------------------------------- media

const UPLOAD_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'video/mp4', 'video/quicktime', 'video/webm', 'video/x-m4v'];

/** A one-hour upload address: PUT the file there, then completeUpload. */
export async function startUpload(db: D1Database, filename: unknown, contentType: unknown, size: unknown): Promise<Json> {
  if (typeof filename !== 'string' || filename === '') throw new IgError('filename is required');
  if (typeof contentType !== 'string' || !UPLOAD_TYPES.includes(contentType)) {
    throw new IgError(`contentType must be one of: ${UPLOAD_TYPES.join(', ')}`);
  }
  const z = await Zernio.load(db);
  const r = await z.req<{ id: string; uploadUrl: string; url?: string; publicUrl?: string; expiresIn?: number }>('POST', '/media/uploads', {
    body: { filename, contentType, ...(typeof size === 'number' ? { size } : {}) },
  });
  const expires = r.expiresIn ?? 3600;
  // The phone may send the file through this server instead (for networks
  // that can't reach the storage): remember where it goes.
  await setMeta(db, `ig_upload:${r.id}`, JSON.stringify({ url: r.uploadUrl, ct: contentType, exp: Date.now() + expires * 1000 }));
  return {
    upload_id: r.id,
    upload_url: r.uploadUrl,
    proxy_path: `/api/ig/upload?id=${encodeURIComponent(r.id)}`,
    url: r.url ?? r.publicUrl ?? null,
    expires_in: expires,
  };
}

/** PUT /api/ig/upload?id=…: streams the phone's file on to the storage. */
export async function proxyUpload(db: D1Database, id: string | null, req: Request): Promise<Response> {
  const raw = id ? await meta(db, `ig_upload:${id}`) : null;
  const u = raw ? (JSON.parse(raw) as { url: string; ct: string; exp: number }) : null;
  if (!u || u.exp < Date.now()) throw new IgError('This upload has expired; start it again.');
  const len = Number(req.headers.get('Content-Length'));
  if (!req.body || !Number.isFinite(len) || len <= 0) throw new IgError('The file is empty.');
  const { readable, writable } = new FixedLengthStream(len);
  const piping = req.body.pipeTo(writable);
  const r = await net.fetch(u.url, { method: 'PUT', headers: { 'Content-Type': u.ct }, body: readable });
  await piping.catch(() => {});
  if (!r.ok) throw new IgError(`Instagram service: the upload failed (${r.status})`);
  return new Response(JSON.stringify({ ok: true }), { headers: { 'Content-Type': 'application/json' } });
}

const BROWSER_UA =
  'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36';

function mediaUrl(u: string | null): URL {
  let url: URL;
  try {
    url = new URL(u ?? '');
  } catch {
    throw new IgError('u must be a link');
  }
  if (url.protocol !== 'https:') throw new IgError('u must be an https link');
  return url;
}

async function fetchMedia(url: URL, range?: string | null): Promise<Response> {
  const headers: Record<string, string> = { 'User-Agent': BROWSER_UA, Accept: 'image/*,video/*,*/*;q=0.8' };
  if (range) headers.Range = range;
  return net.fetch(url.toString(), { headers, redirect: 'follow' });
}

const isMedia = (type: string) => /^(image|video|audio)\//.test(type) || type === 'application/octet-stream' || type === 'binary/octet-stream';

/**
 * GET /api/ig/img?u=…: a picture or video (posts, reels, stories, DMs),
 * fetched by this server so the phone never reaches Instagram's servers,
 * which are blocked in some countries.
 */
export async function proxyImage(u: string | null, range?: string | null): Promise<Response> {
  const url = mediaUrl(u);
  let r: Response;
  try {
    r = await fetchMedia(url, range);
  } catch (e) {
    return new Response(`upstream unreachable: ${String(e)}`, { status: 502, headers: { 'X-Upstream-Status': 'error' } });
  }
  const type = r.headers.get('Content-Type') ?? '';
  if (!r.ok || !isMedia(type)) {
    return new Response(`upstream ${r.status} ${type}`, { status: 502, headers: { 'X-Upstream-Status': String(r.status) } });
  }
  const out = new Headers({
    'Content-Type': type,
    'Cache-Control': 'private, max-age=86400',
    'Accept-Ranges': 'bytes',
    'X-Upstream-Status': String(r.status),
  });
  for (const h of ['Content-Length', 'Content-Range']) {
    const v = r.headers.get(h);
    if (v) out.set(h, v);
  }
  return new Response(r.body, { status: r.status === 206 ? 206 : 200, headers: out });
}

/**
 * Whether this server can load a picture or video: for finding why media
 * does not show. Without a link it tries the newest post of the project's
 * first page.
 */
export async function mediaCheck(db: D1Database, o: { url?: string | null; projectId?: string | null }): Promise<Json> {
  let u = o.url ?? null;
  if (!u && o.projectId) {
    const [accountId] = await projectAccounts(db, o.projectId);
    const z = await Zernio.load(db);
    const r = await z.req<{ data: { thumbnailUrl?: string | null; mediaItems?: { url?: string | null }[] }[] }>('GET', '/external-posts', {
      query: { accountId, limit: 1 },
    });
    u = r.data[0]?.thumbnailUrl ?? r.data[0]?.mediaItems?.[0]?.url ?? null;
  }
  if (!u) throw new IgError('Give url, or project_id of a project with a page that has posts.');
  const url = mediaUrl(u);
  const started = Date.now();
  try {
    const r = await fetchMedia(url, 'bytes=0-1023');
    const body = await r.arrayBuffer();
    return {
      host: url.hostname,
      ok: r.ok && isMedia(r.headers.get('Content-Type') ?? ''),
      status: r.status,
      content_type: r.headers.get('Content-Type'),
      bytes_read: body.byteLength,
      ms: Date.now() - started,
    };
  } catch (e) {
    return { host: url.hostname, ok: false, error: String(e), ms: Date.now() - started };
  }
}

export async function completeUpload(db: D1Database, uploadId: unknown): Promise<Json> {
  if (typeof uploadId !== 'string' || uploadId === '') throw new IgError('upload_id is required');
  const z = await Zernio.load(db);
  const r = await z.req<{ url?: string; publicUrl?: string }>('POST', `/media/uploads/${encodeURIComponent(uploadId)}/complete`, { body: {} });
  await setMeta(db, `ig_upload:${uploadId}`, null);
  return { url: r.url ?? r.publicUrl ?? null };
}

// ----------------------------------------------------------------- inbox

export async function conversations(
  db: D1Database,
  o: { projectId?: string | null; accountId?: string | null; cursor?: string; unread?: boolean },
): Promise<Json> {
  const z = await Zernio.load(db);
  const ids = await projectAccounts(db, o.projectId ?? null, o.accountId);
  const n = await names(db);
  const out: Json[] = [];
  let next: string | null = null;
  for (const accountId of ids) {
    const r = await z.req<{ data: Json[]; pagination?: { nextCursor?: string; hasMore?: boolean } }>('GET', '/conversations', {
      query: {
        accountId,
        limit: 30,
        cursor: ids.length === 1 ? o.cursor : undefined,
        unread: o.unread ? 'true' : undefined,
        include: 'unreadCount',
      },
    });
    for (const c of r.data) {
      out.push({
        id: c.id,
        account_id: c.accountId,
        page: n.get(String(c.accountId)) ?? c.accountUsername ?? null,
        with_username: c.participantUsername ?? null,
        with_name: c.participantName ?? null,
        last_message: c.lastMessage ?? '',
        updated_at: c.updatedTime ?? c.updatedAt ?? null,
        unread: typeof c.unreadCount === 'number' ? c.unreadCount : 0,
        url: c.url ?? null,
      });
    }
    if (ids.length === 1 && r.pagination?.hasMore) next = r.pagination.nextCursor ?? null;
  }
  out.sort((a, b) => String(b.updated_at ?? '').localeCompare(String(a.updated_at ?? '')));
  return { conversations: out, next_cursor: next };
}

export async function messages(db: D1Database, conversationId: string, cursor?: string): Promise<Json> {
  const z = await Zernio.load(db);
  const r = await z.req<{ data: Json[]; pagination?: { nextCursor?: string; hasMore?: boolean } }>(
    'GET',
    `/conversations/${encodeURIComponent(conversationId)}/messages`,
    { query: { limit: 50, cursor } },
  );
  return {
    conversation_id: conversationId,
    messages: r.data.map((m) => ({
      id: m.id,
      text: m.message ?? '',
      from: m.direction === 'outgoing' ? 'me' : 'them',
      sender: m.senderName ?? null,
      at: m.sentAt ?? m.createdAt ?? null,
      attachments: ((m.attachments as Json[] | undefined) ?? []).map((a) => ({ type: a.type ?? null, url: a.url ?? null })),
      story_mention: !!m.isStoryMention,
      story_url: ((m.storyReply as Json | undefined)?.storyUrl as string | undefined) ?? null,
    })),
    next_cursor: r.pagination?.hasMore ? (r.pagination.nextCursor ?? null) : null,
  };
}

export async function sendMessage(db: D1Database, conversationId: string, text: string): Promise<Json> {
  if (!text.trim()) throw new IgError('text is required');
  const z = await Zernio.load(db);
  await z.req('POST', '/messages', { body: { conversationId, message: text } });
  return { sent: true, conversation_id: conversationId };
}

/**
 * Marks a conversation read in the publishing service only: the contact
 * gets no "seen" receipt (sendReceipt=false).
 */
export async function markRead(db: D1Database, conversationId: string): Promise<Json> {
  const z = await Zernio.load(db);
  const r = await z.req<{ markedCount?: number }>('POST', `/conversations/${encodeURIComponent(conversationId)}/reads`, {
    query: { sendReceipt: 'false' },
    body: {},
  });
  return { conversation_id: conversationId, marked: r?.markedCount ?? 0 };
}

// -------------------------------------------------------------- comments

export async function commentedPosts(db: D1Database, o: { projectId?: string | null; accountId?: string | null }): Promise<Json> {
  const z = await Zernio.load(db);
  const ids = await projectAccounts(db, o.projectId ?? null, o.accountId);
  const out: Json[] = [];
  for (const accountId of ids) {
    const r = await z.req<{ data: Json[] }>('GET', '/comments/posts', { query: { accountId, platform: 'instagram', limit: 30 } });
    for (const p of r.data) {
      out.push({
        post_id: p.id,
        account_id: p.accountId,
        page: p.accountUsername ?? null,
        caption: p.content ?? '',
        comments: p.commentCount ?? 0,
        likes: p.likeCount ?? 0,
        at: p.createdTime ?? null,
        url: p.permalink ?? null,
        picture: p.picture ?? null,
      });
    }
  }
  out.sort((a, b) => String(b.at ?? '').localeCompare(String(a.at ?? '')));
  return { posts: out };
}

/**
 * Everything the Instagram screen shows first, in one request with the
 * reads made side by side: setup status, the project's pages, the account's
 * remaining limits and the queue.
 */
export async function overview(db: D1Database, tz: string, projectId: string): Promise<Json> {
  const st = await status(db, tz);
  if (!st.configured) return { status: st };
  const hasPages = (await links(db, projectId)).length > 0;
  const [accounts, lim, q] = await Promise.all([
    listAccounts(db, projectId),
    limits(db, hasPages ? projectId : null),
    hasPages ? queue(db, tz, { projectId }) : Promise.resolve({ posts: [] }),
  ]);
  return { status: st, accounts, limits: lim, queue: q, time: timeNow(tz) };
}

// ------------------------------------------------------------ the page

/**
 * Conversations with unread messages on all linked pages (for the phone's
 * new-message notifications).
 */
export async function unreadConversations(db: D1Database): Promise<Json> {
  const ids = [...new Set((await links(db)).map((l) => l.account_id))];
  const all: Json[] = [];
  for (const accountId of ids) {
    const r = await conversations(db, { accountId, unread: true });
    all.push(...(r.conversations as Json[]));
  }
  return { conversations: all };
}

function commentJson(c: Json): Json {
  const from = (c.from ?? {}) as Json;
  return {
    id: c.id,
    text: c.message ?? '',
    from: from.username ?? from.name ?? null,
    mine: !!from.isOwner,
    at: c.createdTime ?? null,
    likes: c.likeCount ?? 0,
    hidden: !!c.isHidden,
    can_reply: c.canReply !== false,
    replies: ((c.replies as Json[] | undefined) ?? []).map(commentJson),
  };
}

export async function comments(db: D1Database, postId: string, accountId: string): Promise<Json> {
  const z = await Zernio.load(db);
  const r = await z.req<{ data: Json[]; post?: Json }>('GET', '/comments', { query: { postId, accountId } });
  return {
    post_id: postId,
    account_id: accountId,
    caption: r.post?.text ?? null,
    url: r.post?.permalink ?? null,
    comments: r.data.map(commentJson),
  };
}

export async function replyComment(db: D1Database, commentId: string, text: string): Promise<Json> {
  if (!text.trim()) throw new IgError('text is required');
  const z = await Zernio.load(db);
  await z.req('POST', `/comments/${encodeURIComponent(commentId)}/replies`, { body: { text } });
  return { replied: true, comment_id: commentId };
}

export async function hideComment(db: D1Database, commentId: string, hide: boolean): Promise<Json> {
  const z = await Zernio.load(db);
  await z.req('PATCH', `/comments/${encodeURIComponent(commentId)}`, { body: { hidden: hide } });
  return { comment_id: commentId, hidden: hide };
}

// -------------------------------------------------------------- overview

/** What the app and get_status show: set up?, direct MCP?, pages per project. */
export async function status(db: D1Database, tz?: string): Promise<Json> {
  const ok = await configured(db);
  const ls = await links(db);
  const byProject: Record<string, string[]> = {};
  for (const l of ls) (byProject[l.project_id] ??= []).push(l.username || l.account_id);
  return {
    configured: ok,
    mcp_publish_without_approval: await mcpDirect(db),
    pages_by_project: byProject,
    ...(tz ? { time: timeNow(tz) } : {}),
  };
}
