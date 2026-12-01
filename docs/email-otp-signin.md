# Email OTP sign-in (BUR-33)

Bureau sign-in still calls Supabase `signInWithOtp` and still accepts the magic-link callback at `/auth/callback`. In addition, the sign-in and sign-up "check your email" screens let the user type the email OTP and `POST /api/auth/verify-otp` verifies it.

For an existing, confirmed user, GoTrue stores that OTP as a **recovery** token (auth event `user_recovery_requested`) and `verifyOtp({ type: 'email' })` cannot match it. The verify route therefore tries `recovery`, then the deprecated `magiclink` alias, then `email` (new-user confirmation), and stops at the first session. The token itself is never logged.

This avoids depending on the click-tracked link in the sign-in email (today that link is wrapped by PulseCheck's SendGrid domain).

The shared Magic Link template on project `vlwtjcgqahuqxgmixueu` includes `{{ .Token }}` so the code appears in the email. That edit is also in PulseCheck's sign-in emails. Do not change Site URL, SMTP, or the redirect allow list as part of this flow unless separately approved.

This project issues 8-digit codes. The form asks for "the code" (not a 6-digit code) and does not auto-submit at 6 digits. `normalizeOtp` still accepts 6–8 digits.
