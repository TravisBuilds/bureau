/**
 * Opt-in clone wake: POST a signed (Bearer sender key) ping to the owner's registered
 * Grok Bot routine URL when a question is asked. Claim-then-send; failed pings stay
 * retryable. Payload is the question id and a short hint only — never the question text.
 */
import { decryptWakeField } from './crypto';
import { postWake, WakeUrlError, WAKE_HOST } from './ssrf';
import {
  claimQuestionWake,
  getWakeForClone,
  getWakeForQuestion,
  insertWakeEvent,
  listQuestionsDueCloneWake,
  markQuestionWakeDelivered,
  touchWakeWebhook,
  type WakeSecretRow,
} from './store';

export interface WakeResult {
  status: 'sent' | 'skipped' | 'claimed_elsewhere' | 'failed';
  reason?: string;
}

const ASK_HINT = 'A teammate asked your Bureau clone a question. Fetch it with bureau_get_questions and answer or escalate.';
const TEST_HINT = 'This is a Bureau test ping. Do not answer a question.';

function classify(err: unknown): string {
  if (err instanceof WakeUrlError) return err.code;
  return 'error';
}

function logFail(reason: string): void {
  // Never include the URL, key, or Authorization value.
  console.error(`[clone-wake] failed: ${reason}`);
}

async function decryptRow(row: WakeSecretRow): Promise<{ url: string; key: string }> {
  return {
    url: decryptWakeField('url', row.encrypted_url, row.workspace_id, row.clone_id),
    key: decryptWakeField('key', row.encrypted_sender_key, row.workspace_id, row.clone_id),
  };
}

async function postOnce(
  row: WakeSecretRow,
  body: unknown,
): Promise<{ status: number; durationMs: number } | { error: string; durationMs: number }> {
  const started = Date.now();
  try {
    const { url, key } = await decryptRow(row);
    const out = await postWake({ url, senderKey: key, body });
    return out;
  } catch (err) {
    return { error: classify(err), durationMs: Date.now() - started };
  }
}

function isOk(out: { status?: number; error?: string }): boolean {
  return out.status === 200;
}

async function postWithRetry(
  row: WakeSecretRow,
  body: unknown,
): Promise<{ status?: number; durationMs: number; error?: string }> {
  const first = await postOnce(row, body);
  if (isOk(first)) return first;
  // One immediate retry on a non-200 or transport error, then leave the question retryable.
  const second = await postOnce(row, body);
  if (isOk(second)) return second;
  return second;
}

export async function wakeClone(questionId: string, kind: 'asked' | 'retry' = 'asked'): Promise<WakeResult> {
  const preview = await getWakeForQuestion(questionId);
  if (!preview) return { status: 'skipped', reason: 'no_webhook' };
  if (preview.question_status && preview.question_status !== 'open') {
    return { status: 'skipped', reason: 'not_open' };
  }

  const claimed = await claimQuestionWake(questionId);
  if (!claimed) return { status: 'claimed_elsewhere' };

  const body = {
    event: 'bureau.question.asked',
    question_id: claimed.id,
    hint: ASK_HINT,
    asked_at: claimed.asked_at instanceof Date ? claimed.asked_at.toISOString() : String(claimed.asked_at),
  };

  const out = await postWithRetry(preview, body);
  if (out.status === 200) {
    await markQuestionWakeDelivered(questionId);
    await touchWakeWebhook(preview.clone_id, 'delivered', null);
    await insertWakeEvent({
      workspaceId: preview.workspace_id,
      cloneId: preview.clone_id,
      questionId,
      kind,
      outcome: 'sent',
      httpStatus: 200,
      urlHost: WAKE_HOST,
      durationMs: out.durationMs,
    });
    return { status: 'sent' };
  }

  const reason = out.error || (out.status ? `http_${out.status}` : 'error');
  logFail(reason);
  await touchWakeWebhook(preview.clone_id, 'error', reason.slice(0, 80));
  await insertWakeEvent({
    workspaceId: preview.workspace_id,
    cloneId: preview.clone_id,
    questionId,
    kind,
    outcome: 'failed',
    httpStatus: out.status ?? null,
    errorClass: reason.slice(0, 80),
    urlHost: WAKE_HOST,
    durationMs: out.durationMs,
  });
  return { status: 'failed', reason };
}

export async function testWakePing(cloneId: string): Promise<WakeResult> {
  const row = await getWakeForClone(cloneId);
  if (!row) return { status: 'skipped', reason: 'no_webhook' };

  const body = { event: 'bureau.webhook.test', hint: TEST_HINT };
  const out = await postWithRetry(row, body);
  if (out.status === 200) {
    await touchWakeWebhook(cloneId, 'tested', null);
    await insertWakeEvent({
      workspaceId: row.workspace_id,
      cloneId,
      kind: 'test',
      outcome: 'sent',
      httpStatus: 200,
      urlHost: WAKE_HOST,
      durationMs: out.durationMs,
    });
    return { status: 'sent' };
  }

  const reason = out.error || (out.status ? `http_${out.status}` : 'error');
  logFail(reason);
  await touchWakeWebhook(cloneId, 'tested', reason.slice(0, 80));
  await insertWakeEvent({
    workspaceId: row.workspace_id,
    cloneId,
    kind: 'test',
    outcome: 'failed',
    httpStatus: out.status ?? null,
    errorClass: reason.slice(0, 80),
    urlHost: WAKE_HOST,
    durationMs: out.durationMs,
  });
  return { status: 'failed', reason };
}

export async function retryFailedWakes(): Promise<{ considered: number; sent: number; skipped: number; failed: number }> {
  const ids = await listQuestionsDueCloneWake();
  const out = { considered: ids.length, sent: 0, skipped: 0, failed: 0 };
  for (const id of ids) {
    const r = await wakeClone(id, 'retry');
    if (r.status === 'sent') out.sent++;
    else if (r.status === 'failed') out.failed++;
    else out.skipped++;
  }
  return out;
}
