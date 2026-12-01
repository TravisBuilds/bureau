import { NextRequest, NextResponse } from 'next/server';
import { timingSafeEqual } from 'crypto';
import { query } from '@/lib/db';

/**
 * GET /api/cron/activity-retention - delete activity log entries and work units past their 30-day expiry.
 * Called daily by Vercel Cron (vercel.json), which sends "Authorization: Bearer $CRON_SECRET".
 * Fails closed: without CRON_SECRET configured, nothing runs. Reads and the MCP tools already
 * ignore expired rows, so a missed run never exposes old entries.
 */
export async function GET(request: NextRequest) {
  const secret = process.env.CRON_SECRET || '';
  const header = request.headers.get('authorization') || '';
  const expected = `Bearer ${secret}`;
  const ok = secret.length >= 16 && header.length === expected.length &&
    timingSafeEqual(Buffer.from(header), Buffer.from(expected));
  if (!ok) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  try {
    const rows = await query<{ deleted: number }>(`SELECT bureau.purge_expired_activity() AS deleted`);
    const work = await query<{ deleted: number }>(`SELECT bureau.purge_expired_work_events() AS deleted`);
    const wakes = await query<{ deleted: number }>(`SELECT bureau.purge_expired_clone_wake_events() AS deleted`);
    return NextResponse.json({ deleted: rows[0]?.deleted ?? 0, work_units_deleted: work[0]?.deleted ?? 0, wake_events_deleted: wakes[0]?.deleted ?? 0 });
  } catch (error) {
    console.error('Activity retention job failed:', error);
    return NextResponse.json({ error: 'Retention job failed' }, { status: 500 });
  }
}
