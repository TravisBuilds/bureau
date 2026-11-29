/**
 * Run work without blocking the HTTP response (Slack wants a 2xx within 3 seconds).
 * The task starts immediately and is tracked so tests can await it with drainBackground().
 * In a Next.js request, `after()` is also used so the runtime keeps the worker alive until
 * the task finishes; the task itself is not started twice.
 *
 * The pending set lives on globalThis so every module instance (path alias vs relative import)
 * shares the same queue in tests.
 */
import { after } from 'next/server';

const g = globalThis as unknown as { __bureauSlackPending?: Set<Promise<void>> };
if (!g.__bureauSlackPending) g.__bureauSlackPending = new Set();
const pending = g.__bureauSlackPending;

export function runInBackground(task: () => Promise<unknown>): void {
  const run = async () => {
    try { await task(); } catch (err) { console.error('[slack] background task failed:', err instanceof Error ? err.message : 'error'); }
  };
  const p = run().finally(() => pending.delete(p));
  pending.add(p);
  try { after(() => p); } catch { /* not in a Next.js request scope */ }
}

/** Test helper: wait for background tasks started by runInBackground(). */
export async function drainBackground(): Promise<void> {
  while (pending.size) await Promise.all([...pending]);
}
