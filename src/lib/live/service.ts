import type { EventDetails, Guest } from "../types";
import {
  applyReply, canContact, closeWindow, createEngine, findGuest, getDueActions, hasProcessed, markEmailSent,
  markUndeliverable, recordSendFailure, rememberProcessed, startCampaign, summarize,
} from "../engine/engine";
import type { EmailKind, EngineState, GuestRecord, ReplyOutcome } from "../engine/types";
import { extractRsvp, type ExtractMeta, type LlmClient } from "./ai";
import { EVENT_ID_RE, eventKeyFromAddress, eventKeyOf, integrationStatus, replyAddressFor, type AppConfig } from "./config";
import type { EmailSender } from "./email";
import { extractReplyText } from "./replyText";
import { ConflictError, NotFoundError, withEvent, type InboundRow, type InboundStatus, type Store } from "./store";
import { clarificationEmail, invitationEmail, reminderEmail, type Email } from "./templates";
import {
  authFailure, parseResendEvent, verifySvixSignature, type InboundFetcher,
} from "./webhook";

export type Deps = {
  store: Store;
  sender: EmailSender | null;
  llm: LlmClient | null;
  inboundFetcher: InboundFetcher | null;
  config: AppConfig;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Pause between sends to respect Resend's per-second rate limit. */
  sendPaceMs?: number;
};

export class ServiceError extends Error {
  constructor(public status: number, public code: string, message: string, public detail?: unknown) {
    super(message);
  }
}

const nowOf = (d: Deps) => (d.now ?? Date.now)();
const sleepOf = (d: Deps) => d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

/** M3 sends only these. Confirmations / waitlist notices / host reports belong to the next milestone. */
const SENDABLE: EmailKind[] = ["INITIAL", "REMINDER", "CLARIFICATION"];
const MAX_INBOUND_ATTEMPTS = 5;

// ------------------------------------------------------------------ events ---
export async function createEvent(deps: Deps, input: { event: EventDetails; guests: Guest[] }): Promise<string> {
  const id = input.event.event_id;
  if (!EVENT_ID_RE.test(id ?? ""))
    throw new ServiceError(400, "bad_event_id", `event_id "${id}" can only use letters, digits, dot, dash and underscore (max 40 characters), because it is part of the reply address.`);
  let state: EngineState;
  try {
    state = createEngine(input);
  } catch (e) {
    throw new ServiceError(400, "invalid_event", e instanceof Error ? e.message : String(e));
  }
  const key = eventKeyOf(id);
  if ((await deps.store.createEvent(key, state)) === "exists")
    throw new ServiceError(409, "event_exists", `An event with id "${id}" already exists. Event ids must be unique; nothing was overwritten.`);
  return key;
}

export async function deleteEvent(deps: Deps, key: string) {
  const row = await deps.store.getEvent(key);
  if (!row) throw new NotFoundError(`Event "${key}" not found.`);
  if (row.state.startedAt !== null) throw new ServiceError(409, "already_started", "A started event cannot be deleted: its RSVP history must be kept.");
  await deps.store.deleteEvent(key);
}

function requireReady(deps: Deps, parts: ("emailSending" | "emailReceiving" | "ai")[]) {
  const st = integrationStatus(deps.config);
  const missing = parts.flatMap((p) => st[p].missing);
  if (missing.length) throw new ServiceError(503, "not_configured", `Cannot proceed: missing configuration ${[...new Set(missing)].join(", ")}.`, { missing });
}

/**
 * Starts the RSVP window and sends the first invitations. Refuses unless sending, receiving AND AI are configured:
 * an invitation whose replies cannot be received or understood would be a broken promise to the guest.
 */
export async function startEvent(deps: Deps, key: string) {
  requireReady(deps, ["emailSending", "emailReceiving", "ai"]);
  if (!deps.sender) throw new ServiceError(503, "not_configured", "Email sender is not available.");
  const started = await withEvent(deps.store, key, (s) =>
    s.startedAt !== null ? { state: s, result: false } : { state: startCampaign(s, nowOf(deps)), result: true });
  const run = await runDue(deps, key, { maxSends: 10 });
  return { started, ...run };
}

// ----------------------------------------------------------------- sending ---
export type RunResult = { sent: number; failed: number; transient: number; rateLimited: boolean; fatal: string | null; remaining: number };

function buildEmail(state: EngineState, g: GuestRecord, kind: EmailKind): Email {
  if (kind === "INITIAL") return invitationEmail(state.config, g);
  if (kind === "REMINDER") return reminderEmail(state.config, g, g.remindersSent + 1);
  if (kind === "CLARIFICATION") return clarificationEmail(state.config, g);
  throw new Error(`${kind} emails are not sent in this milestone`);
}

export function idempotencyKey(eventKey: string, g: GuestRecord, kind: EmailKind): string {
  return `bb/${eventKey}/${g.guest_id}/${kind}/${kind === "REMINDER" ? g.remindersSent + 1 : 1}`;
}

/**
 * Send whatever is due, at most `maxSends` per call. Every send is gated by the engine's canContact(), carries a
 * Resend idempotency key (so a crash or a lost save can never produce a duplicate), and is recorded with a
 * compare-and-swap save. If another writer got in first we reload and recompute what is still due.
 */
export async function runDue(
  deps: Deps, key: string,
  opts: { maxSends?: number; budgetMs?: number; kinds?: EmailKind[]; guest_id?: string } = {},
): Promise<RunResult> {
  if (!deps.sender) throw new ServiceError(503, "not_configured", "Email sending is not configured (RESEND_API_KEY / EMAIL_FROM / RESEND_INBOUND_DOMAIN).");
  if (!deps.config.inboundDomain) throw new ServiceError(503, "not_configured", "RESEND_INBOUND_DOMAIN is not set, so replies could not be received.");
  const kinds = (opts.kinds ?? SENDABLE).filter((k) => SENDABLE.includes(k));
  const maxSends = opts.maxSends ?? 10;
  const budget = opts.budgetMs ?? 20_000;
  const pace = deps.sendPaceMs ?? 600;
  const t0 = nowOf(deps);
  const out: RunResult = { sent: 0, failed: 0, transient: 0, rateLimited: false, fatal: null, remaining: 0 };

  for (let attempt = 0; attempt < 4; attempt++) {
    const row = await deps.store.getEvent(key);
    if (!row) throw new NotFoundError(`Event "${key}" not found.`);
    let state = row.state;
    if (state.startedAt === null || state.closed) return out;

    const due = getDueActions(state, nowOf(deps)).filter((a) => kinds.includes(a.kind) && (!opts.guest_id || a.guest_id === opts.guest_id));
    let processed = 0, consecutiveTransient = 0;
    for (const a of due) {
      if (processed >= maxSends || nowOf(deps) - t0 > budget) break;
      if (!canContact(state, a.guest_id, a.kind, nowOf(deps)).allowed) continue; // re-check against the evolving state
      const g = state.guests.find((x) => x.guest_id === a.guest_id)!;
      const email = buildEmail(state, g, a.kind);
      const res = await deps.sender.send({
        to: g.email,
        subject: email.subject,
        text: email.text,
        html: email.html,
        replyTo: replyAddressFor(state.config.event_id, deps.config.inboundDomain),
        idempotencyKey: idempotencyKey(key, g, a.kind),
      });
      processed++;
      if (res.ok) {
        state = markEmailSent(state, g.guest_id, a.kind, nowOf(deps), res.duplicate ? "already sent earlier" : `resend:${res.id}`).state;
        out.sent++;
        consecutiveTransient = 0;
      } else if (res.kind === "rate_limited") {
        out.rateLimited = true;
        break;
      } else if (res.kind === "fatal") {
        out.fatal = res.error;
        break;
      } else if (res.kind === "retry_later") {
        out.transient++;
        if (++consecutiveTransient >= 3) break;
      } else {
        state = recordSendFailure(state, g.guest_id, a.kind, nowOf(deps), res.error);
        out.failed++;
      }
      await sleepOf(deps)(pace);
    }

    if (state !== row.state && !(await deps.store.saveEvent(key, state, row.version))) continue; // someone else wrote: reload
    out.remaining = getDueActions(state, nowOf(deps)).filter((a) => kinds.includes(a.kind)).length;
    return out;
  }
  throw new ConflictError(`Event "${key}" kept changing while sending; try again.`);
}

// -------------------------------------------------------------------- tick ---
export type TickEventResult = { event_key: string; action: "skipped" | "closed" | "sent"; detail?: string; run?: RunResult; error?: string };

export async function tickEvent(deps: Deps, key: string): Promise<TickEventResult> {
  const row = await deps.store.getEvent(key);
  if (!row) return { event_key: key, action: "skipped", error: "not found" };
  const s = row.state;
  if (s.startedAt === null) return { event_key: key, action: "skipped", detail: "not started" };
  if (s.closed) return { event_key: key, action: "skipped", detail: "closed" };
  if (s.closesAt !== null && nowOf(deps) >= s.closesAt) {
    await withEvent(deps.store, key, (st) => ({ state: closeWindow(st, nowOf(deps)).state, result: null }));
    return { event_key: key, action: "closed", detail: "window closed; escalations and final emails are handled by the next milestone" };
  }
  if (!deps.sender) return { event_key: key, action: "skipped", detail: "email sending not configured" };
  return { event_key: key, action: "sent", run: await runDue(deps, key) };
}

export async function tick(deps: Deps) {
  const events: TickEventResult[] = [];
  for (const row of await deps.store.listEvents()) {
    try {
      events.push(await tickEvent(deps, row.event_key));
    } catch (e) {
      events.push({ event_key: row.event_key, action: "skipped", error: e instanceof Error ? e.message : String(e) });
    }
  }
  let inbound = { retried: 0, errors: 0 };
  try {
    inbound = await processPendingInbound(deps);
  } catch {
    inbound.errors++;
  }
  return { events, inbound };
}

// ----------------------------------------------------------------- inbound ---
export type InboundOutcome = { status: InboundStatus | "duplicate" | "deferred"; note?: string; guest_id?: string; event_key?: string };
const TERMINAL: InboundStatus[] = ["applied", "rejected", "ignored", "unmatched", "quarantined", "failed"];

const subjectTag = (subject: string) => subject.match(/\[([A-Za-z0-9][A-Za-z0-9._-]{0,39})\]/)?.[1]?.toLowerCase() ?? null;

export async function processInbound(
  deps: Deps, ev: { emailId: string; from: string; to: string[]; subject: string; eventKey?: string | null },
): Promise<InboundOutcome> {
  let key: string | null = ev.eventKey ?? null;
  for (const t of ev.to) key = key ?? eventKeyFromAddress(t);
  key = key ?? subjectTag(ev.subject);

  const { row, created } = await deps.store.claimInbound({ message_id: ev.emailId, event_key: key, from_email: ev.from, subject: ev.subject.slice(0, 300) });
  if (!created && TERMINAL.includes(row.status)) return { status: "duplicate" };

  const finish = async (status: InboundStatus, note: string, extra: Partial<InboundRow> = {}): Promise<InboundOutcome> => {
    await deps.store.updateInbound(ev.emailId, { status, note, ...extra });
    return { status, note, event_key: key ?? undefined };
  };
  const defer = async (note: string, bump = true): Promise<InboundOutcome> => {
    const attempts = row.attempts + (bump ? 1 : 0);
    if (attempts >= MAX_INBOUND_ATTEMPTS) {
      await deps.store.updateInbound(ev.emailId, { status: "failed", attempts, note: `gave up after ${attempts} attempts: ${note}` });
      return { status: "failed", note, event_key: key ?? undefined };
    }
    await deps.store.updateInbound(ev.emailId, { status: "pending", attempts, note });
    return { status: "deferred", note, event_key: key ?? undefined };
  };

  if (!key) return finish("unmatched", "No event id found in the recipient address or subject.");
  const evRow = await deps.store.getEvent(key);
  if (!evRow) return finish("unmatched", `No event "${key}" exists.`);
  const guest = findGuest(evRow.state, { email: ev.from });
  if (!guest) return finish("unmatched", `Sender ${ev.from} is not on this event's guest list. Not applied; the host may want to review it.`);

  if (!deps.inboundFetcher) return defer("Receiving is not configured (RESEND_API_KEY); reply queued.", false);
  const fetched = await deps.inboundFetcher.fetch(ev.emailId);
  if (!fetched.ok) return defer(`Could not fetch the email body: ${fetched.error}`);

  const authProblem = authFailure(fetched.email.authentication);
  if (authProblem) return finish("quarantined", `Sender authentication failed (${authProblem}); not applied.`, { guest_id: guest.guest_id });

  const text = extractReplyText({ email: fetched.email, subject: ev.subject, from: ev.from });
  if (text.kind === "auto_reply") return finish("ignored", `Automatic reply ignored (${text.reason}).`, { guest_id: guest.guest_id });
  if (text.kind === "empty") return finish("ignored", "Empty message.", { guest_id: guest.guest_id });

  if (!deps.llm) return defer("AI extraction is not configured (ANTHROPIC_API_KEY); reply queued, nothing guessed.", false);
  const ex = await extractRsvp(deps.llm, text.text);
  if (!ex.ok) return defer(`AI extraction failed: ${ex.error}`);

  const applied = await withEvent(deps.store, key, (state) => {
    if (hasProcessed(state, ev.emailId)) return { state, result: null as ReplyOutcome | null };
    const r = applyReply(state, { guest_id: guest.guest_id }, ex.rsvp, nowOf(deps));
    return { state: rememberProcessed(r.state, ev.emailId), result: r.outcome as ReplyOutcome | null };
  });

  const meta: ExtractMeta = ex.meta;
  const outcome = applied ?? { ok: true, kind: "DECISION" as const, message: "Already applied earlier." };
  const res = await finish(outcome.ok ? "applied" : "rejected", outcome.message, {
    guest_id: guest.guest_id,
    body: text.text,
    result: { rsvp: ex.rsvp, meta, outcome },
  });

  if (outcome.kind === "CLARIFICATION_NEEDED" && deps.sender) {
    try {
      await runDue(deps, key, { kinds: ["CLARIFICATION"], guest_id: guest.guest_id, maxSends: 1 });
    } catch {
      /* the next tick will send it; never fail the webhook over this */
    }
  }
  return res;
}

export async function processPendingInbound(deps: Deps) {
  const rows = await deps.store.listInbound({ statuses: ["pending"], limit: 25 });
  let retried = 0, errors = 0;
  for (const r of rows) {
    try {
      await processInbound(deps, { emailId: r.message_id, from: r.from_email ?? "", to: [], eventKey: r.event_key, subject: r.subject ?? "" });
      retried++;
    } catch {
      errors++;
    }
  }
  return { retried, errors };
}

export async function requeueFailed(deps: Deps, key: string) {
  const rows = await deps.store.listInbound({ event_key: key, statuses: ["failed"] });
  for (const r of rows) await deps.store.updateInbound(r.message_id, { status: "pending", attempts: 0, note: "re-queued by the host" });
  return rows.length;
}

// ---------------------------------------------------------- delivery events ---
export async function processDeliveryEvent(
  deps: Deps, ev: { kind: "bounced" | "complained"; emailId?: string; to: string[]; subject: string },
): Promise<{ applied: boolean; note: string }> {
  const key = subjectTag(ev.subject);
  if (!key) return { applied: false, note: "no event tag in the subject" };
  const row = await deps.store.getEvent(key);
  if (!row) return { applied: false, note: `no event "${key}"` };
  const guest = ev.to.map((t) => findGuest(row.state, { email: t })).find(Boolean);
  if (!guest) return { applied: false, note: "recipient is not a guest of this event" };
  const dedupe = `${ev.kind}:${ev.emailId ?? guest.guest_id}`;
  return withEvent<{ applied: boolean; note: string }>(deps.store, key, (state) => {
    if (hasProcessed(state, dedupe)) return { state, result: { applied: false, note: "already processed" } };
    const next = ev.kind === "complained"
      ? applyReply(state, { guest_id: guest.guest_id }, { attendance: "OPT_OUT", raw_text: "(spam complaint)" }, nowOf(deps)).state
      : markUndeliverable(state, guest.guest_id, nowOf(deps), "bounced");
    return { state: rememberProcessed(next, dedupe), result: { applied: true, note: ev.kind === "complained" ? "treated as an opt-out" : "marked undeliverable" } };
  });
}

// ------------------------------------------------------------------ webhook ---
export async function handleResendWebhook(
  deps: Deps, req: { rawBody: string; headers: { id: string | null; timestamp: string | null; signature: string | null } },
): Promise<{ status: number; body: Record<string, unknown> }> {
  const secret = deps.config.resendWebhookSecret;
  if (!secret) return { status: 503, body: { error: "RESEND_WEBHOOK_SECRET is not configured" } };
  const v = verifySvixSignature({ secret, id: req.headers.id, timestamp: req.headers.timestamp, signature: req.headers.signature, rawBody: req.rawBody, nowSec: Math.floor(nowOf(deps) / 1000) });
  if (!v.ok) return { status: 401, body: { error: `invalid signature: ${v.reason}` } };

  let json: unknown;
  try { json = JSON.parse(req.rawBody); } catch { return { status: 400, body: { error: "invalid JSON" } }; }
  const ev = parseResendEvent(json);
  if (ev.kind === "invalid") return { status: 400, body: { error: ev.reason } };
  if (ev.kind === "ignored") return { status: 200, body: { ignored: ev.type } };
  try {
    if (ev.kind === "received") return { status: 200, body: { ...(await processInbound(deps, ev)) } };
    return { status: 200, body: { ...(await processDeliveryEvent(deps, ev)) } };
  } catch (e) {
    // storage trouble: answer 5xx so Resend redelivers (processing is idempotent)
    return { status: 500, body: { error: e instanceof Error ? e.message : "processing failed" } };
  }
}

// -------------------------------------------------------------------- views ---
export async function eventView(deps: Deps, key: string) {
  const row = await deps.store.getEvent(key);
  if (!row) throw new NotFoundError(`Event "${key}" not found.`);
  const inbound = await deps.store.listInbound({ event_key: key, limit: 100 });
  return {
    event_key: key,
    version: row.version,
    updated_at: row.updated_at,
    state: row.state,
    summary: summarize(row.state),
    due: getDueActions(row.state, nowOf(deps)).filter((a) => SENDABLE.includes(a.kind)),
    inbound: inbound.map((r) => ({ ...r, result: undefined })),
  };
}

export async function listEventsView(deps: Deps) {
  const rows = await deps.store.listEvents();
  return rows.map((r) => ({
    event_key: r.event_key,
    event_id: r.state.config.event_id,
    event_name: r.state.config.event_name,
    guests: r.state.guests.length,
    started: r.state.startedAt !== null,
    closed: r.state.closed,
    closesAt: r.state.closesAt,
    updated_at: r.updated_at,
  }));
}
