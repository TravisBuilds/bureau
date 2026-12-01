/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Opt-in clone wake webhooks. ALL DATA HERE IS SAMPLE DATA (fake people, keys, ids), labelled "SAMPLE".
 * App code runs as bureau_app (DATABASE_URL); seeding uses the admin pool. No network: wakeIo.lookup
 * and wakeIo.transport are stubbed; unexpected transports throw.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { Pool } from 'pg';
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

process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://supabase.invalid';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'test-anon-key';
process.env.NEXT_PUBLIC_APP_URL = 'https://bureau.sample.invalid';
process.env.BUREAU_ACTIVITY_ENCRYPTION_KEY = randomBytes(32).toString('base64');
delete process.env.BUREAU_ENABLE_LLM_REVIEW;

const SAMPLE_URL = 'https://api2.cursor.sh/automations/webhook/samp13wake01';
const SAMPLE_KEY = 'crsr_SAMPLE_test_key_not_real_0001';
const PRIVATE_LOOKUP = async () => [{ address: '127.0.0.1', family: 4 as const }];
const PUBLIC_LOOKUP = async (hostname: string) => {
  if (hostname === 'api2.cursor.sh') return [{ address: '8.8.8.8', family: 4 as const }];
  throw new Error(`unexpected lookup: ${hostname}`);
};

import { parseWakeUrl, isPrivateOrReservedIp, validateSenderKey, WakeUrlError, wakeIo, WAKE_HOST } from '../lib/clone-wake/ssrf';
import { encryptWakeField, decryptWakeField } from '../lib/clone-wake/crypto';

type Posted = { url: string; headers: Record<string, string>; body: string };
const posts: Posted[] = [];
let transportStatus: number | ((req: Posted) => number) = 200;

const stubTransport = async (req: { url: string; headers: Record<string, string>; body: string }) => {
  posts.push({ url: req.url, headers: req.headers, body: req.body });
  const status = typeof transportStatus === 'function' ? transportStatus(posts[posts.length - 1]) : transportStatus;
  return { status };
};

let drainBackground: () => Promise<void>;
let wakeClone: typeof import('../lib/clone-wake/notify').wakeClone;
let testWakePing: typeof import('../lib/clone-wake/notify').testWakePing;
let retryFailedWakes: typeof import('../lib/clone-wake/notify').retryFailedWakes;
let questionsPost: any, mcpPost: any, cronGet: any;
let listGet: any, itemPut: any, itemDelete: any, testPost: any;

let W: Workspace;
let ada: Member;
let jack: Member;
let other: Workspace;
let jackClone: string, adaClone: string;
let adaTok: string, jackTok: string;

async function asUser(handler: any, user: Member | null, url: string, init: { method?: string; body?: any; params?: Record<string, string> } = {}) {
  sessionUser = user ? { id: user.userId, email: user.email } : null;
  try {
    const headers: Record<string, string> = {};
    if (init.body !== undefined) headers['content-type'] = 'application/json';
    const idMatch = url.match(/\/clones\/([0-9a-f-]{36})(?:\/|$)/i);
    const ctx = init.params
      ? { params: Promise.resolve(init.params) }
      : (idMatch ? { params: Promise.resolve({ id: idMatch[1] }) } : undefined);
    const res = await handler(new NextRequest(url, {
      method: init.method || (init.body !== undefined ? 'POST' : 'GET'),
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    }), ctx);
    await drainBackground();
    const text = await res.text();
    let body: any = text; try { body = JSON.parse(text); } catch { /* text */ }
    return { status: res.status, body, text };
  } finally { sessionUser = null; }
}

const mcp = async (token: string, name: string, args: any = {}) => {
  const res = await mcpPost(new NextRequest('http://localhost/api/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  }));
  await drainBackground();
  const body = await res.json();
  return { status: res.status, body, data: body.result ? JSON.parse(body.result.content[0].text) : undefined };
};

beforeAll(async () => {
  wakeIo.lookup = PUBLIC_LOOKUP as any;
  wakeIo.transport = stubTransport;
  ({ drainBackground } = await import('../lib/slack/background'));
  ({ wakeClone, testWakePing, retryFailedWakes } = await import('../lib/clone-wake/notify'));
  ({ POST: questionsPost } = await import('../app/api/questions/route'));
  ({ POST: mcpPost } = await import('../app/api/mcp/route'));
  ({ GET: cronGet } = await import('../app/api/cron/question-nudge/route'));
  ({ GET: listGet } = await import('../app/api/clones/wake-webhook/route'));
  ({ PUT: itemPut, DELETE: itemDelete } = await import('../app/api/clones/[id]/wake-webhook/route'));
  ({ POST: testPost } = await import('../app/api/clones/[id]/wake-webhook/test/route'));

  W = await createWorkspace('wakeW');
  ada = W.owner;
  jack = await createUser('jack'); await addMember(W.id, jack, 'member');
  other = await createWorkspace('wakeOther');

  const [jc] = await q(`INSERT INTO bureau.digital_clones (workspace_id, owner_user_id, display_name, handle, vendor)
                        VALUES ($1, $2, 'Jack (SAMPLE)', $3, 'cursor') RETURNING id`, [W.id, jack.userId, `jack-${uid()}`]);
  jackClone = jc.id;
  const [ac] = await q(`INSERT INTO bureau.digital_clones (workspace_id, owner_user_id, display_name, handle, vendor)
                        VALUES ($1, $2, 'Ada (SAMPLE)', $3, 'openai') RETURNING id`, [W.id, ada.userId, `ada-${uid()}`]);
  adaClone = ac.id;

  adaTok = (await createOAuthToken({ workspaceId: W.id, userId: ada.userId, scopes: ALL_SCOPES })).token;
  jackTok = (await createOAuthToken({ workspaceId: W.id, userId: jack.userId, scopes: ALL_SCOPES })).token;
});

afterAll(async () => {
  wakeIo.lookup = (await import('node:dns/promises')).lookup;
  wakeIo.transport = null;
  await cleanup();
  await admin.end();
});

beforeEach(() => {
  posts.length = 0;
  transportStatus = 200;
  wakeIo.lookup = PUBLIC_LOOKUP as any;
  wakeIo.transport = stubTransport;
});

afterEach(() => {
  posts.length = 0;
});

describe('SSRF and URL/key validation', () => {
  it('accepts only the Grok Bot webhook host, https, port 443, and a webhook path', () => {
    expect(parseWakeUrl(SAMPLE_URL).href).toBe(SAMPLE_URL);
    const bad = [
      ['http://api2.cursor.sh/automations/webhook/samp13wake01', 'url_not_https'],
      ['https://example.com/automations/webhook/samp13wake01', 'host_not_allowed'],
      ['https://evil.api2.cursor.sh/automations/webhook/samp13wake01', 'host_not_allowed'],
      ['https://api2.cursor.sh:8443/automations/webhook/samp13wake01', 'url_port'],
      ['https://user:pass@api2.cursor.sh/automations/webhook/samp13wake01', 'url_userinfo'],
      ['https://api2.cursor.sh/automations/webhook/samp13wake01?x=1', 'url_query'],
      ['https://api2.cursor.sh/other/samp13wake01', 'url_path'],
      ['https://127.0.0.1/automations/webhook/samp13wake01', 'host_not_allowed'],
      ['https://localhost/automations/webhook/samp13wake01', 'host_not_allowed'],
    ] as const;
    for (const [url, code] of bad) {
      try {
        parseWakeUrl(url);
        throw new Error(`expected ${code} for a rejected URL`);
      } catch (err) {
        expect(err).toBeInstanceOf(WakeUrlError);
        expect((err as WakeUrlError).code).toBe(code);
      }
    }
  });

  it('rejects private IPs and grok.com-style signing secrets', () => {
    expect(isPrivateOrReservedIp('127.0.0.1')).toBe(true);
    expect(isPrivateOrReservedIp('10.0.0.1')).toBe(true);
    expect(isPrivateOrReservedIp('192.168.1.1')).toBe(true);
    expect(isPrivateOrReservedIp('169.254.169.254')).toBe(true);
    expect(isPrivateOrReservedIp('::1')).toBe(true);
    expect(isPrivateOrReservedIp('fc00::1')).toBe(true);
    expect(isPrivateOrReservedIp('8.8.8.8')).toBe(false);
    expect(() => validateSenderKey('whsec_not_a_grok_bot_key_at_all')).toThrow(WakeUrlError);
    expect(() => validateSenderKey('short')).toThrow(WakeUrlError);
    expect(validateSenderKey(SAMPLE_KEY)).toBe(SAMPLE_KEY);
  });
});

describe('encryption and database guards', () => {
  it('encrypts with the clone-wake AAD and refuses a mismatched workspace or clone', () => {
    const enc = encryptWakeField('key', SAMPLE_KEY, W.id, jackClone);
    expect(enc.startsWith('v1:')).toBe(true);
    expect(enc).not.toContain(SAMPLE_KEY);
    expect(decryptWakeField('key', enc, W.id, jackClone)).toBe(SAMPLE_KEY);
    expect(() => decryptWakeField('key', enc, other.id, jackClone)).toThrow();
    expect(() => decryptWakeField('key', enc, W.id, adaClone)).toThrow();
    expect(() => decryptWakeField('url', enc, W.id, jackClone)).toThrow();
  });

  it('bureau_app has no grants on the secret table, no auth usage, and no oauth/slack token grants', async () => {
    const [g] = await q(`SELECT has_schema_privilege('bureau_app','auth','USAGE') AS auth_usage,
      (SELECT count(*)::int FROM pg_auth_members WHERE member = 'bureau_app'::regrole) AS memberships,
      (SELECT count(*)::int FROM information_schema.role_table_grants WHERE grantee='bureau_app'
         AND table_schema='bureau' AND table_name IN ('oauth_tokens','oauth_codes','oauth_device_codes','slack_bot_tokens','clone_wake_webhooks')) AS secret_grants`);
    expect(g).toEqual({ auth_usage: false, memberships: 0, secret_grants: 0 });
    const app = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
    try {
      await expect(app.query('SELECT * FROM bureau.clone_wake_webhooks')).rejects.toThrow(/permission denied/);
    } finally { await app.end(); }
  });

  it('definer functions pin search_path and are bureau_app-only', async () => {
    const rls = await q(`SELECT relname, relrowsecurity FROM pg_class WHERE relnamespace = 'bureau'::regnamespace AND relname IN ('clone_wake_webhooks','clone_wake_events') ORDER BY 1`);
    expect(rls).toEqual([
      { relname: 'clone_wake_events', relrowsecurity: true },
      { relname: 'clone_wake_webhooks', relrowsecurity: true },
    ]);
    const fns = await q(`SELECT p.proname, p.prosecdef, has_function_privilege('anon', p.oid, 'EXECUTE') AS anon,
        has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authd,
        has_function_privilege('bureau_app', p.oid, 'EXECUTE') AS app, array_to_string(p.proconfig, ';') AS cfg
      FROM pg_proc p WHERE p.pronamespace = 'bureau'::regnamespace AND p.proname IN
        ('clone_wake_upsert','clone_wake_remove','clone_wake_list_for_owner','clone_wake_get_for_clone','claim_question_wake') ORDER BY 1`);
    expect(fns.length).toBe(5);
    for (const f of fns) expect(f).toMatchObject({ prosecdef: true, anon: false, authd: false, app: true, cfg: 'search_path=bureau, pg_temp' });
  });
});

describe('owner UI API', () => {
  it('owner can register, see status without the key, test, and remove; another member cannot', async () => {
    const listed = await asUser(listGet, jack, 'http://localhost/api/clones/wake-webhook');
    expect(listed.status).toBe(200);
    expect(listed.body.clones.some((c: any) => c.clone_id === jackClone)).toBe(true);
    expect(listed.body.clones.every((c: any) => !('encrypted_sender_key' in c) && !('encrypted_url' in c))).toBe(true);

    const denied = await asUser(itemPut, ada, `http://localhost/api/clones/${jackClone}/wake-webhook`, {
      method: 'PUT', body: { url: SAMPLE_URL, key: SAMPLE_KEY },
    });
    expect(denied.status).toBe(403);
    expect(JSON.stringify(denied.body)).not.toContain(SAMPLE_KEY);

    const saved = await asUser(itemPut, jack, `http://localhost/api/clones/${jackClone}/wake-webhook`, {
      method: 'PUT', body: { url: SAMPLE_URL, key: SAMPLE_KEY },
    });
    expect(saved.status).toBe(200);
    expect(saved.body.clone.has_webhook).toBe(true);
    expect(saved.body.clone.url_host).toBe(WAKE_HOST);
    expect(JSON.stringify(saved.body)).not.toContain(SAMPLE_KEY);
    expect(JSON.stringify(saved.body)).not.toContain('encrypted_sender_key');

    const badHost = await asUser(itemPut, jack, `http://localhost/api/clones/${jackClone}/wake-webhook`, {
      method: 'PUT', body: { url: 'https://example.com/automations/webhook/samp13wake01', key: SAMPLE_KEY },
    });
    expect(badHost.status).toBe(400);
    expect(JSON.stringify(badHost.body)).not.toContain(SAMPLE_KEY);

    wakeIo.lookup = PRIVATE_LOOKUP as any;
    const privateReg = await asUser(itemPut, jack, `http://localhost/api/clones/${jackClone}/wake-webhook`, {
      method: 'PUT', body: { url: SAMPLE_URL, key: SAMPLE_KEY },
    });
    expect(privateReg.status).toBe(400);
    wakeIo.lookup = PUBLIC_LOOKUP as any;

    posts.length = 0;
    const tested = await asUser(testPost, jack, `http://localhost/api/clones/${jackClone}/wake-webhook/test`, { method: 'POST' });
    expect(tested.status).toBe(200);
    expect(posts.length).toBe(1);
    const testBody = JSON.parse(posts[0].body);
    expect(testBody.event).toBe('bureau.webhook.test');
    expect(testBody).not.toHaveProperty('question_id');
    expect(posts[0].headers.authorization).toBe(`Bearer ${SAMPLE_KEY}`);
    expect((await q(`SELECT count(*)::int n FROM bureau.questions`))[0].n).toBeGreaterThanOrEqual(0);

    const adaTest = await asUser(testPost, ada, `http://localhost/api/clones/${jackClone}/wake-webhook/test`, { method: 'POST' });
    expect(adaTest.status).toBe(403);

    const removed = await asUser(itemDelete, jack, `http://localhost/api/clones/${jackClone}/wake-webhook`, { method: 'DELETE' });
    expect(removed.status).toBe(200);
    const after = await asUser(listGet, jack, 'http://localhost/api/clones/wake-webhook');
    expect(after.body.clones.find((c: any) => c.clone_id === jackClone).has_webhook).toBe(false);
  });
});

describe('ask paths and claim-then-send', () => {
  async function registerJack() {
    const r = await asUser(itemPut, jack, `http://localhost/api/clones/${jackClone}/wake-webhook`, {
      method: 'PUT', body: { url: SAMPLE_URL, key: SAMPLE_KEY },
    });
    expect(r.status).toBe(200);
  }

  it('web, MCP and Slack-less web asks each POST once with question_id and no question text', async () => {
    await registerJack();
    posts.length = 0;
    const web = await asUser(questionsPost, ada, 'http://localhost/api/questions', {
      body: { who: 'jack', question_text: 'SAMPLE is the release on track?' },
    });
    expect(web.status).toBe(200);
    expect(posts.length).toBe(1);
    const body = JSON.parse(posts[0].body);
    expect(body.event).toBe('bureau.question.asked');
    expect(body.question_id).toBe(web.body.questionId);
    expect(body.hint).toMatch(/bureau_get_questions/);
    expect(JSON.stringify(body)).not.toMatch(/release on track/);
    expect(posts[0].headers.authorization).toBe(`Bearer ${SAMPLE_KEY}`);
    expect(JSON.stringify(body)).not.toContain(SAMPLE_KEY);

    posts.length = 0;
    const asked = await mcp(adaTok, 'bureau_ask_question', { who: 'jack', question_text: 'SAMPLE from MCP' });
    expect(asked.status).toBe(200);
    expect(posts.length).toBe(1);
    const mcpBody = JSON.parse(posts[0].body);
    expect(mcpBody.question_id).toBeTruthy();
    expect(JSON.stringify(mcpBody)).not.toMatch(/SAMPLE from MCP/);

    const list = await mcpPost(new NextRequest('http://localhost/api/mcp', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${adaTok}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    }));
    const tools = (await list.json()).result.tools as Array<{ name: string; description: string }>;
    const ask = tools.find((t) => t.name === 'bureau_ask_question')!;
    expect(ask.description).toMatch(/woken/);
    expect(ask.description).not.toMatch(/LLM|OpenAI|paid model/i);
  });

  it('self-ask still wakes; a second wake does not POST twice; escalate does not wake', async () => {
    await registerJack();
    posts.length = 0;
    const self = await asUser(questionsPost, jack, 'http://localhost/api/questions', {
      body: { who: 'jack', question_text: 'SAMPLE note to self' },
    });
    expect(self.status).toBe(200);
    expect(posts.length).toBe(1);
    await wakeClone(self.body.questionId, 'asked');
    expect(posts.length).toBe(1);

    posts.length = 0;
    const open = await asUser(questionsPost, ada, 'http://localhost/api/questions', {
      body: { who: 'jack', question_text: 'SAMPLE for escalate' },
    });
    expect(posts.length).toBe(1);
    const qid = open.body.questionId;
    posts.length = 0;
    const esc = await mcp(jackTok, 'bureau_escalate_question', { question_id: qid, escalation_reason: 'SAMPLE needs a person' });
    expect(esc.status).toBe(200);
    await drainBackground();
    expect(posts.length).toBe(0);
  });

  it('a failed POST stays retryable after the claim lock; a 200 is not retried; cron retries only undelivered', async () => {
    await registerJack();
    transportStatus = 500;
    posts.length = 0;
    const web = await asUser(questionsPost, ada, 'http://localhost/api/questions', {
      body: { who: 'jack', question_text: 'SAMPLE failed wake' },
    });
    expect(web.status).toBe(200);
    // one immediate retry inside the same task
    expect(posts.length).toBe(2);
    const qid = web.body.questionId;
    const row = (await q(`SELECT wake_asked_delivered_at, wake_asked_claimed_at FROM bureau.questions WHERE id = $1`, [qid]))[0];
    expect(row.wake_asked_delivered_at).toBeNull();

    posts.length = 0;
    const locked = await wakeClone(qid, 'retry');
    expect(locked.status).toBe('claimed_elsewhere');
    expect(posts.length).toBe(0);

    await q(`UPDATE bureau.questions SET wake_asked_claimed_at = NOW() - INTERVAL '2 minutes' WHERE id = $1`, [qid]);
    transportStatus = 200;
    const retried = await retryFailedWakes();
    expect(retried.sent).toBeGreaterThanOrEqual(1);
    expect(posts.length).toBeGreaterThanOrEqual(1);
    const delivered = (await q(`SELECT wake_asked_delivered_at FROM bureau.questions WHERE id = $1`, [qid]))[0];
    expect(delivered.wake_asked_delivered_at).toBeTruthy();

    posts.length = 0;
    await q(`UPDATE bureau.questions SET wake_asked_claimed_at = NOW() - INTERVAL '2 minutes' WHERE id = $1`, [qid]);
    const again = await retryFailedWakes();
    expect(again.sent).toBe(0);
    expect(posts.length).toBe(0);

    const ev = await q(`SELECT kind, outcome, error_class, url_host FROM bureau.clone_wake_events WHERE question_id = $1 ORDER BY created_at`, [qid]);
    expect(ev.some((e: any) => e.outcome === 'failed')).toBe(true);
    expect(ev.some((e: any) => e.outcome === 'sent' && e.kind === 'retry')).toBe(true);
    expect(ev.every((e: any) => !JSON.stringify(e).includes(SAMPLE_KEY))).toBe(true);
    expect(ev[0].url_host).toBe(WAKE_HOST);

    const saved = process.env.CRON_SECRET;
    try {
      delete process.env.CRON_SECRET;
      const unauth = await cronGet(new NextRequest('http://localhost/api/cron/question-nudge', { headers: { authorization: 'Bearer nope' } }));
      expect(unauth.status).toBe(401);
    } finally {
      if (saved === undefined) delete process.env.CRON_SECRET; else process.env.CRON_SECRET = saved;
    }
  });

  it('asks with no webhook do not POST, and a clone without a question target is skipped', async () => {
    await asUser(itemDelete, jack, `http://localhost/api/clones/${jackClone}/wake-webhook`, { method: 'DELETE' });
    posts.length = 0;
    const web = await asUser(questionsPost, ada, 'http://localhost/api/questions', {
      body: { who: 'jack', question_text: 'SAMPLE no webhook' },
    });
    expect(web.status).toBe(200);
    expect(posts.length).toBe(0);
    const direct = await wakeClone(web.body.questionId, 'asked');
    expect(direct.status).toBe('skipped');
  });
});
