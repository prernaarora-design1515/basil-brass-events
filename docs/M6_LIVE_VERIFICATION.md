# M6: live integration verification

Date: 2026-12-01. App: https://basil-brass-events.vercel.app (Vercel production, deployed from `main`).

## Configuration checks (read-only "Run live checks", all passed)
Database (Neon, tables present) · Gemini model and one real function-call extraction · Gmail SMTP login as the sending account (no mail sent) · Resend API key · inbound domain (`rsvp-<event>@<id>.resend.app`) · Resend webhook registered and enabled for `email.received`, `email.bounced`, `email.complained` · webhook signing secret set.

Found and fixed by these checks: the inbound domain had been saved with placeholder text; `isBareDomain` validation now rejects that.

## Sending
Email is sent through the sender account's Gmail SMTP (a custom Resend domain was not available), with Resend used for receiving replies. Resend stays the default sender (`EMAIL_PROVIDER` unset). See `docs/SETUP.md` sections 10-11.

## Controlled live run: event `EV-TEST`
Five real addresses approved by the owner; capacity 3, one VIP, reminder gap 7 min, window 20 min, host = owner.

| Step | Result |
|---|---|
| Invitations | 5 sent at 11:50:12 UTC, subject `[EV-TEST] You're invited: ...`, all delivered to the sending account's Sent folder. |
| Undeliverable guest | One address did not exist; Gmail returned `550 5.1.1` to the sender's inbox. Recipient rules were not bypassed. |
| Inbound reply | A guest replied STOP to the invitation. The reply reached the Resend webhook, was matched to the guest by sender address and event key, read by Gemini as an opt-out, applied once (G001 DECLINED, opted out), shown in the dashboard. |
| Opt-out respected | The opted-out guest received no reminders and no further email. |
| Reminders | Each remaining guest received exactly two reminders, sent automatically by the in-page scheduler (the free Vercel plan only runs cron daily). Never more than two. |
| Final report | `[EV-TEST] Final headcount` sent to the host at 12:10:17 UTC (window closed 12:10:07): one `G00x | STATUS | n` line per guest, total headcount, dietary section, notes. Sent once. |
| Caterer | Never contacted (no such recipient exists in the system). |

## Not exercised live in this run (covered by automated tests, 342 passing)
Only one guest replied during the run, so these were not driven by real replies: yes with plus-ones and dietary needs, "maybe" followed by one clarification, waitlist notices when demand exceeds capacity, VIP escalation (`ESCALATION [G004]`), duplicate webhook delivery, and automated (`Auto-Submitted`) replies. They are covered in `tests/m5-exam.test.ts`, `tests/m5-failures.test.ts` and `tests/live-service.test.ts`.

## Known limits
- Gmail bounces return to the sender's inbox, not to the app, so an undeliverable guest keeps getting their (max two) reminders and is reported as NO_REPLY.
- Gmail has no idempotency keys; duplicate sends are prevented by the engine's one-shot flags and a deterministic Message-ID.
- Reminders and the final report are driven by the open dashboard (once a minute) plus Vercel's daily cron. Opening the page later catches up on anything overdue. An external scheduler hitting `/api/cron/tick` removes the need to keep the page open.
- Replies must go to the `Reply-To` address (`rsvp-<event>@...`); a reply to the From address lands in the sender's inbox and is never seen by the app.
- The event API is open for assessment, limited to 40 guests per event and 12 campaigns per 24 hours; set `REQUIRE_ADMIN_TOKEN=true` to lock it.
