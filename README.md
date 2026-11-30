# Basil & Brass Events — RSVP Manager

AI-powered RSVP automation for Basil & Brass Events (Mesa AI mid-term).

## Milestone 1 (this version)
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
