import type { EventDetails, Guest } from "../types";
import {
  applyReply, canContact, closeWindow, createEngine, finalReport, findGuest, getDueActions, getDueHostActions, hasProcessed,
  isAllowedRecipient, isFinal, markEmailSent, markHostEmailSent, markUndeliverable, recordHostSendFailure, recordSendFailure,
  rememberProcessed, startCampaign, summarize,
} from "../engine/engine";
import type { EmailKind, EngineState, GuestRecord, HostAction, ReplyOutcome } from "../engine/types";
import { extractRsvp, type ExtractMeta, type LlmClient } from "./ai";
import { EVENT_ID_RE, eventKeyFromAddress, eventKeyOf, integrationStatus, isBareDomain, replyAddressFor, type AppConfig } from "./config";
import type { EmailSender } from "./email";
import { extractReplyText } from "./replyText";
import { ConflictError, NotFoundError, withEvent, type InboundRow, type InboundStatus, type Store } from "./store";
import {
  clarificationEmail, confirmationEmail, escalationEmail, finalHeadcountEmail, invitationEmail, reminderEmail, safeLine, waitlistEmail,
  type Email,
} from "./templates";
import {
  authFailure, bareEmail, parseResendEvent, verifySvixSignature, type InboundFetcher,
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
  /** How long past the deadline we wait for replies that arrived ON TIME but are still queued (default 10 minutes). */
  closeGraceMs?: number;
};

export class ServiceError extends Error {
  constructor(public status: number, public code: string, message: string, public detail?: unknown) {
    super(message);
  }
}

const nowOf = (d: Deps) => (d.now ?? Date.now)();
const sleepOf = (d: Deps) => d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

/** Sent while the RSVP window is open. */
const IN_WINDOW: EmailKind[] = ["INITIAL", "REMINDER", "CLARIFICATION"];
/** Sent to guests only after the allocation is final (the engine enforces it; see canContact). */
const AFTER_CLOSE: EmailKind[] = ["WAITLIST_NOTICE", "CONFIRMATION"];
const SENDABLE: EmailKind[] = [...IN_WINDOW, ...AFTER_CLOSE];
/** Roughly a quarter of an hour of AI/Resend trouble at one tick a minute, so an outage around the deadline does not lose on-time replies. */
export const MAX_INBOUND_ATTEMPTS = 12;
export const CLOSE_GRACE_MS = 10 * 60_000;
const NO_REPLY_HEADERS = { "Auto-Submitted": "auto-generated" } as const;

// ------------------------------------------------------------------ events ---
/** Public-demo safety limits (the event API is open so it can be assessed without a secret). */
export const MAX_LIVE_GUESTS = 40;
export const MAX_CAMPAIGNS_PER_DAY = 12;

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
  // With Gmail as the sender, a guest at the sending account's own address could never be heard: our own-address
  // guard (which prevents reply loops) would discard their reply. Refuse it up front instead of silently losing RSVPs.
  const own = deps.config.emailProvider === "gmail" ? deps.config.gmailUser : undefined;
  const clash = own ? input.guests.find((g) => g.email.trim().toLowerCase() === own) : undefined;
  if (clash)
    throw new ServiceError(422, "guest_is_sender", `Guest ${clash.guest_id} uses the same address as the Gmail sending account, so their replies would be ignored (reply-loop protection). Use a different address for that guest.`);
  if (input.guests.length > MAX_LIVE_GUESTS)
    throw new ServiceError(422, "too_many_guests", `A live event can have at most ${MAX_LIVE_GUESTS} guests (this file has ${input.guests.length}). Use the simulation for bigger lists.`);
  const key = eventKeyOf(id);
  if ((await deps.store.createEvent(key, state)) === "exists") {
    // Re-running a test with the same event id is normal while assessing. An event that never started, or one that is
    // completely finished (closed and every final email sent), is replaced; one that is still running is never touched.
    const old = await deps.store.getEvent(key);
    const replaceable = old && (old.state.startedAt === null || (old.state.closed && !hasFinalWork(deps, old.state)));
    if (!replaceable)
      throw new ServiceError(409, "event_exists", `An event with id "${id}" is still running. Use a different event_id, or wait until it has closed and its final emails are sent. Nothing was overwritten.`);
    await deps.store.deleteEvent(key);
    if ((await deps.store.createEvent(key, state)) === "exists")
      throw new ServiceError(409, "event_exists", `An event with id "${id}" already exists. Nothing was overwritten.`);
  }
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
  const dayAgo = nowOf(deps) - 24 * 3600_000;
  const recent = (await deps.store.listEvents()).filter((r) => r.event_key !== key && r.state.startedAt !== null && r.state.startedAt >= dayAgo).length;
  if (recent >= MAX_CAMPAIGNS_PER_DAY)
    throw new ServiceError(429, "campaign_limit", `This demo allows at most ${MAX_CAMPAIGNS_PER_DAY} email campaigns per 24 hours (to protect the sending mailbox). Try again later.`);
  if (!deps.sender) throw new ServiceError(503, "not_configured", "Email sender is not available.");
  const started = await withEvent(deps.store, key, (s) =>
    s.startedAt !== null ? { state: s, result: false } : { state: startCampaign(s, nowOf(deps)), result: true });
  // Invite the WHOLE list now (as far as the time budget allows; anything left goes out on the next tick).
  // Capping this at a handful would leave later guests uninvited until a scheduler happens to run.
  const run = await runDue(deps, key, { maxSends: 500, budgetMs: 40_000, kinds: ["INITIAL"] });
  return { started, ...run };
}

// ----------------------------------------------------------------- sending ---
export type RunResult = { sent: number; failed: number; transient: number; rateLimited: boolean; fatal: string | null; remaining: number };

function buildEmail(state: EngineState, g: GuestRecord, kind: EmailKind): Email {
  if (kind === "INITIAL") return invitationEmail(state.config, g);
  if (kind === "REMINDER") return reminderEmail(state.config, g, g.remindersSent + 1);
  if (kind === "CLARIFICATION") return clarificationEmail(state.config, g);
  if (kind === "CONFIRMATION") return confirmationEmail(state.config, g);
  return waitlistEmail(state.config, g);
}

export function idempotencyKey(eventKey: string, g: GuestRecord, kind: EmailKind): string {
  return `bb/${eventKey}/${g.guest_id}/${kind}/${kind === "REMINDER" ? g.remindersSent + 1 : 1}`;
}
export const hostIdempotencyKey = (eventKey: string, a: HostAction) => `bb/${eventKey}/HOST/${a.kind}/${a.guest_id ?? 1}`;

/** One email that is due, with everything needed to send it and record the outcome. Guest and host emails share this. */
type PlanItem = {
  to: string;
  email: Email;
  key: string;
  /** Emails that invite no reply carry Auto-Submitted so other automatic responders never answer them. */
  noReply: boolean;
  /** Re-checked against the evolving state right before sending. */
  stillDue: (s: EngineState) => boolean;
  onSent: (s: EngineState, detail: string) => EngineState;
  onFailed: (s: EngineState, reason: string) => EngineState;
  guestId?: string;
};

function guestItem(deps: Deps, eventKey: string, state: EngineState, g: GuestRecord, kind: EmailKind): PlanItem {
  return {
    to: g.email, email: buildEmail(state, g, kind), key: idempotencyKey(eventKey, g, kind), guestId: g.guest_id,
    noReply: AFTER_CLOSE.includes(kind),
    stillDue: (s) => canContact(s, g.guest_id, kind, nowOf(deps)).allowed,
    onSent: (s, d) => markEmailSent(s, g.guest_id, kind, nowOf(deps), d).state,
    onFailed: (s, r) => recordSendFailure(s, g.guest_id, kind, nowOf(deps), r),
  };
}

function hostItem(deps: Deps, eventKey: string, state: EngineState, a: HostAction, extras: { unprocessedOnTime: string[] }): PlanItem {
  const report = finalReport(state);
  const esc = a.guest_id ? state.escalations.find((e) => e.guest_id === a.guest_id) : undefined;
  const guest = a.guest_id ? state.guests.find((g) => g.guest_id === a.guest_id) : undefined;
  const email = a.kind === "FINAL_REPORT" ? finalHeadcountEmail(state.config, report, extras) : escalationEmail(state.config, esc!, guest!, report);
  return {
    to: state.config.host_email, email, key: hostIdempotencyKey(eventKey, a), noReply: true,
    stillDue: (s) => (a.kind === "FINAL_REPORT" ? getDueHostActions(s).some((x) => x.kind === "FINAL_REPORT") : getDueHostActions(s).some((x) => x.kind === "ESCALATION" && x.guest_id === a.guest_id)),
    onSent: (s, d) => markHostEmailSent(s, a.kind, a.guest_id, nowOf(deps), d).state,
    onFailed: (s, r) => recordHostSendFailure(s, a.kind, a.guest_id, nowOf(deps), r),
  };
}

/**
 * The single place an email leaves the system. Two hard rules are enforced here, whatever called us:
 *  - the recipient must be the event's host or a guest listed in its Excel sheet (so never the caterer, never a typo'd address);
 *  - the subject must start with the event id in brackets, e.g. "[EV-01] ...".
 * A violation is returned as a rejected send (and counted as a failure); the sender is never called.
 */
export async function guardedSend(deps: Deps, state: EngineState, item: Pick<PlanItem, "to" | "email" | "key" | "noReply">) {
  if (!isAllowedRecipient(state, item.to))
    return { ok: false as const, kind: "rejected" as const, error: "recipient is neither the host nor a guest on this event's list; not sent" };
  if (!item.email.subject.startsWith(`[${safeLine(state.config.event_id, 40)}] `))
    return { ok: false as const, kind: "rejected" as const, error: "subject does not start with the event id; not sent" };
  return deps.sender!.send({
    to: item.to,
    subject: item.email.subject,
    text: item.email.text,
    html: item.email.html,
    replyTo: replyAddressFor(state.config.event_id, deps.config.inboundDomain!),
    ...(item.noReply ? { headers: { ...NO_REPLY_HEADERS } } : {}),
    idempotencyKey: item.key,
  });
}

/**
 * Shared send loop for every outgoing email. Each send is gated by the engine (`stillDue`), carries a Resend
 * idempotency key (so a crash or a lost save can never produce a duplicate), and is recorded with a compare-and-swap
 * save. If another writer got in first we reload and recompute what is still due.
 */
async function sendPlan(
  deps: Deps, key: string,
  plan: (state: EngineState) => PlanItem[] | Promise<PlanItem[]>,
  opts: { phaseOk: (s: EngineState) => boolean; maxSends?: number; budgetMs?: number },
): Promise<RunResult> {
  if (!deps.sender) throw new ServiceError(503, "not_configured", "Email sending is not configured (RESEND_API_KEY + EMAIL_FROM, or EMAIL_PROVIDER=gmail with GMAIL_USER + GMAIL_APP_PASSWORD; and RESEND_INBOUND_DOMAIN).");
  if (!deps.config.inboundDomain || !isBareDomain(deps.config.inboundDomain)) throw new ServiceError(503, "not_configured", "RESEND_INBOUND_DOMAIN is missing or not a bare domain (e.g. abc123.resend.app), so replies could not be received.");
  const maxSends = opts.maxSends ?? 10;
  const budget = opts.budgetMs ?? 20_000;
  const pace = deps.sendPaceMs ?? 600;
  const t0 = nowOf(deps);
  const out: RunResult = { sent: 0, failed: 0, transient: 0, rateLimited: false, fatal: null, remaining: 0 };

  for (let attempt = 0; attempt < 4; attempt++) {
    const row = await deps.store.getEvent(key);
    if (!row) throw new NotFoundError(`Event "${key}" not found.`);
    let state = row.state;
    if (!opts.phaseOk(state)) return out;

    const due = await plan(state);
    let processed = 0, consecutiveTransient = 0;
    for (const item of due) {
      if (processed >= maxSends || nowOf(deps) - t0 > budget) break;
      if (!item.stillDue(state)) continue; // re-check against the evolving state
      const res = await guardedSend(deps, state, item);
      processed++;
      if (res.ok) {
        state = item.onSent(state, res.duplicate ? "already sent earlier" : `resend:${res.id}`);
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
        state = item.onFailed(state, res.error);
        out.failed++;
      }
      await sleepOf(deps)(pace);
    }

    if (state !== row.state && !(await deps.store.saveEvent(key, state, row.version))) continue; // someone else wrote: reload
    out.remaining = (await plan(state)).filter((i) => i.stillDue(state)).length;
    return out;
  }
  throw new ConflictError(`Event "${key}" kept changing while sending; try again.`);
}

/** Emails while the RSVP window is open: invitations, reminders, the one clarification. */
export async function runDue(
  deps: Deps, key: string,
  opts: { maxSends?: number; budgetMs?: number; kinds?: EmailKind[]; guest_id?: string } = {},
): Promise<RunResult> {
  const kinds = (opts.kinds ?? IN_WINDOW).filter((k) => IN_WINDOW.includes(k));
  return sendPlan(
    deps, key,
    async (s) => {
      // A guest whose reply is already with us (queued because the AI/Resend was down) has answered: never remind them.
      const queued = new Set(await onTimeUnprocessed(deps, key, s));
      return getDueActions(s, nowOf(deps))
      .filter((a) => kinds.includes(a.kind) && (!opts.guest_id || a.guest_id === opts.guest_id) && !(a.kind === "REMINDER" && queued.has(a.guest_id)))
      .map((a) => guestItem(deps, key, s, s.guests.find((g) => g.guest_id === a.guest_id)!, a.kind));
    },
    { phaseOk: (s) => s.startedAt !== null && !s.closed, maxSends: opts.maxSends, budgetMs: opts.budgetMs },
  );
}

/**
 * Everything that follows the deadline, strictly after the allocation is final (phaseOk = isFinal):
 *  1. one ESCALATION email per VIP the host must decide on,
 *  2. the single "Final headcount" email,
 *  3. a confirmation to every seated guest and a waitlist notice to every guest who did not fit.
 * Host emails go first so the host hears about VIPs and the totals before guests are told anything.
 */
export async function runFinal(deps: Deps, key: string, opts: { maxSends?: number; budgetMs?: number } = {}): Promise<RunResult> {
  return sendPlan(
    deps, key,
    async (s) => {
      const hostDue = getDueHostActions(s);
      const extras = { unprocessedOnTime: hostDue.some((a) => a.kind === "FINAL_REPORT") ? await onTimeUnprocessed(deps, key, s) : [] };
      return [
        ...hostDue.map((a) => hostItem(deps, key, s, a, extras)),
        ...getDueActions(s, nowOf(deps))
          .filter((a) => AFTER_CLOSE.includes(a.kind))
          .map((a) => guestItem(deps, key, s, s.guests.find((g) => g.guest_id === a.guest_id)!, a.kind)),
      ];
    },
    { phaseOk: isFinal, maxSends: opts.maxSends ?? 50, budgetMs: opts.budgetMs ?? 25_000 },
  );
}

const hasFinalWork = (deps: Deps, s: EngineState) =>
  isFinal(s) && (getDueHostActions(s).length > 0 || getDueActions(s, nowOf(deps)).some((a) => AFTER_CLOSE.includes(a.kind)));

/**
 * Guests (by id) whose reply reached us BEFORE the deadline but is still queued or gave up (e.g. the AI was down).
 * Such a reply must never silently vanish: it is waited for at close, and listed for the host if it still cannot be applied.
 */
async function onTimeUnprocessed(deps: Deps, key: string, s: EngineState, statuses: ("pending" | "failed")[] = ["pending", "failed"]): Promise<string[]> {
  if (s.closesAt === null) return [];
  const rows = await deps.store.listInbound({ event_key: key, statuses, limit: 500 });
  const ids = new Set<string>();
  for (const r of rows) {
    const at = Date.parse(r.created_at);
    if (!Number.isFinite(at) || at > s.closesAt) continue;
    const g = r.from_email ? findGuest(s, { email: r.from_email }) : undefined;
    if (g) ids.add(g.guest_id);
  }
  return [...ids];
}

// -------------------------------------------------------------------- tick ---
export type TickEventResult = {
  event_key: string;
  action: "skipped" | "waiting" | "closed" | "sent" | "final";
  detail?: string; run?: RunResult; error?: string;
};

/**
 * Close the window, but never over the head of a reply that arrived on time. Replies still queued (AI or Resend
 * unavailable) are retried first; if they still cannot be processed we wait up to a grace period, then close and let
 * the final report list them for the host. Closing settles every status and freezes the allocation in one step.
 */
async function closeWithGate(deps: Deps, key: string, inboundProcessed: boolean): Promise<{ wait: boolean; detail: string }> {
  const row = await deps.store.getEvent(key);
  if (!row) throw new NotFoundError(`Event "${key}" not found.`);
  const closesAt = row.state.closesAt ?? 0;
  const queued = (await deps.store.listInbound({ event_key: key, statuses: ["pending"], limit: 500 }))
    .filter((r) => Date.parse(r.created_at) <= closesAt);
  if (queued.length) {
    // tick() has already retried the queue this round; a lone tickEvent() has not.
    if (!inboundProcessed)
      for (const r of queued) {
        try {
          await processInbound(deps, { emailId: r.message_id, from: r.from_email ?? "", to: [], eventKey: key, subject: r.subject ?? "" });
        } catch { /* still pending: handled below */ }
      }
    const left = (await onTimeUnprocessed(deps, key, (await deps.store.getEvent(key))!.state, ["pending"])).length;
    if (left > 0 && nowOf(deps) < closesAt + (deps.closeGraceMs ?? CLOSE_GRACE_MS))
      return { wait: true, detail: `waiting for ${left} reply(ies) received before the deadline to be processed` };
  }
  await withEvent(deps.store, key, (st) => ({ state: closeWindow(st, nowOf(deps)).state, result: null }));
  return { wait: false, detail: "window closed and allocation finalised" };
}

export async function tickEvent(deps: Deps, key: string, opts: { inboundProcessed?: boolean } = {}): Promise<TickEventResult> {
  const row = await deps.store.getEvent(key);
  if (!row) return { event_key: key, action: "skipped", error: "not found" };
  const s = row.state;
  if (s.startedAt === null) return { event_key: key, action: "skipped", detail: "not started" };
  if (s.closed) {
    if (!hasFinalWork(deps, s)) return { event_key: key, action: "skipped", detail: "closed; all final emails sent" };
    if (!deps.sender) return { event_key: key, action: "skipped", detail: "closed; email sending not configured, final emails are waiting" };
    return { event_key: key, action: "final", run: await runFinal(deps, key) };
  }
  if (s.closesAt !== null && nowOf(deps) >= s.closesAt) {
    const gate = await closeWithGate(deps, key, opts.inboundProcessed ?? false);
    if (gate.wait) return { event_key: key, action: "waiting", detail: gate.detail };
    const run = deps.sender ? await runFinal(deps, key) : undefined;
    return { event_key: key, action: "closed", detail: gate.detail, run };
  }
  if (!deps.sender) return { event_key: key, action: "skipped", detail: "email sending not configured" };
  return { event_key: key, action: "sent", run: await runDue(deps, key) };
}

export async function tick(deps: Deps) {
  // Queued replies first, so an on-time reply is applied before any close decision is taken.
  let inbound = { retried: 0, errors: 0 };
  try {
    inbound = await processPendingInbound(deps);
  } catch {
    inbound.errors++;
  }
  const events: TickEventResult[] = [];
  for (const row of await deps.store.listEvents()) {
    try {
      events.push(await tickEvent(deps, row.event_key, { inboundProcessed: true }));
    } catch (e) {
      events.push({ event_key: row.event_key, action: "skipped", error: e instanceof Error ? e.message : String(e) });
    }
  }
  return { events, inbound };
}

// ----------------------------------------------------------------- inbound ---
export type InboundOutcome = { status: InboundStatus | "duplicate" | "deferred"; note?: string; guest_id?: string; event_key?: string };
const TERMINAL: InboundStatus[] = ["applied", "rejected", "ignored", "unmatched", "quarantined", "failed"];

/** True for the system's own From address or anything on its receiving domain. */
const isOwnAddress = (from: string, c: AppConfig) => {
  const f = bareEmail(from);
  const own = c.emailProvider === "gmail" ? (c.gmailUser ?? null) : c.emailFrom ? bareEmail(c.emailFrom) : null;
  const dom = c.inboundDomain?.trim().toLowerCase();
  return (own !== null && f === own) || (!!dom && f.endsWith(`@${dom}`));
};

const subjectTag = (subject: string) => subject.match(/\[([A-Za-z0-9][A-Za-z0-9._-]{0,39})\]/)?.[1]?.toLowerCase() ?? null;

export async function processInbound(
  deps: Deps, ev: { emailId: string; from: string; to: string[]; subject: string; eventKey?: string | null },
): Promise<InboundOutcome> {
  let key: string | null = ev.eventKey ?? null;
  for (const t of ev.to) key = key ?? eventKeyFromAddress(t);
  key = key ?? subjectTag(ev.subject);

  const { row, created } = await deps.store.claimInbound({ message_id: ev.emailId, event_key: key, from_email: ev.from, subject: ev.subject.slice(0, 300) });
  if (!created && TERMINAL.includes(row.status)) return { status: "duplicate" };
  // When the message ARRIVED, not when we got round to it: decides the deadline and the order of replies,
  // so a reply held in the retry queue keeps its place.
  const claimedAt = Date.parse(row.created_at);
  const receivedAt = Number.isFinite(claimedAt) ? Math.min(claimedAt, nowOf(deps)) : nowOf(deps);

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

  // Never act on mail from our own addresses: that is how two automatic systems end up answering each other forever.
  if (isOwnAddress(ev.from, deps.config))
    return finish("ignored", "Message from this system's own sending/receiving address; ignored to prevent a reply loop.");
  if (!key) return finish("unmatched", "No event id found in the recipient address or subject.");
  const evRow = await deps.store.getEvent(key);
  if (!evRow) return finish("unmatched", `No event "${key}" exists.`);
  const guest = findGuest(evRow.state, { email: ev.from });
  if (!guest) return finish("unmatched", `Sender ${ev.from} is not on this event's guest list. Not applied; the host may want to review it.`);
  // Two guests can share one address (the upload only warns). Then a reply cannot be attributed, and guessing could seat the wrong person.
  const sameAddress = evRow.state.guests.filter((g) => g.email.trim().toLowerCase() === ev.from.trim().toLowerCase());
  if (sameAddress.length > 1)
    return finish("unmatched", `${ev.from} is the address of ${sameAddress.length} guests (${sameAddress.map((g) => g.guest_id).join(", ")}), so the reply cannot be attributed. Not applied; the host should review it.`);

  if (!deps.inboundFetcher) return defer("Receiving is not configured (RESEND_API_KEY); reply queued.", false);
  const fetched = await deps.inboundFetcher.fetch(ev.emailId);
  if (!fetched.ok) return defer(`Could not fetch the email body: ${fetched.error}`);

  const authProblem = authFailure(fetched.email.authentication);
  if (authProblem) return finish("quarantined", `Sender authentication failed (${authProblem}); not applied.`, { guest_id: guest.guest_id });

  const text = extractReplyText({ email: fetched.email, subject: ev.subject, from: ev.from });
  if (text.kind === "auto_reply") return finish("ignored", `Automatic reply ignored (${text.reason}).`, { guest_id: guest.guest_id });
  if (text.kind === "empty") return finish("ignored", "Empty message.", { guest_id: guest.guest_id });

  if (!deps.llm) return defer("AI extraction is not configured (GEMINI_API_KEY); reply queued, nothing guessed.", false);
  const ex = await extractRsvp(deps.llm, text.text);
  if (!ex.ok) return defer(`AI extraction failed: ${ex.error}`);

  // Machine-flagged mail (e.g. an Auto-Submitted header) is applied only when it is a clear answer: a vague one
  // must neither use up the guest's single clarification email nor count as a reply.
  if (text.automated && !["YES", "NO", "OPT_OUT"].includes(ex.rsvp.attendance))
    return finish("ignored", `Machine-flagged message (${text.automated}) without a clear answer; ignored.`, { guest_id: guest.guest_id, body: text.text });

  const applied = await withEvent(deps.store, key, (state) => {
    if (hasProcessed(state, ev.emailId)) return { state, result: null as { outcome: ReplyOutcome; missedDeadline: boolean } | null };
    const r = applyReply(state, { guest_id: guest.guest_id }, ex.rsvp, receivedAt);
    // Allocation is frozen once the window closed. A reply that arrived ON TIME but could only be read after that is not
    // silently dropped as "late": it is flagged for the host in the final report (see onTimeUnprocessed).
    const missedDeadline = state.closed && r.outcome.kind === "REJECTED" && state.closesAt !== null && receivedAt < state.closesAt;
    return { state: rememberProcessed(r.state, ev.emailId), result: { outcome: r.outcome, missedDeadline } };
  });

  const meta: ExtractMeta = ex.meta;
  const outcome = applied?.outcome ?? { ok: true, kind: "DECISION" as const, message: "Already applied earlier." };
  const missed = applied?.missedDeadline ?? false;
  const res = await finish(
    missed ? "failed" : outcome.ok ? "applied" : "rejected",
    missed ? `Arrived before the deadline but could only be processed after the allocation was frozen, so it is NOT counted. The host has been told in the final report.` : outcome.message,
    { guest_id: guest.guest_id, body: text.text, result: { rsvp: ex.rsvp, meta, outcome } },
  );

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
    final: row.state.closed
      ? {
          finalized: isFinal(row.state),
          hostReportSent: row.state.hostReportSentAt != null,
          escalations: row.state.escalations.map((e) => ({ guest_id: e.guest_id, name: e.name, reason: e.reason, notified: e.notified })),
          hostEmailsDue: getDueHostActions(row.state).length,
          report: finalReport(row.state),
        }
      : null,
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
    /** Started, closed and every final email sent: nothing more will ever be sent. */
    finished: r.state.startedAt !== null && r.state.closed && !hasFinalWork(deps, r.state),
    updated_at: r.updated_at,
  }));
}
