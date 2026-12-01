/**
 * Email OTP sign-in: normalizeOtp plus the real verify-otp route, with
 * next/headers, @supabase/ssr and post-login mocked.
 */
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { NextRequest } from 'next/server';
import { EMAIL_OTP_VERIFY_TYPES, normalizeOtp } from '@/lib/auth-otp';

const jar = new Map<string, string>();
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (n: string) => (jar.has(n) ? { name: n, value: jar.get(n)! } : undefined),
    set: (n: any, v?: any) => {
      if (typeof n === 'object') jar.set(n.name, n.value);
      else jar.set(n, v);
    },
    delete: (n: string) => { jar.delete(n); },
  }),
}));

const verifyOtp = vi.fn();
vi.mock('@supabase/ssr', () => ({
  createServerClient: () => ({ auth: { verifyOtp } }),
}));

vi.mock('@/lib/post-login', () => ({
  handlePostLogin: vi.fn(async () => ({ redirect: '/top-floor' })),
  getDefaultWorkspaceId: () => 'ws-1',
}));

import { POST as verifyOtpRoute } from '@/app/api/auth/verify-otp/route';
import { handlePostLogin } from '@/lib/post-login';

const saved = {
  url: process.env.NEXT_PUBLIC_SUPABASE_URL,
  key: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
  site: process.env.NEXT_PUBLIC_SITE_URL,
};

beforeEach(() => {
  jar.clear();
  verifyOtp.mockReset();
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://example.supabase.co';
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'test-anon';
  process.env.NEXT_PUBLIC_SITE_URL = 'https://bureau-krustbuild.vercel.app';
  (handlePostLogin as any).mockClear?.();
  (handlePostLogin as any).mockResolvedValue?.({ redirect: '/top-floor' });
});

afterAll(() => {
  if (saved.url !== undefined) process.env.NEXT_PUBLIC_SUPABASE_URL = saved.url; else delete process.env.NEXT_PUBLIC_SUPABASE_URL;
  if (saved.key !== undefined) process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = saved.key; else delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (saved.site !== undefined) process.env.NEXT_PUBLIC_SITE_URL = saved.site; else delete process.env.NEXT_PUBLIC_SITE_URL;
});

describe('normalizeOtp', () => {
  it('accepts 6- to 8-digit codes and ignores spaces or dashes', () => {
    expect(normalizeOtp('123456')).toBe('123456');
    expect(normalizeOtp('123 456')).toBe('123456');
    expect(normalizeOtp('123-456')).toBe('123456');
    expect(normalizeOtp('12345678')).toBe('12345678');
    expect(normalizeOtp('1234 5678')).toBe('12345678');
    expect(normalizeOtp('1234-5678')).toBe('12345678');
  });

  it('rejects missing or non-digit values', () => {
    expect(normalizeOtp('')).toBeNull();
    expect(normalizeOtp('12345')).toBeNull();
    expect(normalizeOtp('123456789')).toBeNull();
    expect(normalizeOtp('abcdef')).toBeNull();
    expect(normalizeOtp(123456)).toBeNull();
  });
});

function post(body: unknown, origin = 'https://bureau-krustbuild.vercel.app') {
  return new NextRequest('https://bureau-krustbuild.vercel.app/api/auth/verify-otp', {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', origin },
  });
}

describe('POST /api/auth/verify-otp', () => {
  it('rejects a missing or cross-site origin', async () => {
    const noOrigin = new NextRequest('https://bureau-krustbuild.vercel.app/api/auth/verify-otp', {
      method: 'POST',
      body: JSON.stringify({ email: 'a@example.com', token: '123456' }),
      headers: { 'content-type': 'application/json' },
    });
    expect((await verifyOtpRoute(noOrigin)).status).toBe(403);
    const res = await verifyOtpRoute(post({ email: 'a@example.com', token: '123456' }, 'https://evil.example'));
    expect(res.status).toBe(403);
    expect(verifyOtp).not.toHaveBeenCalled();
  });

  it('rejects a missing email or code', async () => {
    expect((await verifyOtpRoute(post({ email: 'a@example.com' }))).status).toBe(400);
    expect((await verifyOtpRoute(post({ token: '123456' }))).status).toBe(400);
    expect((await verifyOtpRoute(post({ email: 'a@example.com', token: '12 34' }))).status).toBe(400);
    expect(verifyOtp).not.toHaveBeenCalled();
  });

  it('returns 401 when every type fails and does not call post-login', async () => {
    verifyOtp.mockResolvedValue({ data: { user: null, session: null }, error: { message: 'Token has expired or is invalid' } });
    const res = await verifyOtpRoute(post({ email: 'a@example.com', token: '12345678' }));
    expect(res.status).toBe(401);
    expect(verifyOtp).toHaveBeenCalledTimes(EMAIL_OTP_VERIFY_TYPES.length);
    expect(verifyOtp.mock.calls.map((c: any) => c[0].type)).toEqual([...EMAIL_OTP_VERIFY_TYPES]);
    expect(handlePostLogin).not.toHaveBeenCalled();
  });

  it('verifies type=recovery first for an existing-user magic-link OTP, then returns the post-login redirect', async () => {
    verifyOtp.mockImplementation(async ({ type }: { type: string }) => {
      if (type === 'recovery') {
        return {
          data: {
            user: { id: '00000000-0000-0000-0000-000000000001', email: 'a@example.com' },
            session: { access_token: 'atk' },
          },
          error: null,
        };
      }
      return { data: { user: null, session: null }, error: { message: 'Token has expired or is invalid' } };
    });
    const res = await verifyOtpRoute(post({ email: 'a@example.com', token: '1234 5678' }));
    expect(res.status).toBe(200);
    expect(verifyOtp).toHaveBeenCalledTimes(1);
    expect(verifyOtp).toHaveBeenCalledWith({ email: 'a@example.com', token: '12345678', type: 'recovery' });
    expect(handlePostLogin).toHaveBeenCalledWith('00000000-0000-0000-0000-000000000001', 'a@example.com', '/');
    expect(await res.json()).toEqual({ redirect: '/top-floor' });
  });

  it('falls back to type=email when recovery and magiclink miss (new-user confirmation)', async () => {
    verifyOtp.mockImplementation(async ({ type }: { type: string }) => {
      if (type === 'email') {
        return {
          data: {
            user: { id: '00000000-0000-0000-0000-000000000002', email: 'new@example.com' },
            session: { access_token: 'atk' },
          },
          error: null,
        };
      }
      return { data: { user: null, session: null }, error: { message: 'Token has expired or is invalid' } };
    });
    const res = await verifyOtpRoute(post({ email: 'new@example.com', token: '12345678' }));
    expect(res.status).toBe(200);
    expect(verifyOtp).toHaveBeenCalledTimes(3);
    expect(verifyOtp.mock.calls.map((c: any) => c[0].type)).toEqual(['recovery', 'magiclink', 'email']);
    expect(handlePostLogin).toHaveBeenCalledWith('00000000-0000-0000-0000-000000000002', 'new@example.com', '/');
  });
});
