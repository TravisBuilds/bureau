'use client';

import { useState } from 'react';

export default function CheckEmailOtp({
  email,
  next,
}: {
  email: string;
  next?: string | null;
}) {
  const [code, setCode] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  async function submit(token: string) {
    setLoading(true);
    setError('');
    try {
      const response = await fetch('/api/auth/verify-otp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ email, token, next: next || undefined }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        setError(data.error || 'Could not verify that code');
        setLoading(false);
        return;
      }
      if (data.redirect) {
        window.location.replace(data.redirect);
        return;
      }
      setError('Could not complete sign in');
      setLoading(false);
    } catch {
      setError('An error occurred. Please try again.');
      setLoading(false);
    }
  }

  function handleChange(value: string) {
    // Allow 6-8 digits plus spaces/dashes; do not auto-submit, because
    // this project issues 8-digit codes and submitting at 6 would send
    // an incomplete code.
    setCode(value.replace(/[^\d\s-]/g, '').slice(0, 19));
  }

  return (
    <div className="min-h-screen bg-gradient-to-br from-highstreet-purple/5 via-white to-highstreet-pink/5 flex items-center justify-center p-4">
      <div className="max-w-md w-full text-center bg-white p-8 rounded-2xl shadow-sm border border-slate-200">
        <div className="w-16 h-16 bg-green-100 rounded-full flex items-center justify-center mx-auto mb-4">
          <svg className="w-8 h-8 text-green-600" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
          </svg>
        </div>

        <h1 className="text-2xl font-bold text-slate-900 mb-2">Check your email</h1>
        <p className="text-slate-600 mb-6">
          We sent a sign-in email to <strong>{email}</strong>
        </p>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submit(code);
          }}
          className="text-left space-y-3"
        >
          <label htmlFor="otp" className="block text-sm font-medium text-slate-700">
            Sign-in code
          </label>
          <input
            id="otp"
            name="otp"
            inputMode="numeric"
            autoComplete="one-time-code"
            autoFocus
            value={code}
            onChange={(e) => handleChange(e.target.value)}
            placeholder="Enter the code"
            className="w-full px-4 py-2 border border-slate-300 rounded-lg text-center text-lg tracking-[0.3em] focus:outline-none focus:ring-2 focus:ring-highstreet-purple/50"
            disabled={loading}
          />
          {error && (
            <div className="p-3 bg-red-50 border border-red-200 rounded-lg">
              <p className="text-sm text-red-800">{error}</p>
            </div>
          )}
          <button
            type="submit"
            className="w-full px-4 py-3 bg-highstreet-purple text-white rounded-lg font-medium hover:bg-highstreet-purple/90 transition-colors disabled:opacity-50"
            disabled={loading}
          >
            {loading ? 'Signing in...' : 'Sign in with code'}
          </button>
        </form>

        <p className="text-sm text-slate-500 mt-6">
          Enter the code from the email. It expires in 10 minutes. If the email also has a sign-in link, you can use that instead.
        </p>
      </div>
    </div>
  );
}
