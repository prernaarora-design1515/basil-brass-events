# Basil & Brass Events — RSVP Manager

AI-powered RSVP automation for Basil & Brass Events (Mesa AI mid-term).

**Live app:** https://basil-brass-events.vercel.app (deployed from `main` of this repo)

## Overview
Upload the event Excel file (Guests + Event sheets) → the app validates it → invitations go to the guests' own addresses → replies arrive via a Resend inbound webhook → Gemini extracts the RSVP (with guardrails) → the engine updates state (capacity, plus-ones, VIP priority, waitlist) and sends clarifications/confirmations → after the deadline the host gets the final headcount, VIP escalations and seating/waitlist emails. State lives in Neon Postgres.

- **Status:** M1–M5 complete and tested (`npm test`). M6 live-integration work: email can be sent via Resend (default) or optionally Gmail SMTP (`EMAIL_PROVIDER=gmail`), with a read-only "Run live checks" panel (admin-gated) that verifies database, Gemini, sender and webhook configuration.
- **Without credentials** the dashboard runs a full offline simulation; nothing is emailed.
- **Setup:** `docs/SETUP.md`. **Audit against the brief:** `docs/EXAM_AUDIT.md`.

## Milestone 4: final reporting and post-deadline emails
Everything below reuses the M2 engine and M3 services; there is one send loop and one exit point for every email.

- **Finalise first.** `closeWindow` settles every status and seat and sets `finalizedAt` in the same step. Confirmations, waitlist notices and all host emails are impossible until then (`isFinal`, enforced in `canContact` / `canSendHost`).
- **Order after the deadline** (`runFinal`): one `[EV-01] ESCALATION [G004]` email per VIP who did not reply or stayed unclear, then one `[EV-01] Final headcount` to the host, then a confirmation to every seated guest and a clear waitlist notice to every guest who did not fit. Declined, opted-out, unreachable and no-reply guests get nothing.
- **Final headcount email**: one `G001 | ATTENDING | 2` line per guest in sheet order, then the total including plus-ones, the dietary counts (seated people only) and notes (waitlist, unclear-counted-as-not-attending, opt-outs, unstated plus-ones, undeliverable guests, on-time replies that could not be processed).
- **Recipients and subjects are enforced in one place** (`guardedSend`): the address must be the host or a guest from the Excel sheet, and the subject must start with `[<event id>] `. There is no caterer field and no way to add a recipient.
- **Exactly-once**: engine flags (`hostReportSentAt`, `escalation.notified`, `confirmationSentAt`, `waitlistNoticeSentAt`) plus stable Resend idempotency keys (`bb/<event>/HOST/FINAL_REPORT/1`, ...). A failing host or guest email is tried at most 3 times, never blocks the others, and is retried by later ticks.
- **Automated replies** (the professor's workflow replies on the guests' behalf): the sender must match a guest's Excel address; a reply is applied once per email id; the same answer again changes nothing; machine-looking headers (`Auto-Submitted`...) no longer discard an RSVP, a clear yes/no/stop is applied and a vague one is ignored; out-of-office text and bounces are ignored; mail from our own address or receiving domain is ignored; every outbound email is one-shot in the engine, so a loop is structurally impossible (max 5 emails per guest). Post-deadline emails carry `Auto-Submitted: auto-generated` so other auto-responders do not answer them.
- **No lost or misordered replies**: a reply's place in line and its deadline are judged by when it ARRIVED, not when the AI got to it. At the deadline the system waits (up to 10 minutes) for on-time replies still in the retry queue; any it still cannot read are listed for the host, never guessed.
- Final post-deadline emails have no STOP line (nothing more will be sent); a "please stop" reply is still honoured.

## Milestone 3: email, webhook, AI replies, persistence
Stack for the live parts: **Resend** (email in/out), **Gemini** (reads replies), **Neon Postgres** (storage).
Live integrations in `src/lib/live/`. Every integration sits behind an interface and is injected, so it is tested with fakes.
Setup steps and what you must create yourself: **`docs/SETUP.md`** (env vars in `.env.example`).

- `email.ts` Resend sending (idempotency keys, 429/5xx/403 handling), `templates.ts` invitation/reminder/clarification (subjects start `[EV-01]`; invitations, reminders and the clarification have a STOP line).
- `webhook.ts` Svix signature check, `email.received` + bounce/complaint events, body fetch; `replyText.ts` strips quoted text, spots auto-replies.
- `ai.ts` Gemini via a forced function call; guardrails: evidence must appear in the message, confidence floor, hedge/disagreement checks. Anything uncertain => clarification, never a guess. AI down => reply stays queued.
- `store.ts` + `neonStore.ts` + `db/schema.sql`: Neon persistence with optimistic concurrency; exactly-once reply processing.
- `service.ts` orchestration; routes under `src/app/api/` (`events`, `webhooks/resend`, `cron/tick`). Admin routes need `ADMIN_TOKEN`; closed by default.
- Engine decisions applied: missing plus-ones = 0 + flag; VIPs with no valid answer (silent or unclear) escalated; no seat confirmation before final allocation; unresolved after clarification = not attending, flagged "unclear".

## Milestone 2: RSVP engine
Pure TypeScript engine in `src/lib/engine/` (no email code, no network). State is plain JSON so it can be persisted later.

- `engine.ts`: statuses (PENDING / ATTENDING / DECLINED / WAITLISTED / NO_REPLY), reply handling, seat maths incl. plus-ones,
  capacity allocation (VIPs first, then reply order; parties are never split; a later smaller party may use seats a larger earlier
  party could not), one-clarification rule, opt-outs, reminder timing (max 2), deadline close, VIP no-reply escalation, and
  `canContact()`: the single gate the email milestone must call before sending anything.
- `interpret.ts`: validates structured RSVP data (`normalizeRsvp`) and a conservative rule-based free-text fallback
  (`interpretReply`). Anything unsure becomes MAYBE/UNCLEAR, which triggers one clarification. The AI extractor will later produce the same structured shape.
- Dashboard: after a valid upload, a **simulation** panel (simulated clock, typed replies, roster, seat meter, escalations).
  Nothing is emailed. Demo data: `public/samples/BasilBrass_Demo_Capacity.xlsx` (12 test guests, capacity 10).

### Rules the engine follows (decisions to review)
- Unclear reply: one clarification email; still unclear after it (or never answered by the deadline) = counted as not attending (shown as DECLINED, flagged "unclear").
- "Yes" with no plus-ones mentioned = 0 plus-ones, flagged "plus-ones not stated".
- Seat allocation is recomputed from scratch on every reply, so a late VIP can displace the latest non-VIP; the engine logs BUMPED/PROMOTED so the email milestone can handle it.
- A guest may change their answer until the window closes; opt-outs are final. Replies after the deadline are rejected and logged.
- A VIP with no valid response at the deadline (no reply, or still unclear) is escalated.

## Milestone 1
Upload the event Excel file, parse and validate it, and view event details, guests, VIPs and validation errors.
**No emails are sent and no RSVP automation exists yet.**

Stack: Next.js (App Router) + TypeScript + Tailwind, `exceljs` for parsing. Deploys on Vercel with zero config.

## Run
```
npm install
npm run dev     # http://localhost:3000
npm test        # parser unit tests
npm run build
```

## Validation rules
Errors (block everything): not a valid .xlsx; missing `Guests` or `Event` sheet; missing columns; empty guest list; guest with missing/duplicate ID, missing name, missing/invalid email, or vip not Yes/No; event sheet with no row or more than one row; empty/invalid event_id, event_name, host_email; non-positive-integer venue_capacity, reminder_gap_minutes, rsvp_window_minutes.
Warnings (shown, don't block): duplicate guest emails, blank vip (treated as No), guests > capacity, reminder gap >= RSVP window.
