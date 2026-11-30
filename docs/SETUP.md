# Milestone 3 setup: what you need to do

Nothing in M3 was tested against real Resend, Supabase or Anthropic accounts (no credentials were available).
All of it is tested with mocks and fakes (see `tests/live-*.test.ts`). The first real run is yours, so follow
step 8 (smoke test) before relying on it.

Until the variables below exist, the app is honest about it: the Live panel shows what is missing, `Start campaign`
is refused with a 503, no email is sent and no reply is processed.

## 1. Supabase (storage)
1. Create a free project at supabase.com.
2. SQL Editor > New query > paste `supabase/schema.sql` > Run.
3. Settings > API: copy the **Project URL** into `SUPABASE_URL` and the **service_role** key into `SUPABASE_SERVICE_ROLE_KEY`.
   The service_role key is a secret: server-only, never `NEXT_PUBLIC_`, never committed.

## 2. Resend (sending)
1. Create an account at resend.com and an API key (Full access) into `RESEND_API_KEY`.
2. Domains > add and verify a domain you own (DNS records). Set `EMAIL_FROM`, e.g. `Basil & Brass Events <rsvp@yourdomain.com>`.
   Without a verified domain Resend only lets you send test mail to your own account address (via `onboarding@resend.dev`),
   so you cannot invite real guests.

## 3. Resend (receiving replies)
1. Resend dashboard > Emails > Receiving. Note your `<something>.resend.app` address domain, or add your own domain with the MX record Resend shows.
2. Put that domain in `RESEND_INBOUND_DOMAIN` (just the domain, e.g. `abc123.resend.app`).
   Every invitation sets Reply-To to `rsvp-<event id>@<that domain>`.
3. After the first Vercel deploy: Webhooks > Add endpoint
   - URL: `https://<your-vercel-domain>/api/webhooks/resend`
   - Events: `email.received`, `email.bounced`, `email.complained`
   - Copy the **Signing secret** (`whsec_...`) into `RESEND_WEBHOOK_SECRET`.

## 4. Anthropic
Create an API key at console.anthropic.com into `ANTHROPIC_API_KEY` (billing must be enabled).
Optional: `ANTHROPIC_MODEL` (default `claude-haiku-4-5`).

## 5. Your own secrets
Generate two long random strings (for example `openssl rand -hex 32`):
`ADMIN_TOKEN` (you type it into the Live events panel) and `CRON_SECRET` (the scheduler uses it).

## 6. Vercel
1. Import the GitHub repo as a Vercel project (framework: Next.js; defaults are fine).
2. Settings > Environment Variables: add every variable from `.env.example`. Redeploy after changing any.

## 7. Scheduler (reminders + deadline)
Reminders and the deadline close are driven by calling `GET/POST /api/cron/tick` with `Authorization: Bearer <CRON_SECRET>`.
Vercel Hobby cron runs only once a day, so use one of:
- **Supabase pg_cron + pg_net** (free; snippet at the bottom of `supabase/schema.sql`, runs every minute), or
- an external pinger (cron-job.org etc.) with the Authorization header, or
- Vercel Pro cron (`vercel.json`), which is not committed because it breaks Hobby deploys.

While no scheduler exists you can press **Run scheduler tick** in the panel.

## 8. Smoke test (do this before a real event)
1. Open the app, upload the Excel file with **only your own email addresses** as guests (one marked VIP).
2. Live events panel: enter `ADMIN_TOKEN` > Connect. All six integration rows must be green.
3. Create live event > Start campaign > confirm. Check your inbox: subject starts with `[EV-01]`.
4. Reply "yes, bringing 1, vegetarian" > within a minute the roster shows ATTENDING with 2 seats.
5. Reply to another with "hmm maybe?" > one clarification email arrives; reply again vaguely > flagged unclear.
6. Reply STOP > opted out, no further emails.

## Not in this milestone (M4)
Confirmation and waitlist emails after the deadline, the host's "Final headcount" email, and escalation emails to the host.
The engine decides these but nothing sends them yet. Nothing in M3 ever contacts a caterer.
