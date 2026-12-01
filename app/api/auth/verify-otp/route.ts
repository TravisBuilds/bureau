import { NextRequest, NextResponse } from 'next/server';
import { createServerClient } from '@supabase/ssr';
import { cookies } from 'next/headers';
import { handlePostLogin, getDefaultWorkspaceId } from '@/lib/post-login';
import { EMAIL_OTP_VERIFY_TYPES, normalizeOtp } from '@/lib/auth-otp';

function originAllowed(request: NextRequest): boolean {
  const origin = request.headers.get('origin');
  const host = request.headers.get('host');
  const siteUrl = process.env.NEXT_PUBLIC_SITE_URL;
  if (!origin) return false;
  try {
    const originHost = new URL(origin).host;
    const expectedHost = siteUrl ? new URL(siteUrl).host : host;
    return originHost === expectedHost || originHost === host;
  } catch {
    return false;
  }
}

export async function POST(request: NextRequest) {
  try {
    if (!originAllowed(request)) {
      return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
    }

    const body = await request.json().catch(() => null);
    const email = typeof body?.email === 'string' ? body.email.trim() : '';
    const token = normalizeOtp(body?.token);

    if (!email || !email.includes('@') || !token) {
      return NextResponse.json(
        { error: 'Enter the email and the code from the message' },
        { status: 400 }
      );
    }

    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const supabaseKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    if (!supabaseUrl || !supabaseKey) {
      return NextResponse.json({ error: 'Missing Supabase configuration' }, { status: 500 });
    }

    const cookieStore = await cookies();
    const isProduction = process.env.NODE_ENV === 'production';

    const supabase = createServerClient(supabaseUrl, supabaseKey, {
      cookies: {
        get(name: string) {
          return cookieStore.get(name)?.value;
        },
        set(name: string, value: string, options: any) {
          try {
            cookieStore.set({
              name,
              value,
              ...options,
              secure: isProduction,
              sameSite: 'lax',
            });
          } catch {
            // Route handler can set cookies
          }
        },
        remove(name: string, options: any) {
          try {
            cookieStore.set({
              name,
              value: '',
              ...options,
              secure: isProduction,
              sameSite: 'lax',
            });
          } catch {
            // Route handler can remove cookies
          }
        },
      },
    });

    let verifiedUser: { id: string; email?: string | null } | null = null;
    let lastError: string | undefined;
    for (const type of EMAIL_OTP_VERIFY_TYPES) {
      const { data, error } = await supabase.auth.verifyOtp({ email, token, type });
      if (!error && data.user && data.session) {
        verifiedUser = data.user;
        lastError = undefined;
        break;
      }
      lastError = error?.message;
    }

    if (!verifiedUser) {
      console.error('Supabase email OTP verification failed:', lastError || 'no session');
      return NextResponse.json(
        { error: 'Invalid or expired code. Request a new one and try again.' },
        { status: 401 }
      );
    }

    const result = await handlePostLogin(verifiedUser.id, verifiedUser.email ?? email, '/');
    return NextResponse.json({ redirect: result.redirect });
  } catch (error) {
    if (error instanceof Error && error.message === 'INVITE_REQUIRED') {
      return NextResponse.json({
        redirect: getDefaultWorkspaceId()
          ? '/auth/signin?error=workspace-error'
          : '/auth/signup?error=invite-required',
      });
    }
    console.error('Error verifying email OTP');
    return NextResponse.json({ error: 'Failed to complete sign in' }, { status: 500 });
  }
}
