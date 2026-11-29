/* eslint-disable @typescript-eslint/no-explicit-any -- untyped Slack JSON and route-handler test doubles */
/**
 * Question Slack notify (heads-up on ask, DM on escalate, daily stale nudge).
 * ALL DATA HERE IS SAMPLE DATA (fake people, Slack ids, tokens), labelled "SAMPLE".
 * App code runs as bureau_app (DATABASE_URL); seeding uses the admin pool. No network: fetch is
 * stubbed and any call that is not a mocked Slack endpoint throws.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { randomBytes } from 'crypto';
import {
  admin, q, uid, cleanup, createWorkspace, createUser, addMember, createOAuthToken, ALL_SCOPES,
  type Member, type Workspace,
} from './helpers/clone-fixtures';

let sessionUser: { id: string; email: string } | null = null;
vi.mock('next/headers', () => ({ cookies: async () => ({ get: () => undefined, delete: () => undefined }) }));
vi.mock('@supabase/ssr', () => ({
  createServerClient: () => ({ auth: { getUser: async () => ({ data: { user: sessionUser } }) } }),
}));

const SIGNING = 'SAMPLE-signing-secret-' + randomBytes(8).toString('hex');
process.env.SLACK_SIGNING_SECRET = SIGNING;
process.env.SLACK_CLIENT_ID = 'SAMPLE.client.id';
process.env.SLACK_CLIENT_SECRET = 'SAMPLE-client-secret-' + randomBytes(8).toString('hex');
process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://supabase.invalid';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'test-anon-key';
process.env.NEXT_PUBLIC_APP_URL = 'https://bureau.sample.invalid';
process.env.BUREAU_ACTIVITY_ENCRYPTION_KEY = randomBytes(32).toString('base64');
delete process.env.SLACK_BOT_TOKEN;
delete process.env.BUREAU_ENABLE_LLM_REVIEW;

type Call = { url: string; method: string; body: any; auth: string | null };
const calls: Call[] = [];
let slackHandlers: Record<string, (body: any, auth: string | null) => any> = {};
const parseBody = (init: any) => {
  const raw = init?.body ? String(init.body) : '';
  const ct = String(init?.headers?.['content-type'] || '');
  if (ct.includes('json')) return JSON.parse(raw || '{}');
  return Object.fromEntries(new URLSearchParams(raw));
};
vi.stubGlobal('fetch', async (url: any, init?: any) => {
  const u = String(url);
  const auth = init?.headers?.authorization ?? null;
  if (u.startsWith('https://slack.com/api/')) {
    const method = u.slice('https://slack.com/api/'.length);
    const body = parseBody(init);
    calls.push({ url: u, method, body, auth });
    const h = slackHandlers[method];
    const out = h ? h(body, auth) : { ok: true };
    return new Response(JSON.stringify(out), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  throw new Error(`Unexpected network call in test: ${u}`);
});
const callsOf = (m: string) => calls.filter(c => c.method === m);
const dmPosts = () => callsOf('chat.postMessage').filter(c => String(c.body?.channel || '').startsWith('D'));

let drainBackground: () => Promise<void>;
let notifyQuestion: typeof import('../lib/slack/notify-question').notifyQuestion;
let nudgeStaleQuestions: typeof import('../lib/slack/notify-question').nudgeStaleQuestions;
let encryptBotToken: typeof import('../lib/slack/token-crypto').encryptBotToken;
let verifyMod: typeof import('../lib/slack/verify');
let eventsPost: any, questionsPost: any, mcpPost: any, cronGet: any;

let W: Workspace;
let ada: Member;
let jack: Member;
let travis: Member; // SAMPLE: unlinked, like someone who chose not to connect Slack
let team: string;
const BOT_TOKEN = 'xoxb-SAMPLE-' + randomBytes(10).toString('hex');
const SL = { ada: 'UADASAMPLE', jack: 'UJACKSAMPLE' };
let jackClone: string, adaClone: string, travisClone: string;
let adaTok: string, jackTok: string;

const nowTs = () => String(Math.floor(Date.now() / 1000));
const sign = (ts: string, raw: string) => verifyMod.computeSlackSignature(SIGNING, ts, raw);

async function postEvent(payload: any) {
  const raw = JSON.stringify(payload);
  const ts = nowTs();
  const res = await eventsPost(new NextRequest('http://localhost/api/slack/events', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-slack-request-timestamp': ts, 'x-slack-signature': sign(ts, raw) },
    body: raw,
  }));
  const text = await res.text();
  await drainBackground();
  let body: any = text; try { body = JSON.parse(text); } catch { /* text */ }
  return { status: res.status, body };
}

const mention = (user: string, text: string) => ({
  type: 'event_callback', team_id: team, event_id: `Ev${uid().toUpperCase()}`,
  event: { type: 'app_mention', user, text: `<@UBOTSAMPLE> ${text}`, channel: 'CSAMPLE1', ts: `1795500${Math.floor(Math.random() * 1e6)}.000100` },
});
const dm = (user: string, text: string) => ({
  type: 'event_callback', team_id: team, event_id: `Ev${uid().toUpperCase()}`,
  event: { type: 'message', channel_type: 'im', user, text, channel: 'DSAMPLE1', ts: `1795600${Math.floor(Math.random() * 1e6)}.000200` },
});

async function asUser(handler: any, user: Member | null, url: string, init: { method?: string; body?: any } = {}) {
  sessionUser = user ? { id: user.userId, email: user.email } : null;
  try {
    const headers: Record<string, string> = {};
    if (init.body !== undefined) headers['content-type'] = 'application/json';
    const res = await handler(new NextRequest(url, {
      method: init.method || (init.body !== undefined ? 'POST' : 'GET'),
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    }));
    await drainBackground();
    const text = await res.text();
    let body: any = text; try { body = JSON.parse(text); } catch { /* text */ }
    return { status: res.status, body, text };
  } finally { sessionUser = null; }
}

const mcp = async (token: string, name: string, args: any = {}) => {
  const res = await mcpPost(new NextRequest('http://localhost/api/mcp', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  }));
  await drainBackground();
  const body = await res.json();
  return { status: res.status, body, data: body.result ? JSON.parse(body.result.content[0].text) : undefined };
};

beforeAll(async () => {
  ({ drainBackground } = await import('../lib/slack/background'));
  ({ notifyQuestion, nudgeStaleQuestions } = await import('../lib/slack/notify-question'));
  ({ encryptBotToken } = await import('../lib/slack/token-crypto'));
  verifyMod = await import('../lib/slack/verify');
  ({ POST: eventsPost } = await import('../app/api/slack/events/route'));
  ({ POST: questionsPost } = await import('../app/api/questions/route'));
  ({ POST: mcpPost } = await import('../app/api/mcp/route'));
  ({ GET: cronGet } = await import('../app/api/cron/question-nudge/route'));

  W = await createWorkspace('notifyW');
  ada = W.owner;
  jack = await createUser('jack'); await addMember(W.id, jack, 'member');
  travis = await createUser('travis'); await addMember(W.id, travis, 'member');

  const [jc] = await q(`INSERT INTO bureau.digital_clones (workspace_id, owner_user_id, display_name, handle, vendor)
                        VALUES ($1, $2, 'Jack (SAMPLE)', $3, 'anthropic') RETURNING id`, [W.id, jack.userId, `jack-${uid()}`]);
  jackClone = jc.id;
  const [ac] = await q(`INSERT INTO bureau.digital_clones (workspace_id, owner_user_id, display_name, handle, vendor)
                        VALUES ($1, $2, 'Ada (SAMPLE)', $3, 'openai') RETURNING id`, [W.id, ada.userId, `ada-${uid()}`]);
  adaClone = ac.id;
  const [tc] = await q(`INSERT INTO bureau.digital_clones (workspace_id, owner_user_id, display_name, handle, vendor)
                        VALUES ($1, $2, 'Travis (SAMPLE unlinked)', $3, 'custom') RETURNING id`, [W.id, travis.userId, `travis-${uid()}`]);
  travisClone = tc.id;

  adaTok = (await createOAuthToken({ workspaceId: W.id, userId: ada.userId, scopes: ALL_SCOPES })).token;
  jackTok = (await createOAuthToken({ workspaceId: W.id, userId: jack.userId, scopes: ALL_SCOPES })).token;

  team = `T${uid().toUpperCase()}`;
  await q(
    `INSERT INTO bureau.slack_installations (workspace_id, team_id, installed_by, status, bot_user_id, team_name)
     VALUES ($1, $2, $3, 'active', 'UBOTSAMPLE', 'SAMPLE Highstreet')`,
    [W.id, team, ada.userId]
  );
  await q(
    `INSERT INTO bureau.slack_bot_tokens (team_id, workspace_id, encrypted_bot_token) VALUES ($1, $2, $3)`,
    [team, W.id, encryptBotToken(BOT_TOKEN, W.id, team)]
  );
  await q(
    `INSERT INTO bureau.slack_user_links (workspace_id, slack_team_id, slack_user_id, slack_email, slack_display_name, member_user_id, linked_how)
     VALUES ($1, $2, $3, $4, 'ada', $5, 'email'), ($1, $2, $6, $7, 'jack', $8, 'email')`,
    [W.id, team, SL.ada, ada.email, ada.userId, SL.jack, jack.email, jack.userId]
  );

  slackHandlers = {
    'conversations.open': (b) => ({ ok: true, channel: { id: `D${String(b.users || 'X').slice(1, 9)}` } }),
  };
});

afterAll(async () => {
  await cleanup();
  await admin.end();
});

beforeEach(() => {
  calls.length = 0;
  slackHandlers['conversations.open'] = (b) => ({ ok: true, channel: { id: `D${String(b.users || 'X').slice(1, 9)}` } });
  delete slackHandlers['chat.postMessage'];
});

describe('question Slack notify', () => {
  it('web, MCP and Slack ask each DM the target once, not the asker', async () => {
    const web = await asUser(questionsPost, ada, 'http://localhost/api/questions', {
      body: { who: 'jack', question_text: 'SAMPLE web: is v2 on track?' },
    });
    expect(web.status).toBe(200);
    expect(web.body.questionId).toBeTruthy();
    expect(callsOf('conversations.open').map(c => c.body.users)).toEqual([SL.jack]);
    expect(dmPosts().length).toBe(1);
    expect(dmPosts()[0].auth).toBe(`Bearer ${BOT_TOKEN}`);
    expect(dmPosts()[0].body.text).toMatch(/asked your AI/);
    expect(dmPosts()[0].body.text).toContain('SAMPLE web');
    expect(JSON.stringify(dmPosts()[0].body)).not.toContain(BOT_TOKEN);
    const [row] = await q(`SELECT slack_asked_notified_at, target_user_id, source::text AS source FROM bureau.questions WHERE id = $1`, [web.body.questionId]);
    expect(row.target_user_id).toBe(jack.userId);
    expect(row.source).toBe('web');
    expect(row.slack_asked_notified_at).toBeTruthy();

    calls.length = 0;
    const asked = await mcp(adaTok, 'bureau_ask_question', { who: 'jack', question_text: 'SAMPLE mcp: blockers?' });
    expect(asked.data.status).toBe('asked');
    expect(callsOf('conversations.open').map(c => c.body.users)).toEqual([SL.jack]);
    expect(dmPosts().length).toBe(1);
    expect(dmPosts()[0].body.text).toContain('SAMPLE mcp');

    calls.length = 0;
    await postEvent(mention(SL.ada, 'ask jack SAMPLE slack: ship date?'));
    const opens = callsOf('conversations.open').filter(c => c.body.users === SL.jack);
    expect(opens.length).toBe(1);
    expect(dmPosts().some(c => String(c.body.text).includes('SAMPLE slack'))).toBe(true);
    expect(callsOf('conversations.open').every(c => c.body.users !== SL.ada)).toBe(true);
  });

  it('self-ask does not DM and is claimed so the cron will not nudge', async () => {
    const r = await asUser(questionsPost, ada, 'http://localhost/api/questions', {
      body: { who: 'ada', question_text: 'SAMPLE self-ask: remind me later' },
    });
    expect(r.status).toBe(200);
    expect(callsOf('conversations.open').length).toBe(0);
    expect(dmPosts().length).toBe(0);
    const [row] = await q(`SELECT slack_asked_notified_at FROM bureau.questions WHERE id = $1`, [r.body.questionId]);
    expect(row.slack_asked_notified_at).toBeTruthy();
    await q(`UPDATE bureau.questions SET asked_at = NOW() - INTERVAL '25 hours' WHERE id = $1`, [r.body.questionId]);
    const due = await q(`SELECT id FROM bureau.list_questions_due_slack_nudge() WHERE id = $1`, [r.body.questionId]);
    expect(due).toEqual([]);
  });

  it('unlinked members (no auto-link, no email fallback) get no DM; the question is still created; cron retries after they link', async () => {
    const r = await asUser(questionsPost, ada, 'http://localhost/api/questions', {
      body: { who: 'travis', question_text: 'SAMPLE for unlinked travis' },
    });
    expect(r.status).toBe(200);
    expect(r.body.questionId).toBeTruthy();
    expect(calls.length).toBe(0);
    expect(await q(`SELECT * FROM bureau.slack_user_links WHERE member_user_id = $1`, [travis.userId])).toEqual([]);
    const [row] = await q(`SELECT slack_asked_notified_at FROM bureau.questions WHERE id = $1`, [r.body.questionId]);
    expect(row.slack_asked_notified_at).toBeNull();

    await q(`UPDATE bureau.questions SET asked_at = NOW() - INTERVAL '25 hours' WHERE id = $1`, [r.body.questionId]);
    const first = await nudgeStaleQuestions();
    expect(first.sent).toBe(0);
    expect(calls.length).toBe(0);

    await q(
      `INSERT INTO bureau.slack_user_links (workspace_id, slack_team_id, slack_user_id, slack_email, slack_display_name, member_user_id, linked_how)
       VALUES ($1, $2, 'UTRAVISAMPLE', $3, 'travis', $4, 'manual')`,
      [W.id, team, travis.email, travis.userId]
    );
    const second = await nudgeStaleQuestions();
    expect(second.sent).toBeGreaterThanOrEqual(1);
    expect(callsOf('conversations.open').some(c => c.body.users === 'UTRAVISAMPLE')).toBe(true);
    expect(dmPosts().some(c => String(c.body.text).includes('still open'))).toBe(true);
  });

  it('claim-then-send: a second notify does not DM twice; a Slack failure is logged without the token', async () => {
    const r = await asUser(questionsPost, ada, 'http://localhost/api/questions', {
      body: { who: 'jack', question_text: 'SAMPLE dedupe check' },
    });
    expect(dmPosts().length).toBe(1);
    const again = await notifyQuestion(r.body.questionId, 'asked');
    expect(again.status).toBe('claimed_elsewhere');
    expect(dmPosts().length).toBe(1);

    const r2 = await asUser(questionsPost, ada, 'http://localhost/api/questions', {
      body: { who: 'jack', question_text: 'SAMPLE open-fail' },
    });
    // The first notify already ran successfully. Re-open a fresh question and fail the API before sending by
    // calling notify on a new row with a stubbed failure — use an admin-reset so we can test the log path.
    await q(`UPDATE bureau.questions SET slack_asked_notified_at = NULL WHERE id = $1`, [r2.body.questionId]);
    slackHandlers['conversations.open'] = () => ({ ok: false, error: 'cannot_dm_bot' });
    const errors: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: any[]) => { errors.push(args.map(String).join(' ')); });
    try {
      const failed = await notifyQuestion(r2.body.questionId, 'asked');
      expect(failed.status).toBe('send_failed');
      expect(failed.reason).toBe('cannot_dm_bot');
      expect(errors.join('\n')).toMatch(/cannot_dm_bot/);
      expect(errors.join('\n')).not.toContain(BOT_TOKEN);
      const joined = errors.join('\n');
      expect(joined).not.toMatch(/v1:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+/);
      const [claimed] = await q(`SELECT slack_asked_notified_at FROM bureau.questions WHERE id = $1`, [r2.body.questionId]);
      expect(claimed.slack_asked_notified_at).toBeTruthy();
    } finally { spy.mockRestore(); }
  });

  it('escalation sends a second, different DM, and the person can answer it in Slack', async () => {
    const asked = await mcp(adaTok, 'bureau_ask_question', { who: 'jack', question_text: 'SAMPLE decision: ship Friday?' });
    expect(asked.data.status).toBe('asked');
    expect(dmPosts().length).toBe(1);
    expect(dmPosts()[0].body.text).toMatch(/asked your AI/);
    const qid = asked.data.question_id as string;

    calls.length = 0;
    const esc = await mcp(jackTok, 'bureau_escalate_question', { question_id: qid, escalation_reason: 'SAMPLE: this is a decision' });
    expect(esc.data).toEqual({ success: true });
    expect(dmPosts().length).toBe(1);
    expect(dmPosts()[0].body.text).toMatch(/Your AI needs you/);
    expect(dmPosts()[0].body.text).toContain('SAMPLE: this is a decision');
    const [row] = await q(`SELECT status::text, slack_escalated_notified_at FROM bureau.questions WHERE id = $1`, [qid]);
    expect(row.status).toBe('escalated');
    expect(row.slack_escalated_notified_at).toBeTruthy();

    calls.length = 0;
    await postEvent(dm(SL.jack, `answer ${qid.slice(0, 8)} SAMPLE: shipping Friday`));
    const [done] = await q(`SELECT status::text, answer_text, answered_by_clone FROM bureau.questions WHERE id = $1`, [qid]);
    expect(done).toMatchObject({ status: 'answered', answer_text: 'SAMPLE: shipping Friday', answered_by_clone: false });
    expect(callsOf('chat.postMessage').some(c => c.body.text === 'Answered.')).toBe(true);
  });

  it('cron requires CRON_SECRET, skips fresh questions, nudges stale open/escalated once per day, and MCP tool text has no LLM', async () => {
    const saved = process.env.CRON_SECRET;
    try {
      delete process.env.CRON_SECRET;
      const unauth = await cronGet(new NextRequest('http://localhost/api/cron/question-nudge', { headers: { authorization: 'Bearer nope' } }));
      expect(unauth.status).toBe(401);

      process.env.CRON_SECRET = randomBytes(24).toString('hex');
      const fresh = await asUser(questionsPost, ada, 'http://localhost/api/questions', {
        body: { who: 'jack', question_text: 'SAMPLE fresh cron' },
      });
      calls.length = 0;
      const tooSoon = await cronGet(new NextRequest('http://localhost/api/cron/question-nudge', { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } }));
      expect(tooSoon.status).toBe(200);
      const body = await tooSoon.json();
      expect(body.sent).toBe(0);
      expect(callsOf('chat.postMessage').length).toBe(0);

      await q(`UPDATE bureau.questions SET asked_at = NOW() - INTERVAL '25 hours' WHERE id = $1`, [fresh.body.questionId]);
      const first = await cronGet(new NextRequest('http://localhost/api/cron/question-nudge', { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } }));
      expect(first.status).toBe(200);
      const firstBody = await first.json();
      expect(firstBody.sent).toBeGreaterThanOrEqual(1);
      expect(dmPosts().some(c => String(c.body.text).includes('still open'))).toBe(true);
      expect(JSON.stringify(firstBody)).not.toContain(BOT_TOKEN);

      calls.length = 0;
      const second = await cronGet(new NextRequest('http://localhost/api/cron/question-nudge', { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } }));
      const secondBody = await second.json();
      expect(secondBody.sent).toBe(0);
      expect(dmPosts().length).toBe(0);
    } finally {
      if (saved === undefined) delete process.env.CRON_SECRET; else process.env.CRON_SECRET = saved;
    }

    const list = await mcpPost(new NextRequest('http://localhost/api/mcp', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${adaTok}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    }));
    const listed = await list.json();
    const tools = listed.result.tools as Array<{ name: string; description: string }>;
    const escalate = tools.find(t => t.name === 'bureau_escalate_question')!;
    const answer = tools.find(t => t.name === 'bureau_answer_question')!;
    const getQ = tools.find(t => t.name === 'bureau_get_questions')!;
    expect(escalate.description).toMatch(/cannot answer/i);
    expect(escalate.description).toMatch(/decision/);
    expect(answer.description).toMatch(/Bureau data/);
    expect(getQ.description).toMatch(/Bureau data/);
    const blob = `${escalate.description} ${answer.description} ${getQ.description}`;
    expect(blob).not.toMatch(/LLM|OpenAI|paid model/i);
  });
});
