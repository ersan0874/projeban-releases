/// Instagram auto-replies, stats and post recycling, through Zernio.
///
/// Rules (table ig_rules) are Projeban's own record of each automation:
/// - comment / live_comment / story_reply / story_mention: a Zernio
///   comment automation (v1 /comment-automations): a DM to whoever writes
///   a keyword (a story mention has no keyword), plus an optional public
///   reply under the comment.
/// - dm_keyword / welcome: a Zernio workflow (v1 /workflows) answering a
///   DM that holds a keyword, or a person's first DM.
/// Ice breakers are the up-to-4 questions shown when someone opens a new
/// chat. A rule created over MCP waits for approval on the phone unless the
/// user turned on direct publishing for MCP.

import { IgError, links, mcpDirect, projectAccounts, Zernio } from './instagram';
import { localDate } from './time';

type Json = Record<string, unknown>;

export const RULE_TYPES = ['comment', 'live_comment', 'story_reply', 'story_mention', 'dm_keyword', 'welcome'] as const;
export type RuleType = (typeof RULE_TYPES)[number];

export const RULE_TYPE_FA: Record<RuleType, string> = {
  comment: 'کلمه در کامنت پست',
  live_comment: 'کلمه در کامنت لایو',
  story_reply: 'کلمه در جواب استوری',
  story_mention: 'منشن در استوری',
  dm_keyword: 'کلمه در دایرکت',
  welcome: 'پیام خوشامد (اولین دایرکت)',
};

/** Automation runs included each month (Zernio, 2026-12). */
export const MONTHLY_AUTOMATION_RUNS = 2000;

export interface RuleInput {
  type?: RuleType;
  name?: string;
  keywords?: string[];
  dm_text?: string;
  link_title?: string;
  link_url?: string;
  reply_text?: string;
  post_id?: string;
}

interface RuleRow {
  id: string;
  project_id: string;
  account_id: string;
  type: RuleType;
  name: string;
  keywords: string;
  dm_text: string;
  link_title: string;
  link_url: string;
  reply_text: string;
  post_id: string;
  zernio_id: string | null;
  zernio_kind: string | null;
  status: string;
  via: string;
  created_at: number;
}

const STATUS_FA: Record<string, string> = {
  active: 'روشن',
  paused: 'خاموش',
  pending_approval: 'منتظر تأیید تو',
};

function ruleJson(r: RuleRow, names: Map<string, string>): Json {
  return {
    id: r.id,
    type: r.type,
    type_fa: RULE_TYPE_FA[r.type] ?? r.type,
    name: r.name,
    keywords: JSON.parse(r.keywords) as string[],
    dm_text: r.dm_text,
    link_title: r.link_title || null,
    link_url: r.link_url || null,
    reply_text: r.reply_text || null,
    post_id: r.post_id || null,
    account_id: r.account_id,
    username: names.get(r.account_id) ?? null,
    status: r.status,
    status_fa: STATUS_FA[r.status] ?? r.status,
    from_mcp: r.via === 'mcp',
  };
}

async function names(db: D1Database): Promise<Map<string, string>> {
  const m = new Map<string, string>();
  for (const l of await links(db)) if (l.username) m.set(l.account_id, l.username);
  return m;
}

function validate(i: RuleInput) {
  if (!i.type || !RULE_TYPES.includes(i.type)) throw new IgError(`type must be one of: ${RULE_TYPES.join(', ')}`);
  const kws = (i.keywords ?? []).map((k) => String(k).trim()).filter((k) => k !== '');
  if (i.type === 'story_mention' || i.type === 'welcome') {
    if (kws.length > 0) throw new IgError(`${i.type} takes no keywords`);
  } else if (kws.length === 0) throw new IgError('keywords are required for this type');
  if (!i.dm_text || !i.dm_text.trim()) throw new IgError('dm_text is required');
  if (i.dm_text.length > 1000) throw new IgError('dm_text is at most 1000 characters');
  if ((i.link_url && !i.link_title) || (!i.link_url && i.link_title)) throw new IgError('link_title and link_url go together');
  if (i.link_url && !/^https?:\/\//.test(i.link_url)) throw new IgError('link_url must be an http(s) link');
  if (i.link_title && i.link_title.length > 20) throw new IgError('link_title is at most 20 characters');
  if (i.reply_text && i.type !== 'comment' && i.type !== 'live_comment') throw new IgError('reply_text is only for comment rules');
  if (i.post_id && i.type !== 'comment') throw new IgError('post_id is only for comment rules');
  return kws;
}

const idOf = (r: unknown): string | null => {
  const o = (r ?? {}) as Json;
  for (const k of ['automation', 'workflow', 'data']) {
    const v = o[k] as Json | undefined;
    if (v && typeof v === 'object') {
      const id = v.id ?? v._id;
      if (typeof id === 'string') return id;
    }
  }
  const id = o.id ?? o._id;
  return typeof id === 'string' ? id : null;
};

/** Creates the rule's automation in Zernio and switches it on. */
async function pushRule(z: Zernio, r: RuleRow): Promise<{ id: string; kind: string }> {
  const keywords = JSON.parse(r.keywords) as string[];
  const button = r.link_url ? [{ type: 'url', title: r.link_title, url: r.link_url }] : undefined;
  const name = r.name || `${RULE_TYPE_FA[r.type]} ${keywords.join('، ')}`.trim();
  if (r.type === 'dm_keyword' || r.type === 'welcome') {
    const trigger: Json =
      r.type === 'welcome'
        ? { triggerType: 'inbound_message', onlyFirstMessage: true }
        : { triggerType: 'inbound_message', keywords, matchType: 'contains' };
    const created = await z.req('POST', '/workflows', {
      v1: true,
      body: {
        profileId: z.profileId,
        accountId: r.account_id,
        platform: 'instagram',
        name,
        nodes: [
          { id: 'n_trigger', type: 'trigger', config: trigger },
          { id: 'n_reply', type: 'send_message', config: { messageType: 'text', text: r.dm_text, ...(button ? { buttons: button } : {}) } },
          { id: 'n_end', type: 'end' },
        ],
        edges: [
          { id: 'e1', source: 'n_trigger', target: 'n_reply' },
          { id: 'e2', source: 'n_reply', target: 'n_end' },
        ],
      },
    });
    const id = idOf(created);
    if (!id) throw new IgError('Instagram service: the auto-reply was not created');
    await z.req('POST', `/workflows/${encodeURIComponent(id)}/activate`, { v1: true, body: {} });
    return { id, kind: 'workflow' };
  }
  const created = await z.req('POST', '/comment-automations', {
    v1: true,
    body: {
      profileId: z.profileId,
      accountId: r.account_id,
      name,
      trigger: r.type,
      ...(r.post_id ? { platformPostId: r.post_id } : {}),
      keywords,
      matchMode: 'contains',
      dmMessage: r.dm_text,
      ...(button ? { buttons: button } : {}),
      ...(r.reply_text ? { commentReply: r.reply_text } : {}),
    },
  });
  const id = idOf(created);
  if (!id) throw new IgError('Instagram service: the auto-reply was not created');
  return { id, kind: 'comment' };
}

export async function listRules(db: D1Database, projectId: string, accountId?: string | null): Promise<Json> {
  const ids = await projectAccounts(db, projectId, accountId);
  const { results } = await db
    .prepare(`SELECT * FROM ig_rules WHERE project_id = ?1 ORDER BY created_at`)
    .bind(projectId)
    .all<RuleRow>();
  const n = await names(db);
  return { rules: results.filter((r) => ids.includes(r.account_id)).map((r) => ruleJson(r, n)) };
}

export async function createRule(
  db: D1Database,
  projectId: string,
  accountId: string | null,
  i: RuleInput,
  via: 'app' | 'mcp',
): Promise<Json> {
  const keywords = validate(i);
  const [acc, ...rest] = await projectAccounts(db, projectId, accountId);
  if (!accountId && rest.length > 0) throw new IgError('This project has several Instagram pages; give account_id.');
  const z = await Zernio.load(db);
  const wait = via === 'mcp' && !(await mcpDirect(db));
  const row: RuleRow = {
    id: crypto.randomUUID(),
    project_id: projectId,
    account_id: acc,
    type: i.type!,
    name: (i.name ?? '').trim(),
    keywords: JSON.stringify(keywords),
    dm_text: i.dm_text!.trim(),
    link_title: i.link_title?.trim() ?? '',
    link_url: i.link_url?.trim() ?? '',
    reply_text: i.reply_text?.trim() ?? '',
    post_id: i.post_id?.trim() ?? '',
    zernio_id: null,
    zernio_kind: null,
    status: wait ? 'pending_approval' : 'active',
    via,
    created_at: Date.now(),
  };
  if (!wait) {
    const z1 = await pushRule(z, row);
    row.zernio_id = z1.id;
    row.zernio_kind = z1.kind;
  }
  await db
    .prepare(
      `INSERT INTO ig_rules (id, project_id, account_id, type, name, keywords, dm_text, link_title, link_url,
         reply_text, post_id, zernio_id, zernio_kind, status, via, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)`,
    )
    .bind(
      row.id, row.project_id, row.account_id, row.type, row.name, row.keywords, row.dm_text, row.link_title,
      row.link_url, row.reply_text, row.post_id, row.zernio_id, row.zernio_kind, row.status, row.via, row.created_at,
    )
    .run();
  return { ...ruleJson(row, await names(db)), needs_phone_approval: wait };
}

async function getRule(db: D1Database, id: string): Promise<RuleRow> {
  const r = await db.prepare(`SELECT * FROM ig_rules WHERE id = ?1`).bind(id).first<RuleRow>();
  if (!r) throw new IgError(`No auto-reply with id ${id}`);
  return r;
}

/**
 * Switches a rule on or off. Turning on a rule that waits for approval
 * creates it in Zernio, so only the phone may do that ([phone]).
 */
export async function setRuleActive(db: D1Database, id: string, on: boolean, phone: boolean): Promise<Json> {
  const r = await getRule(db, id);
  const z = await Zernio.load(db);
  if (r.status === 'pending_approval') {
    if (!on) {
      await db.prepare(`DELETE FROM ig_rules WHERE id = ?1`).bind(id).run();
      return { id, deleted: true };
    }
    if (!phone) throw new IgError('Only the registered phone can approve an auto-reply.');
    const z1 = await pushRule(z, r);
    r.zernio_id = z1.id;
    r.zernio_kind = z1.kind;
    r.status = 'active';
  } else if (r.zernio_id) {
    if (r.zernio_kind === 'workflow') {
      await z.req('POST', `/workflows/${encodeURIComponent(r.zernio_id)}/${on ? 'activate' : 'pause'}`, { v1: true, body: {} });
    } else {
      await z.req('PATCH', `/automations/${encodeURIComponent(r.zernio_id)}`, { body: { status: on ? 'active' : 'paused' } });
    }
    r.status = on ? 'active' : 'paused';
  }
  await db
    .prepare(`UPDATE ig_rules SET status = ?2, zernio_id = ?3, zernio_kind = ?4 WHERE id = ?1`)
    .bind(id, r.status, r.zernio_id, r.zernio_kind)
    .run();
  return ruleJson(r, await names(db));
}

export async function deleteRule(db: D1Database, id: string): Promise<Json> {
  const r = await getRule(db, id);
  if (r.zernio_id) {
    const z = await Zernio.load(db);
    try {
      await z.req('DELETE', `/automations/${encodeURIComponent(r.zernio_id)}`);
    } catch (e) {
      if (!/not found/i.test((e as Error).message)) throw e;
    }
  }
  await db.prepare(`DELETE FROM ig_rules WHERE id = ?1`).bind(id).run();
  return { id, deleted: true };
}

// ----------------------------------------------------------- ice breakers

export async function getIceBreakers(db: D1Database, accountId: string): Promise<Json> {
  const z = await Zernio.load(db);
  const r = await z.req<Json>('GET', `/accounts/${encodeURIComponent(accountId)}/instagram-ice-breakers`, { v1: true });
  const list = (r.ice_breakers ?? r.iceBreakers ?? (r.data as Json | undefined)?.ice_breakers ?? []) as Json[];
  const first = list.find((x) => x.locale === 'default') ?? list[0];
  const ctas = ((first?.call_to_actions ?? []) as Json[]).map((c) => String(c.question ?? ''));
  return { account_id: accountId, questions: ctas.filter((q) => q !== '') };
}

export async function setIceBreakers(db: D1Database, accountId: string, questions: unknown): Promise<Json> {
  if (!Array.isArray(questions)) throw new IgError('questions must be a list');
  const qs = questions.map((q) => String(q).trim()).filter((q) => q !== '');
  if (qs.length > 4) throw new IgError('At most 4 questions.');
  if (qs.some((q) => q.length > 80)) throw new IgError('Each question is at most 80 characters.');
  const z = await Zernio.load(db);
  const path = `/accounts/${encodeURIComponent(accountId)}/instagram-ice-breakers`;
  if (qs.length === 0) await z.req('DELETE', path, { v1: true });
  else
    await z.req('PUT', path, {
      v1: true,
      body: {
        ice_breakers: [
          { locale: 'default', call_to_actions: qs.map((question, i) => ({ question, payload: `projeban_ice_${i + 1}` })) },
        ],
      },
    });
  return { account_id: accountId, questions: qs };
}

// ------------------------------------------------------------------ stats

const WEEKDAY_FA = ['', 'دوشنبه', 'سه‌شنبه', 'چهارشنبه', 'پنجشنبه', 'جمعه', 'شنبه', 'یکشنبه'];

/** UTC weekday (1 = Monday) and hour to the user's zone. */
function shiftSlot(dow: number, hour: number, tz: string): { weekday: string; time: string } {
  // That UTC weekday and hour (in a week of January 2026), read in tz.
  const base = Date.UTC(2026, 0, 5 + (dow - 1), hour, 0);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(base));
  const get = (t: string) => parts.find((p) => p.type === t)!.value;
  const idx = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(get('weekday')) + 1;
  return { weekday: WEEKDAY_FA[idx], time: `${get('hour')}:${get('minute')}` };
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/**
 * Stats of a project's pages over [days] (default 30): followers and their
 * growth, totals, the best posts, and the best hours to post (from when
 * past posts did best).
 */
export async function stats(db: D1Database, tz: string, projectId: string, accountId?: string | null, days = 30): Promise<Json> {
  const z = await Zernio.load(db);
  const ids = await projectAccounts(db, projectId, accountId);
  const n = await names(db);
  const to = localDate(Date.now(), tz);
  const from = localDate(Date.now() - (days - 1) * 86400_000, tz);
  const pages: Json[] = [];
  for (const id of ids) {
    const [series, growth, totals, top, slots] = await Promise.all([
      z.req<{ data: Json[] }>('GET', '/metrics/accounts', { query: { accountId: id, metrics: 'followers', granularity: 'day', fromDate: from, toDate: to } }),
      z
        .req<{ data: Json[] }>('GET', '/metrics/accounts', {
          query: { accountId: id, metrics: 'followers,followersGrowth,followersGrowthPercent', granularity: 'total', fromDate: from, toDate: to },
        })
        .catch(() => ({ data: [] as Json[] })),
      z.req<{ data: Json[] }>('GET', '/metrics/accounts', { query: { accountId: id, granularity: 'total', fromDate: from, toDate: to } }),
      z.req<{ data: Json[] }>('GET', '/metrics/posts', {
        query: { accountId: id, sort: 'engagement-desc', limit: 5, fromDate: from, toDate: to, include: 'post' },
      }),
      z.req<{ data: Json[] }>('GET', '/metrics/posts', { query: { accountId: id, groupBy: 'dayOfWeek,hour', granularity: 'total' } }),
    ]);
    const m = (row: Json | undefined) => ((row?.metrics ?? {}) as Json);
    const t = m(totals.data[0]);
    const g = m(growth.data[0]);
    const best = slots.data
      .map((s) => {
        const mm = m(s);
        const posts = Math.max(1, num(s.postCount));
        return { ...shiftSlot(num(s.dayOfWeek), num(s.hour), tz), posts: num(s.postCount), avg_engagement: Math.round(num(mm.engagement) / posts), avg_reach: Math.round(num(mm.reach) / posts) };
      })
      .sort((a, b) => b.avg_engagement - a.avg_engagement)
      .slice(0, 5);
    pages.push({
      account_id: id,
      username: n.get(id) ?? null,
      followers: g.followers ?? series.data.map((r) => m(r).followers).filter((v) => v != null).at(-1) ?? null,
      followers_growth: g.followersGrowth ?? null,
      followers_growth_percent: g.followersGrowthPercent ?? null,
      followers_by_day: series.data
        .filter((r) => m(r).followers != null)
        .map((r) => ({ date: r.date, followers: m(r).followers })),
      totals: {
        posts: num(t.postCount),
        impressions: num(t.impressions),
        reach: num(t.reach),
        likes: num(t.likes),
        comments: num(t.comments),
        shares: num(t.shares),
        saves: num(t.saves),
        engagement_rate: num(t.engagementRate),
      },
      top_posts: top.data.map((p) => {
        const mm = m(p);
        const post = (p.post ?? {}) as Json;
        return {
          url: p.platformPostUrl ?? null,
          published_at: p.publishedAt ?? null,
          caption: String(post.content ?? '').slice(0, 140),
          reach: num(mm.reach),
          likes: num(mm.likes),
          comments: num(mm.comments),
          shares: num(mm.shares),
          saves: num(mm.saves),
          engagement_rate: num(mm.engagementRate),
        };
      }),
      best_times: best,
    });
  }
  return { from, to, timezone: tz, pages };
}

// -------------------------------------------------------------- recycling

/** Re-posts a post every [every] weeks or months, [times] times (null: until turned off). */
export async function setRecycling(
  db: D1Database,
  postId: string,
  o: { on: boolean; every?: number; unit?: 'week' | 'month'; times?: number | null },
): Promise<Json> {
  const z = await Zernio.load(db);
  const path = `/posts/${encodeURIComponent(postId)}/recycling`;
  if (!o.on) {
    await z.req('DELETE', path);
    return { post_id: postId, recycling: null };
  }
  const every = o.every ?? 1;
  const unit = o.unit ?? 'month';
  if (!Number.isInteger(every) || every < 1 || every > 52) throw new IgError('every must be 1 to 52');
  if (unit !== 'week' && unit !== 'month') throw new IgError('unit must be week or month');
  await z.req('PATCH', path, {
    body: { enabled: true, gap: every, gapFreq: unit, ...(o.times != null ? { expireCount: o.times } : {}) },
  });
  return { post_id: postId, recycling: { every, unit, times: o.times ?? null } };
}

export function recyclingBody(o: { every?: number; unit?: string; times?: number | null } | undefined): Json | undefined {
  if (!o) return undefined;
  const every = o.every ?? 1;
  const unit = o.unit ?? 'month';
  if (!Number.isInteger(every) || every < 1 || every > 52) throw new IgError('recycle.every must be 1 to 52');
  if (unit !== 'week' && unit !== 'month') throw new IgError('recycle.unit must be week or month');
  return { enabled: true, gap: every, gapFreq: unit, ...(o.times != null ? { expireCount: o.times } : {}) };
}
