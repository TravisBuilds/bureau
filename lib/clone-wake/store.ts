/**
 * Definer wrappers for clone wake webhooks. Ciphertext only crosses the SQL boundary;
 * plaintext is encrypted here and decrypted only in notify.ts for the outbound POST.
 */
import { query } from '../db';
import { encryptWakeField } from './crypto';
import { assertSafeWakeUrl, parseWakeUrl, validateSenderKey, WAKE_HOST } from './ssrf';

export interface WakeStatus {
  clone_id: string;
  display_name: string;
  handle: string;
  has_webhook: boolean;
  status: string | null;
  url_host: string | null;
  last_tested_at: string | null;
  last_delivered_at: string | null;
  last_error: string | null;
  updated_at: string | null;
}

export interface WakeSecretRow {
  clone_id: string;
  workspace_id: string;
  url_host: string;
  encrypted_url: string;
  encrypted_sender_key: string;
  status: string;
  question_id?: string;
  question_status?: string;
}

const iso = (v: Date | string | null | undefined): string | null =>
  v ? new Date(v).toISOString() : null;

export async function listWakeStatus(workspaceId: string, ownerUserId: string): Promise<WakeStatus[]> {
  const rows = await query<{
    clone_id: string;
    display_name: string;
    handle: string;
    has_webhook: boolean;
    status: string | null;
    url_host: string | null;
    last_tested_at: Date | string | null;
    last_delivered_at: Date | string | null;
    last_error: string | null;
    updated_at: Date | string | null;
  }>('SELECT * FROM bureau.clone_wake_list_for_owner($1, $2)', [workspaceId, ownerUserId]);
  return rows.map((r) => ({
    clone_id: r.clone_id,
    display_name: r.display_name,
    handle: r.handle,
    has_webhook: !!r.has_webhook,
    status: r.status,
    url_host: r.url_host,
    last_tested_at: iso(r.last_tested_at),
    last_delivered_at: iso(r.last_delivered_at),
    last_error: r.last_error,
    updated_at: iso(r.updated_at),
  }));
}

/** Validate, encrypt, and store. Throws WakeUrlError or a SQL error (CLONE_NOT_OWNED). */
export async function upsertWakeWebhook(
  workspaceId: string,
  cloneId: string,
  ownerUserId: string,
  urlRaw: string,
  keyRaw: unknown,
): Promise<void> {
  const key = validateSenderKey(keyRaw);
  const { url } = await assertSafeWakeUrl(urlRaw);
  const host = parseWakeUrl(url.href).hostname;
  if (host !== WAKE_HOST) throw new Error('host_not_allowed');
  const encUrl = encryptWakeField('url', url.href, workspaceId, cloneId);
  const encKey = encryptWakeField('key', key, workspaceId, cloneId);
  await query('SELECT bureau.clone_wake_upsert($1, $2, $3, $4, $5, $6)', [
    workspaceId, cloneId, ownerUserId, host, encUrl, encKey,
  ]);
}

export async function removeWakeWebhook(
  workspaceId: string,
  cloneId: string,
  ownerUserId: string,
): Promise<boolean> {
  const rows = await query<{ clone_wake_remove: boolean }>(
    'SELECT bureau.clone_wake_remove($1, $2, $3) AS clone_wake_remove',
    [workspaceId, cloneId, ownerUserId],
  );
  return !!rows[0]?.clone_wake_remove;
}

export async function getWakeForClone(cloneId: string): Promise<WakeSecretRow | null> {
  const rows = await query<WakeSecretRow>('SELECT * FROM bureau.clone_wake_get_for_clone($1)', [cloneId]);
  return rows[0] ?? null;
}

export async function getWakeForQuestion(questionId: string): Promise<WakeSecretRow | null> {
  const rows = await query<WakeSecretRow & { question_id: string; question_status: string }>(
    'SELECT * FROM bureau.clone_wake_get_for_question($1)',
    [questionId],
  );
  return rows[0] ?? null;
}

export interface WakeClaim {
  id: string;
  workspace_id: string;
  target_clone_id: string;
  status: string;
  asked_at: Date | string;
}

export async function claimQuestionWake(questionId: string): Promise<WakeClaim | null> {
  const rows = await query<WakeClaim>('SELECT * FROM bureau.claim_question_wake($1)', [questionId]);
  return rows[0] ?? null;
}

export async function markQuestionWakeDelivered(questionId: string): Promise<void> {
  await query('SELECT bureau.mark_question_wake_delivered($1)', [questionId]);
}

export async function listQuestionsDueCloneWake(): Promise<string[]> {
  const rows = await query<{ id: string }>('SELECT id FROM bureau.list_questions_due_clone_wake()');
  return rows.map((r) => r.id);
}

export async function insertWakeEvent(input: {
  workspaceId: string;
  cloneId: string;
  questionId?: string | null;
  kind: 'asked' | 'test' | 'retry';
  outcome: 'sent' | 'skipped' | 'claimed_elsewhere' | 'failed';
  httpStatus?: number | null;
  errorClass?: string | null;
  urlHost?: string | null;
  durationMs?: number | null;
}): Promise<void> {
  await query(
    'SELECT bureau.insert_clone_wake_event($1, $2, $3, $4, $5, $6, $7, $8, $9)',
    [
      input.workspaceId,
      input.cloneId,
      input.questionId ?? null,
      input.kind,
      input.outcome,
      input.httpStatus ?? null,
      input.errorClass ?? null,
      input.urlHost ?? null,
      input.durationMs ?? null,
    ],
  );
}

export async function touchWakeWebhook(
  cloneId: string,
  which: 'tested' | 'delivered' | 'error',
  lastError: string | null,
): Promise<void> {
  await query('SELECT bureau.touch_clone_wake_webhook($1, $2, $3)', [cloneId, which, lastError]);
}
