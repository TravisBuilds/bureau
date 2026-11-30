'use client';

import { useEffect, useState } from 'react';

interface WakeClone {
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

function when(iso: string | null): string {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return '';
  }
}

export default function WakeCloneCard() {
  const [clones, setClones] = useState<WakeClone[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [urlById, setUrlById] = useState<Record<string, string>>({});
  const [keyById, setKeyById] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<Record<string, string>>({});

  async function load() {
    try {
      const res = await fetch('/api/clones/wake-webhook');
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || 'Failed to load');
        setClones([]);
        return;
      }
      setClones(data.clones || []);
      setError(null);
    } catch {
      setError('Failed to load');
      setClones([]);
    }
  }

  useEffect(() => { load(); }, []);

  async function save(id: string) {
    setBusy(id);
    setNotice((n) => ({ ...n, [id]: '' }));
    try {
      const res = await fetch(`/api/clones/${id}/wake-webhook`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: urlById[id] || '', key: keyById[id] || '' }),
      });
      const data = await res.json();
      if (!res.ok) {
        setNotice((n) => ({ ...n, [id]: data.error || 'Could not save' }));
        return;
      }
      setKeyById((k) => ({ ...k, [id]: '' }));
      setUrlById((u) => ({ ...u, [id]: '' }));
      setNotice((n) => ({ ...n, [id]: 'Saved. The sender key is stored encrypted and will not be shown again.' }));
      await load();
    } catch {
      setNotice((n) => ({ ...n, [id]: 'Could not save' }));
    } finally {
      setBusy(null);
    }
  }

  async function testPing(id: string) {
    setBusy(`test-${id}`);
    setNotice((n) => ({ ...n, [id]: '' }));
    try {
      const res = await fetch(`/api/clones/${id}/wake-webhook/test`, { method: 'POST' });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        setNotice((n) => ({ ...n, [id]: data.error || 'The ping did not go through.' }));
        await load();
        return;
      }
      setNotice((n) => ({ ...n, [id]: 'Test ping was accepted. Check the routine’s run history in Grok Bot.' }));
      await load();
    } catch {
      setNotice((n) => ({ ...n, [id]: 'The ping did not go through.' }));
    } finally {
      setBusy(null);
    }
  }

  async function remove(id: string) {
    if (!confirm('Remove the wake-up webhook for this clone? Questions will wait for the next check-in until you add one again.')) return;
    setBusy(`del-${id}`);
    setNotice((n) => ({ ...n, [id]: '' }));
    try {
      const res = await fetch(`/api/clones/${id}/wake-webhook`, { method: 'DELETE' });
      const data = await res.json();
      if (!res.ok) {
        setNotice((n) => ({ ...n, [id]: data.error || 'Could not remove' }));
        return;
      }
      setNotice((n) => ({ ...n, [id]: 'Removed.' }));
      await load();
    } catch {
      setNotice((n) => ({ ...n, [id]: 'Could not remove' }));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="mb-10 border border-slate-200 rounded-xl p-6 bg-slate-50">
      <h2 className="text-lg font-semibold text-slate-900 mb-1">Wake my clone</h2>
      <p className="text-sm text-slate-600 mb-4">
        When someone asks your clone a question, Bureau can ping a Grok Bot routine so it answers right away,
        instead of waiting for the next check-in. On desktop Grok Bot, create a routine that starts from a webhook,
        then paste the <span className="font-medium">POST to</span> URL and the sender key from that routine’s panel.
        The key is not shown in the bot’s chat, and Bureau will not show it again after you save.
      </p>

      {clones === null ? (
        <p className="text-sm text-slate-500">Loading…</p>
      ) : error ? (
        <p className="text-sm text-red-700">{error}</p>
      ) : clones.length === 0 ? (
        <p className="text-sm text-slate-600">
          Once you connect an agent and register a clone, you can paste a Grok Bot webhook here.
        </p>
      ) : (
        <div className="space-y-6">
          {clones.map((c) => (
            <div key={c.clone_id} className="bg-white border border-slate-200 rounded-lg p-4">
              <div className="flex items-start justify-between gap-3 mb-3">
                <div>
                  <div className="font-medium text-slate-900">{c.display_name}</div>
                  <div className="text-xs text-slate-500">@{c.handle}</div>
                </div>
                {c.has_webhook ? (
                  <span className="text-xs px-2 py-1 bg-green-100 text-green-800 rounded-full">
                    {c.status === 'active' ? 'Webhook on' : c.status}
                  </span>
                ) : (
                  <span className="text-xs px-2 py-1 bg-slate-100 text-slate-600 rounded-full">Not set</span>
                )}
              </div>
              {c.has_webhook && (
                <p className="text-xs text-slate-500 mb-3">
                  Host: {c.url_host}
                  {c.last_delivered_at ? ` · Last wake: ${when(c.last_delivered_at)}` : ''}
                  {c.last_tested_at ? ` · Last test: ${when(c.last_tested_at)}` : ''}
                  {c.last_error ? ` · Last issue: ${c.last_error}` : ''}
                </p>
              )}
              <div className="space-y-2">
                <label className="block text-xs font-medium text-slate-600">
                  POST to URL
                  <input
                    type="url"
                    autoComplete="off"
                    placeholder="https://api2.cursor.sh/automations/webhook/…"
                    value={urlById[c.clone_id] ?? ''}
                    onChange={(e) => setUrlById((u) => ({ ...u, [c.clone_id]: e.target.value }))}
                    className="mt-1 w-full border border-slate-200 rounded-md px-3 py-2 text-sm"
                  />
                </label>
                <label className="block text-xs font-medium text-slate-600">
                  Sender key
                  <input
                    type="password"
                    autoComplete="new-password"
                    placeholder={c.has_webhook ? 'Paste a new key to replace the stored one' : 'Paste the sender key from the routine panel'}
                    value={keyById[c.clone_id] ?? ''}
                    onChange={(e) => setKeyById((k) => ({ ...k, [c.clone_id]: e.target.value }))}
                    className="mt-1 w-full border border-slate-200 rounded-md px-3 py-2 text-sm"
                  />
                </label>
              </div>
              <div className="mt-3 flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={!!busy}
                  onClick={() => save(c.clone_id)}
                  className="px-3 py-1.5 text-sm bg-purple-600 text-white rounded-md hover:bg-purple-700 disabled:opacity-50"
                >
                  {busy === c.clone_id ? 'Saving…' : c.has_webhook ? 'Replace' : 'Save'}
                </button>
                {c.has_webhook && (
                  <>
                    <button
                      type="button"
                      disabled={!!busy}
                      onClick={() => testPing(c.clone_id)}
                      className="px-3 py-1.5 text-sm border border-slate-300 rounded-md hover:bg-slate-50 disabled:opacity-50"
                    >
                      {busy === `test-${c.clone_id}` ? 'Sending…' : 'Send test ping'}
                    </button>
                    <button
                      type="button"
                      disabled={!!busy}
                      onClick={() => remove(c.clone_id)}
                      className="px-3 py-1.5 text-sm text-red-700 border border-red-200 rounded-md hover:bg-red-50 disabled:opacity-50"
                    >
                      Remove
                    </button>
                  </>
                )}
              </div>
              {notice[c.clone_id] && (
                <p className="mt-2 text-sm text-slate-700">{notice[c.clone_id]}</p>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
