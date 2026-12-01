/**
 * Helpers for email OTP sign-in (BUR-33).
 * The 6-digit code is issued by Supabase Auth; this only normalizes user input.
 * Never log the returned value.
 */
export function normalizeOtp(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const digits = input.replace(/[\s-]/g, '');
  if (!/^\d{6,8}$/.test(digits)) return null;
  return digits;
}
