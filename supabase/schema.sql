-- Basil & Brass Events: run this once in the Supabase SQL editor (Project > SQL Editor > New query).
-- The app talks to these tables ONLY from the server with the service-role key.
-- Row Level Security is enabled with no policies, so the public anon key can read and write nothing.

create table if not exists public.bb_events (
  event_key   text primary key,                 -- lower-cased event_id, e.g. 'ev-01'
  version     integer not null default 1,       -- optimistic-concurrency counter
  state       jsonb   not null,                 -- the full RSVP engine state
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

create table if not exists public.bb_inbound (
  message_id  text primary key,                 -- Resend received-email id (dedupes webhook redelivery)
  event_key   text,
  guest_id    text,
  from_email  text,
  subject     text,
  status      text not null default 'pending'
              check (status in ('pending','applied','rejected','ignored','unmatched','quarantined','failed')),
  attempts    integer not null default 0,
  note        text,
  body        text,                              -- cleaned reply text (audit)
  result      jsonb,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

create index if not exists bb_inbound_event_idx  on public.bb_inbound (event_key, created_at);
create index if not exists bb_inbound_status_idx on public.bb_inbound (status);

alter table public.bb_events  enable row level security;
alter table public.bb_inbound enable row level security;
-- (no policies on purpose: only the service-role key, which bypasses RLS, can access these tables)

-- OPTIONAL scheduler (recommended): call the app's tick endpoint every minute from inside Supabase.
-- Replace YOUR_APP_URL and YOUR_CRON_SECRET, then run. Requires the pg_cron and pg_net extensions
-- (Database > Extensions). This works on any Vercel plan; Vercel Hobby cron is limited to once a day.
--
-- select cron.schedule('bb-tick', '* * * * *', $$
--   select net.http_post(
--     url     := 'https://YOUR_APP_URL/api/cron/tick',
--     headers := jsonb_build_object('Authorization', 'Bearer YOUR_CRON_SECRET', 'Content-Type', 'application/json'),
--     body    := '{}'::jsonb
--   );
-- $$);
