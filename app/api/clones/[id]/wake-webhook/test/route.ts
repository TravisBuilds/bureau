import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth-helpers';
import { ensureDefaultWorkspaceMembership } from '@/lib/post-login';
import { listWakeStatus } from '@/lib/clone-wake/store';
import { testWakePing } from '@/lib/clone-wake/notify';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * POST /api/clones/:id/wake-webhook/test — send a harmless test ping.
 * Does not create a question. Never returns the sender key.
 */
export async function POST(_request: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await ctx.params;
    if (!UUID_RE.test(id)) return NextResponse.json({ error: 'Not found' }, { status: 404 });
    const user = await requireAuth();
    let workspaceId = user.workspaceId;
    if (!workspaceId) workspaceId = await ensureDefaultWorkspaceMembership(user.id, user.email);
    if (!workspaceId) return NextResponse.json({ error: 'No workspace found' }, { status: 403 });

    const owned = await listWakeStatus(workspaceId, user.id);
    const clone = owned.find((c) => c.clone_id === id);
    if (!clone) return NextResponse.json({ error: 'You can only test a webhook for your own clone.' }, { status: 403 });
    if (!clone.has_webhook) return NextResponse.json({ error: 'No webhook is registered for this clone.' }, { status: 404 });

    const result = await testWakePing(id);
    if (result.status === 'sent') {
      const fresh = (await listWakeStatus(workspaceId, user.id)).find((c) => c.clone_id === id);
      return NextResponse.json({ ok: true, clone: fresh });
    }
    const message = result.reason === 'no_webhook'
      ? 'No webhook is registered for this clone.'
      : 'The ping did not go through. Check the routine is active and the key is current.';
    return NextResponse.json({ ok: false, error: message }, { status: result.status === 'skipped' ? 404 : 502 });
  } catch (error) {
    if (error instanceof Response) return error;
    console.error('[clone-wake] test failed');
    return NextResponse.json({ error: 'Failed to send the test ping' }, { status: 500 });
  }
}
