# Email OTP sign-in (BUR-33)

Bureau sign-in still calls Supabase `signInWithOtp` and still accepts the magic-link callback at `/auth/callback`. In addition, the sign-in and sign-up "check your email" screens let the user type the 6-digit email OTP and `POST /api/auth/verify-otp` verifies it with `verifyOtp({ type: 'email' })`.

This avoids depending on the click-tracked link in the sign-in email (today that link is wrapped by PulseCheck's SendGrid domain).

## Shared template (required for the code to appear)

Supabase email templates are project-wide on the shared PulseCheck project (`vlwtjcgqahuqxgmixueu`). The current magic-link template only includes a "Sign in" link — it does **not** include `{{ .Token }}`. Shipping this Bureau UI without a template change will show a code field that has no code in the email.

The smallest shared change, if approved, is to add the code to the existing Magic Link template without removing the link, for example:

```html
<h2>Your sign-in link</h2>
<p>Follow the link below to sign in, or enter this code: <strong>{{ .Token }}</strong></p>
<p>This expires shortly and can only be used once.</p>
<p><a href="{{ .ConfirmationURL }}">Sign in</a></p>
```

That edit also appears in PulseCheck's sign-in emails. Do not change Site URL, SMTP, or the redirect allow list as part of this fix unless separately approved.
