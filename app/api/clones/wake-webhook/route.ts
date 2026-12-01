import { NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth-helpers';
import { ensureDefaultWorkspaceMembership } from '@/lib/post-login';
import { listWakeStatus } from '@/lib/clone-wake/store';

/**
 * GET /api/clones/wake-webhook — status of wake webhooks on clones the caller owns.
 * Never returns the sender key or the full URL.
 */
export async function GET() {
  try {
    const user = await requireAuth();
    let workspaceId = user.workspaceId;
    if (!workspaceId) {
      workspaceId = await ensureDefaultWorkspaceMembership(user.id, user.email);
    }
    if (!workspaceId) return NextResponse.json({ error: 'No workspace found' }, { status: 403 });
    const clones = await listWakeStatus(workspaceId, user.id);
    return NextResponse.json({ clones });
  } catch (error) {
    if (error instanceof Response) return error;
    console.error('[clone-wake] list failed');
    return NextResponse.json({ error: 'Failed to load wake settings' }, { status: 500 });
  }
}
