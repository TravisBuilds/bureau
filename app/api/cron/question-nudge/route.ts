import { NextRequest, NextResponse } from 'next/server';
import { cronAuthorized } from '@/lib/cron-auth';
import { nudgeStaleQuestions } from '@/lib/slack/notify-question';
import { retryFailedWakes } from '@/lib/clone-wake/notify';

/**
 * GET /api/cron/question-nudge - Slack-DM anyone who still has an open or escalated
 * question older than 24 hours (at most once per 24h per question). Called by Vercel Cron
 * (vercel.json, 16:00 UTC / 08:00 America/Vancouver in PST) with CRON_SECRET; fails closed
 * without it.
 */
export async function GET(request: NextRequest) {
  if (!cronAuthorized(request.headers.get('authorization'))) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  try {
    const result = await nudgeStaleQuestions();
    const wakes = await retryFailedWakes();
    return NextResponse.json({ ...result, wakes });
  } catch (error) {
    console.error('[slack] question nudge failed:', error instanceof Error ? error.message : 'error');
    return NextResponse.json({ error: 'Nudge job failed' }, { status: 500 });
  }
}
