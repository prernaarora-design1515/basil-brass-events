-- Basil & Brass Events (Neon Postgres): run this once in the Neon console (Project > SQL Editor).
-- The app connects only from the server, using DATABASE_URL. Safe to re-run.

create table if not exists bb_events (
  event_key   text primary key,                 -- lower-cased event_id, e.g. 'ev-01'
  version     integer not null default 1,       -- optimistic-concurrency counter
  state       jsonb   not null,                 -- the full RSVP engine state
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

create table if not exists bb_inbound (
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

create index if not exists bb_inbound_event_idx  on bb_inbound (event_key, created_at);
create index if not exists bb_inbound_status_idx on bb_inbound (status);
