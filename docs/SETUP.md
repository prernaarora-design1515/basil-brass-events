# Setup: what you need to do (Resend + Gemini + Neon)

Nothing here has been tested against real Resend, Neon or Gemini accounts (no credentials were available).
Everything is tested with mocks and fakes (`tests/live-*.test.ts`), and the SQL was run against a real local Postgres.
The first real run is yours, so do step 8 (smoke test) before relying on it.

Until the variables exist the app is honest about it: the Live panel lists what is missing, `Start campaign`
is refused with a 503, no email is sent and no reply is processed.

Where the variables go: Vercel > your project > Settings > Environment Variables
(`https://vercel.com/<team>/<project>/settings/environment-variables`). Redeploy after changing any.

## 1. Neon (storage)
1. Create a project at neon.com (the free plan is enough).
2. SQL Editor > paste `db/schema.sql` > Run. It is safe to run twice.
3. Connect > copy the connection string (pooled is fine) into `DATABASE_URL`.
   It contains the database password: server-only, never committed, never `NEXT_PUBLIC_`.

## 2. Resend (sending)
1. Create an account at resend.com and an API key into `RESEND_API_KEY`.
2. Domains > add and verify a domain you own (DNS records). Set `EMAIL_FROM`, e.g. `Basil & Brass Events <rsvp@yourdomain.com>`.
   Without a verified domain Resend only lets you send test mail to your own account address, so you cannot invite real guests.

## 3. Resend (receiving replies)
1. Resend dashboard > Emails > Receiving. Note your `<something>.resend.app` domain, or add your own domain with the MX record Resend shows.
2. Put that domain in `RESEND_INBOUND_DOMAIN` (the domain only, e.g. `abc123.resend.app`).
   Every invitation sets Reply-To to `rsvp-<event id>@<that domain>`.
3. After the first Vercel deploy: Webhooks > Add endpoint
   - URL: `https://<your-vercel-domain>/api/webhooks/resend`
   - Events: `email.received`, `email.bounced`, `email.complained`
   - Copy the **Signing secret** (`whsec_...`) into `RESEND_WEBHOOK_SECRET`, then redeploy.

## 4. Gemini
Create an API key in Google AI Studio into `GEMINI_API_KEY`.
`GEMINI_MODEL` is optional (default `gemini-3.5-flash-lite`). Google renames and retires models, so if the panel or logs
show "Gemini API 404 (check GEMINI_MODEL)", set it to a current Flash model from ai.google.dev/gemini-api/docs/models.
Free-tier keys have rate limits and Google may use free-tier data to improve its products: use a paid key for real guests.

## 5. Your own secrets
Generate two long random strings (for example `openssl rand -hex 32`):
`ADMIN_TOKEN` (you type it into the Live events panel) and `CRON_SECRET` (the scheduler uses it).

## 6. Vercel
1. Import the GitHub repo as a Vercel project (Next.js, defaults are fine).
2. Add every variable from `.env.example`, then deploy.

## 7. Scheduler (reminders + deadline)
Neon has no built-in scheduler. Reminders and the deadline close happen when something calls
`GET` or `POST https://<your-app>/api/cron/tick` with the header `Authorization: Bearer <CRON_SECRET>`.
Vercel Hobby cron runs only once a day, so use one of:
- an external pinger such as cron-job.org (free, every minute, supports custom headers), or
- a GitHub Actions scheduled workflow (minimum every 5 minutes, and it can be delayed), or
- Vercel Pro cron (`vercel.json`), which is not committed because it breaks Hobby deploys.

Until a scheduler exists you can press **Run scheduler tick** in the panel. Reminder timing is only as precise as your pinger.

## 8. Smoke test (do this before a real event)
1. Open the app, upload the Excel file with **only your own email addresses** as guests (one marked VIP).
2. Live events panel: enter `ADMIN_TOKEN` > Connect. All six integration rows must be green.
3. Create live event > Start campaign > confirm. Check your inbox: the subject starts with `[EV-01]`.
4. Reply "yes, bringing 1, vegetarian" > within a minute the roster shows ATTENDING with 2 seats.
5. Reply to another with "hmm maybe?" > one clarification email arrives; reply again vaguely > flagged unclear.
6. Reply STOP > opted out, no further emails.

## Optional: run the database tests against a real Postgres
`npm i` already includes `pg` as a dev dependency. With any empty Postgres that has `db/schema.sql` applied
(a Neon branch is ideal, never your real data): `TEST_DATABASE_URL=postgres://... npm test`. The test truncates the two tables.

## 9. Testing the post-deadline emails safely (M4)
Use **only your own addresses** as guests and a short window (for example `rsvp_window_minutes = 5`, `reminder_gap_minutes = 2`).
1. Create and start the event as in step 8. Make one guest a VIP and never reply from the VIP's address.
2. Reply "yes, bringing 1, vegan" from one address, "can't make it" from another, and set `venue_capacity = 2` so a third "yes" has to be waitlisted.
3. After the window passes, press **Run scheduler tick** (or let the pinger do it). You should receive, in this order: `[EV-01] ESCALATION [<VIP id>]`, `[EV-01] Final headcount` (lines like `G001 | ATTENDING | 2`, total, dietary counts), then a confirmation / waitlist email at the guests' own addresses.
4. Press the tick again: nothing more is sent.
With `onboarding@resend.dev` as `EMAIL_FROM`, Resend only delivers to your own Resend account address, so for a real event with other people's addresses, verify a domain you own in Resend and change `EMAIL_FROM`.

Nothing in this system ever emails a caterer: the only recipients are the host and the guests in the Excel sheet.

## 10. Optional: send through Gmail (no domain needed) (M6)
Resend only delivers to other people once you verify a domain you own. If you have none, set these Vercel variables (Production) and redeploy:

| Variable | Value |
|---|---|
| `EMAIL_PROVIDER` | `gmail` |
| `GMAIL_USER` | your personal Gmail address |
| `GMAIL_APP_PASSWORD` | a 16-character app password (Google Account > Security > 2-Step Verification > App passwords) |

Everything else is unchanged: replies still go to `rsvp-<event>@<RESEND_INBOUND_DOMAIN>`, are received by Resend, verified at `/api/webhooks/resend`, read by Gemini and stored in Neon.
Remove `EMAIL_PROVIDER` (or set it to `resend`) to go back to Resend sending.

Differences to know about:
- The Gmail account is the visible sender and must not also be a guest (the system would ignore its own address; the app refuses such a list).
- Gmail has no idempotency keys. The engine records each send and never repeats one, but a crash between sending and saving could send a single email twice.
- Bounces land in the Gmail inbox rather than the webhook, so they are not marked undeliverable automatically.
- Personal Gmail allows roughly 500 recipients per day; school Google Workspace accounts often block app passwords: use a personal Gmail.
- "Run live checks" logs in to Gmail SMTP and logs out (no message is sent).

## 11. Assessor access (no token needed)

The live-events panel works without any token so the app can be assessed easily. Safeguards instead of a secret: emails can only go to the host and the addresses in the uploaded sheet; at most 40 guests per live event; at most 12 campaigns per 24 hours; at most 5 emails per guest; the sending account cannot be a guest. Re-uploading an event id that has not started (or has fully finished) replaces it; a running event is never overwritten. `ADMIN_TOKEN` is only needed for the owner's read-only "Run live checks". Set `REQUIRE_ADMIN_TOKEN=true` to lock the event API again.
