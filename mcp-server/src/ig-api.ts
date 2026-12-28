/// POST /api/ig — the app's Instagram calls: { op, ...args }. The same
/// functions back the MCP tools. Setting the key, approving a post and the
/// "publish from MCP without approval" switch are for the phone only
/// (X-Device-Key), so the MCP URL alone cannot do them.

import * as ig from './instagram';
import * as auto from './instagram-auto';
import * as page from './instagram-page';
import { IgError, type PostInput } from './instagram';

type Body = Record<string, unknown>;

const s = (b: Body, k: string): string => {
  const v = b[k];
  if (typeof v !== 'string' || v.trim() === '') throw new IgError(`"${k}" is required`);
  return v.trim();
};
const o = (b: Body, k: string): string | undefined => (typeof b[k] === 'string' && b[k] !== '' ? (b[k] as string) : undefined);

export function postInput(b: Body): PostInput {
  const media = b.media ?? (Array.isArray(b.media_urls) ? (b.media_urls as unknown[]).map((url) => ({ url })) : undefined);
  return {
    kind: o(b, 'kind') as PostInput['kind'],
    caption: typeof b.caption === 'string' ? b.caption : undefined,
    media: media as PostInput['media'],
    date: o(b, 'date'),
    time: o(b, 'time'),
    recycle: b.recycle && typeof b.recycle === 'object' ? (b.recycle as PostInput['recycle']) : undefined,
    cover: b.cover === null || b.cover === '' ? null : typeof b.cover === 'string' ? b.cover : undefined,
    trial:
      b.trial === null || b.trial === '' || b.trial === 'none' || b.trial === false
        ? null
        : typeof b.trial === 'string'
          ? (b.trial as PostInput['trial'])
          : undefined,
  };
}

export function ruleInput(b: Body): auto.RuleInput {
  const kw = b.keywords;
  return {
    type: o(b, 'type') as auto.RuleType,
    name: o(b, 'name'),
    keywords: Array.isArray(kw) ? kw.map(String) : typeof kw === 'string' ? kw.split(/[,،]/) : [],
    dm_text: o(b, 'dm_text'),
    link_title: o(b, 'link_title'),
    link_url: o(b, 'link_url'),
    reply_text: o(b, 'reply_text'),
    post_id: o(b, 'post_id'),
  };
}

const PHONE_ONLY = new Set(['set_key', 'clear_key', 'approve', 'set_mcp_direct']);

export async function igApi(db: D1Database, serverTz: string, b: Body, origin: string, phone: () => Promise<boolean>): Promise<unknown> {
  const op = s(b, 'op');
  if (PHONE_ONLY.has(op) && !(await phone())) throw new IgError('Only the registered phone can do this.');
  if (op === 'set_timezone') return ig.setTimeZone(db, b.timezone, serverTz);
  // Dates and times in the app's chosen time zone (sent with each call),
  // never the phone's clock.
  const tz = await ig.igTimeZone(db, b.timezone, serverTz);
  switch (op) {
    case 'status':
      return ig.status(db, tz);
    case 'overview':
      return ig.overview(db, tz, s(b, 'project_id'));
    case 'set_key':
      return ig.setKey(db, b.key);
    case 'clear_key':
      await ig.clearKey(db);
      return { ok: true };
    case 'set_mcp_direct':
      await ig.setMcpDirect(db, b.on === true);
      return ig.status(db);
    case 'accounts':
      return ig.listAccounts(db, s(b, 'project_id'));
    case 'link':
      return ig.linkAccount(db, s(b, 'project_id'), s(b, 'account_id'));
    case 'unlink':
      return ig.unlinkAccount(db, s(b, 'project_id'), s(b, 'account_id'));
    case 'connect':
      return ig.connectUrl(db, s(b, 'project_id'), origin);
    case 'limits':
      return ig.limits(db, o(b, 'project_id'));
    case 'queue':
      return ig.queue(db, tz, {
        projectId: o(b, 'project_id'),
        accountId: o(b, 'account_id'),
        from: o(b, 'from'),
        days: typeof b.days === 'number' ? b.days : undefined,
        withPublished: b.with_published === true,
      });
    case 'archive':
      return ig.archive(db, tz, {
        projectId: o(b, 'project_id'),
        accountId: o(b, 'account_id'),
        days: typeof b.days === 'number' ? b.days : undefined,
      });
    case 'create_post':
      return ig.createPost(db, tz, s(b, 'project_id'), o(b, 'account_id') ?? null, postInput(b), 'app');
    case 'update_post':
      return ig.updatePost(db, tz, s(b, 'post_id'), postInput(b), 'app');
    case 'delete_post':
      return ig.deletePost(db, s(b, 'post_id'));
    case 'approve':
      return ig.approvePost(db, tz, s(b, 'post_id'), b.approve !== false);
    case 'retry_post':
      return ig.retryPost(db, tz, s(b, 'post_id'));
    case 'upload':
      return ig.startUpload(db, b.filename, b.content_type, b.size);
    case 'upload_done':
      return ig.completeUpload(db, b.upload_id);
    case 'conversations':
      return ig.conversations(db, { projectId: o(b, 'project_id'), accountId: o(b, 'account_id'), cursor: o(b, 'cursor') });
    case 'messages':
      return ig.messages(db, s(b, 'conversation_id'), o(b, 'cursor'));
    case 'send_message':
      return ig.sendMessage(db, s(b, 'conversation_id'), s(b, 'text'));
    case 'page_posts':
      return page.pagePosts(db, tz, {
        projectId: o(b, 'project_id'),
        accountId: o(b, 'account_id'),
        cursor: o(b, 'cursor'),
        kind: o(b, 'kind'),
        sync: b.sync !== false,
      });
    case 'post_stats':
      return page.postStats(db, tz, { accountId: s(b, 'account_id'), postId: s(b, 'post_id'), story: b.story === true });
    case 'mark_trial':
      return page.markTrial(db, tz, {
        accountId: s(b, 'account_id'),
        postId: s(b, 'post_id'),
        on: b.on !== false,
        graduated: typeof b.graduated === 'boolean' ? b.graduated : null,
        strategy: o(b, 'strategy') ?? null,
      });
    case 'trial_stats':
      return page.trialStats(db, tz, {
        projectId: o(b, 'project_id'),
        accountId: o(b, 'account_id'),
        days: typeof b.days === 'number' ? b.days : undefined,
      });
    case 'mark_read':
      return ig.markRead(db, s(b, 'conversation_id'));
    case 'unread':
      return ig.unreadConversations(db);
    case 'commented_posts':
      return ig.commentedPosts(db, { projectId: o(b, 'project_id'), accountId: o(b, 'account_id') });
    case 'comments':
      return ig.comments(db, s(b, 'post_id'), s(b, 'account_id'));
    case 'reply_comment':
      return ig.replyComment(db, s(b, 'comment_id'), s(b, 'text'));
    case 'hide_comment':
      return ig.hideComment(db, s(b, 'comment_id'), b.hide !== false);
    case 'rules':
      return auto.listRules(db, s(b, 'project_id'), o(b, 'account_id'));
    case 'create_rule':
      return auto.createRule(db, s(b, 'project_id'), o(b, 'account_id') ?? null, ruleInput(b), 'app');
    case 'set_rule_active':
      return auto.setRuleActive(db, s(b, 'rule_id'), b.on !== false, await phone());
    case 'delete_rule':
      return auto.deleteRule(db, s(b, 'rule_id'));
    case 'ice_breakers':
      return auto.getIceBreakers(db, s(b, 'account_id'));
    case 'set_ice_breakers':
      return auto.setIceBreakers(db, s(b, 'account_id'), b.questions);
    case 'stats':
      return auto.stats(db, tz, s(b, 'project_id'), o(b, 'account_id'), typeof b.days === 'number' ? b.days : 30);
    case 'set_recycling':
      return auto.setRecycling(db, s(b, 'post_id'), {
        on: b.on !== false,
        every: typeof b.every === 'number' ? b.every : undefined,
        unit: o(b, 'unit') as 'week' | 'month' | undefined,
        times: typeof b.times === 'number' ? b.times : null,
      });
    default:
      throw new IgError(`unknown op ${op}`);
  }
}
