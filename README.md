# Basil & Brass Events — RSVP Manager

AI-powered RSVP automation for Basil & Brass Events (Mesa AI mid-term).

## Milestone 3: email, webhook, AI replies, persistence (this version)
Stack for the live parts: **Resend** (email in/out), **Gemini** (reads replies), **Neon Postgres** (storage).
Live integrations in `src/lib/live/`. Every integration sits behind an interface and is injected, so it is tested with fakes.
Setup steps and what you must create yourself: **`docs/SETUP.md`** (env vars in `.env.example`). Not yet exercised against real accounts.

- `email.ts` Resend sending (idempotency keys, 429/5xx/403 handling), `templates.ts` invitation/reminder/clarification (subjects start `[EV-01]`, every email has a STOP line).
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
