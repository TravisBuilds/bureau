/**
 * Helpers for email OTP sign-in (BUR-33).
 * The code is issued by Supabase Auth; this only normalizes user input.
 * Never log the returned value.
 *
 * signInWithOtp for an existing, confirmed user stores a recovery token
 * (auth event user_recovery_requested), not a confirmation/email token.
 * verifyOtp type "email" therefore misses it. Try recovery first, then the
 * deprecated magiclink alias, then email (new sign-up confirmation).
 */
export const EMAIL_OTP_VERIFY_TYPES = ['recovery', 'magiclink', 'email'] as const;
export type EmailOtpVerifyType = (typeof EMAIL_OTP_VERIFY_TYPES)[number];

export function normalizeOtp(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const digits = input.replace(/[\s-]/g, '');
  if (!/^\d{6,8}$/.test(digits)) return null;
  return digits;
}
