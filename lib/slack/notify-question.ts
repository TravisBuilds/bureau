/**
 * Slack DMs for questions: a heads-up when asked, a separate DM on escalate, and a daily
 * stale nudge. Claim-then-send so each notice is posted at most once (nudge: once per 24h).
 * Never auto-links, never looks up by email, never logs tokens.
 */
import { query } from '../db';
import { slackApi } from './api';
import { botToken, getInstallationForWorkspace, slackUserForMember } from './store';
import { reply, section, context, openInBureau, esc, clip, type SlackReply } from './blocks';

export type NoticeKind = 'asked' | 'escalated' | 'nudge';

export interface NotifyResult {
  status: 'sent' | 'skipped' | 'claimed_elsewhere' | 'send_failed';
  reason?: string;
}

interface QuestionRow {
  id: string;
  workspace_id: string;
  question_text: string;
  asker_name: string | null;
  asker_user_id: string | null;
  target_user_id: string | null;
  clone_owner_user_id: string | null;
  status: string;
  escalation_reason: string | null;
  asked_at: Date | string | null;
  escalated_at: Date | string | null;
}

const fail = (kind: NoticeKind, reason: string): NotifyResult => {
  console.error(`[slack] question ${kind} notify failed: ${reason}`);
  return { status: 'send_failed', reason };
};

function targetOf(q: QuestionRow): string | null {
  return q.target_user_id || q.clone_owner_user_id || null;
}

function isSelfAsk(q: QuestionRow): boolean {
  const target = targetOf(q);
  return !!q.asker_user_id && !!target && q.asker_user_id === target;
}

async function loadQuestion(questionId: string): Promise<QuestionRow | null> {
  const rows = await query<QuestionRow>('SELECT * FROM bureau.question_for_slack_notify($1)', [questionId]);
  return rows[0] ?? null;
}

async function claim(questionId: string, kind: NoticeKind): Promise<QuestionRow | null> {
  const rows = await query<QuestionRow>('SELECT * FROM bureau.claim_question_slack_notice($1, $2)', [questionId, kind]);
  return rows[0] ?? null;
}

function askerLabel(q: QuestionRow): string {
  return (q.asker_name && q.asker_name.trim()) || 'Someone';
}

function shortId(q: QuestionRow): string {
  return String(q.id).slice(0, 8);
}

export function questionNoticeReply(kind: NoticeKind, q: QuestionRow): SlackReply {
  const who = esc(clip(askerLabel(q), 80));
  const text = esc(clip(q.question_text, 500));
  const id = shortId(q);
  const how = context(`To answer yourself, reply \`answer ${id} <your answer>\`.`);
  const link = openInBureau('/questions');

  if (kind === 'escalated') {
    const reason = q.escalation_reason ? esc(clip(q.escalation_reason, 300)) : 'Your AI could not answer from Bureau data.';
    return reply(`Your AI needs you on this. ${askerLabel(q)} asked: “${clip(q.question_text, 200)}”. Reason: ${clip(q.escalation_reason || 'Your AI could not answer from Bureau data.', 200)}. Reply answer ${id} <your answer>.`, [
      section(`*Your AI needs you on this.*\n${who} asked: “${text}”\n*Reason:* ${reason}`),
      how,
      link,
    ]);
  }

  if (kind === 'nudge') {
    return reply(`This is still open. ${askerLabel(q)} asked: “${clip(q.question_text, 200)}”. Reply answer ${id} <your answer>.`, [
      section(`*This is still open.*\n${who} asked: “${text}”`),
      how,
      link,
    ]);
  }

  return reply(`${askerLabel(q)} asked your AI: “${clip(q.question_text, 200)}”. Your AI will answer when woken, or at its next check-in.`, [
    section(`*${who} asked your AI:* “${text}”\nYour AI will answer when woken, or at its next check-in.`),
    how,
    link,
  ]);
}

/**
 * Notify the question's target person in Slack. Skips (and does not auto-link) when they have
 * no Slack link or the workspace has no active install. Self-asks are claimed but not DMed.
 */
export async function notifyQuestion(questionId: string, kind: NoticeKind): Promise<NotifyResult> {
  const preview = await loadQuestion(questionId);
  if (!preview) return { status: 'skipped', reason: 'not_found' };

  if (isSelfAsk(preview)) {
    if (kind === 'asked') await claim(questionId, 'asked');
    return { status: 'skipped', reason: 'self_ask' };
  }

  const target = targetOf(preview);
  if (!target) return { status: 'skipped', reason: 'no_target' };

  const inst = await getInstallationForWorkspace(preview.workspace_id);
  const token = botToken(inst);
  if (!inst || !token) return { status: 'skipped', reason: 'no_install' };

  const link = await slackUserForMember(preview.workspace_id, target);
  if (!link || link.teamId !== inst.teamId) return { status: 'skipped', reason: 'not_linked' };

  const claimed = await claim(questionId, kind);
  if (!claimed) return { status: 'claimed_elsewhere' };

  const message = questionNoticeReply(kind, claimed);
  const opened = await slackApi('conversations.open', { token, json: { users: link.slackUserId } });
  const channelObj = opened.channel && typeof opened.channel === 'object' ? opened.channel as { id?: unknown } : null;
  const channel = typeof channelObj?.id === 'string' ? channelObj.id : null;
  if (!opened.ok || !channel) return fail(kind, opened.error || 'open_failed');

  const posted = await slackApi('chat.postMessage', {
    token,
    json: { channel, text: message.text, blocks: message.blocks, unfurl_links: false },
  });
  if (!posted.ok) return fail(kind, posted.error || 'post_failed');
  return { status: 'sent' };
}

export async function nudgeStaleQuestions(): Promise<{ considered: number; sent: number; skipped: number; failed: number }> {
  const rows = await query<{ id: string }>('SELECT id FROM bureau.list_questions_due_slack_nudge()');
  const out = { considered: rows.length, sent: 0, skipped: 0, failed: 0 };
  for (const row of rows) {
    const r = await notifyQuestion(row.id, 'nudge');
    if (r.status === 'sent') out.sent++;
    else if (r.status === 'send_failed') out.failed++;
    else out.skipped++;
  }
  return out;
}
