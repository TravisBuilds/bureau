import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth-helpers';
import { ensureDefaultWorkspaceMembership } from '@/lib/post-login';
import { listWakeStatus, removeWakeWebhook, upsertWakeWebhook } from '@/lib/clone-wake/store';
import { WakeUrlError } from '@/lib/clone-wake/ssrf';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const USER_ERRORS: Record<string, { status: number; message: string }> = {
  url_invalid: { status: 400, message: 'That does not look like a webhook URL.' },
  url_not_https: { status: 400, message: 'The webhook URL must be HTTPS.' },
  url_userinfo: { status: 400, message: 'The webhook URL cannot include a username or password.' },
  url_query: { status: 400, message: 'The webhook URL should not have a query string.' },
  host_not_allowed: { status: 400, message: 'Only a Grok Bot routine webhook URL can be registered.' },
  url_port: { status: 400, message: 'The webhook URL must use port 443.' },
  url_path: { status: 400, message: 'Only a Grok Bot routine webhook URL can be registered.' },
  dns: { status: 400, message: 'Could not look up that webhook host.' },
  dns_private: { status: 400, message: 'That webhook address is not allowed.' },
  key_invalid: { status: 400, message: 'The sender key looks invalid.' },
  key_wrong_product: { status: 400, message: 'That key is not a Grok Bot routine sender key.' },
};

function userError(err: unknown): NextResponse | null {
  const code = err instanceof WakeUrlError ? err.code
    : err instanceof Error && /CLONE_NOT_OWNED/.test(err.message) ? 'CLONE_NOT_OWNED'
    : err instanceof Error && /WAKE_HOST_NOT_ALLOWED/.test(err.message) ? 'host_not_allowed'
    : null;
  if (code === 'CLONE_NOT_OWNED') {
    return NextResponse.json({ error: 'You can only register a webhook for your own clone.' }, { status: 403 });
  }
  if (code && USER_ERRORS[code]) {
    const e = USER_ERRORS[code];
    return NextResponse.json({ error: e.message }, { status: e.status });
  }
  return null;
}

async function ownerContext() {
  const user = await requireAuth();
  let workspaceId = user.workspaceId;
  if (!workspaceId) workspaceId = await ensureDefaultWorkspaceMembership(user.id, user.email);
  if (!workspaceId) return { error: NextResponse.json({ error: 'No workspace found' }, { status: 403 }) };
  return { user, workspaceId };
}

export async function GET(_request: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await ctx.params;
    if (!UUID_RE.test(id)) return NextResponse.json({ error: 'Not found' }, { status: 404 });
    const ctxn = await ownerContext();
    if ('error' in ctxn && ctxn.error) return ctxn.error;
    const { user, workspaceId } = ctxn as { user: { id: string }; workspaceId: string };
    const clones = await listWakeStatus(workspaceId, user.id);
    const clone = clones.find((c) => c.clone_id === id);
    if (!clone) return NextResponse.json({ error: 'Clone not found' }, { status: 404 });
    return NextResponse.json({ clone });
  } catch (error) {
    if (error instanceof Response) return error;
    const mapped = userError(error);
    if (mapped) return mapped;
    console.error('[clone-wake] get failed');
    return NextResponse.json({ error: 'Failed to load wake settings' }, { status: 500 });
  }
}

export async function PUT(request: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await ctx.params;
    if (!UUID_RE.test(id)) return NextResponse.json({ error: 'Not found' }, { status: 404 });
    const ctxn = await ownerContext();
    if ('error' in ctxn && ctxn.error) return ctxn.error;
    const { user, workspaceId } = ctxn as { user: { id: string }; workspaceId: string };
    const body = await request.json().catch(() => ({}));
    const url = typeof body.url === 'string' ? body.url : '';
    const key = body.key;
    await upsertWakeWebhook(workspaceId, id, user.id, url, key);
    const clones = await listWakeStatus(workspaceId, user.id);
    const clone = clones.find((c) => c.clone_id === id);
    return NextResponse.json({ ok: true, clone });
  } catch (error) {
    if (error instanceof Response) return error;
    const mapped = userError(error);
    if (mapped) return mapped;
    console.error('[clone-wake] register failed');
    return NextResponse.json({ error: 'Failed to save the webhook' }, { status: 500 });
  }
}

export async function DELETE(_request: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await ctx.params;
    if (!UUID_RE.test(id)) return NextResponse.json({ error: 'Not found' }, { status: 404 });
    const ctxn = await ownerContext();
    if ('error' in ctxn && ctxn.error) return ctxn.error;
    const { user, workspaceId } = ctxn as { user: { id: string }; workspaceId: string };
    const removed = await removeWakeWebhook(workspaceId, id, user.id);
    return NextResponse.json({ ok: true, removed });
  } catch (error) {
    if (error instanceof Response) return error;
    const mapped = userError(error);
    if (mapped) return mapped;
    console.error('[clone-wake] remove failed');
    return NextResponse.json({ error: 'Failed to remove the webhook' }, { status: 500 });
  }
}
