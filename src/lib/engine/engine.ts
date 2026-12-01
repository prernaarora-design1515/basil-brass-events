import type { EventDetails, Guest } from "../types";
import { normalizeRsvp } from "./interpret";
import type {
  DueAction, EmailKind, EngineState, EngineSummary, FinalReport, GuestRecord, GuestRef, HostAction, HostEmailKind,
  LogEntry, LogType, ReplyOutcome, RsvpInput, RsvpStatus,
} from "./types";

/*
 * RSVP engine: pure functions over a JSON-serialisable EngineState.
 * Every mutating function returns a NEW state and never touches the input.
 * Nothing in here sends email. It only decides what is allowed and what is due.
 *
 * Single source of truth: a guest's `status` is DERIVED (see recompute) from
 *   decision (NONE/YES/NO), whether the window has closed, and seat allocation.
 */

const MIN = 60_000;
export const MAX_SEND_FAILURES = 3;

// ----------------------------------------------------------------- setup ---
export function createEngine(input: { event: EventDetails; guests: Pick<Guest, "guest_id" | "name" | "email" | "vip">[] }): EngineState {
  const e = input.event;
  const problems: string[] = [];
  if (!e.event_id) problems.push("event_id missing");
  if (!e.host_email) problems.push("host_email missing");
  if (!e.venue_capacity || e.venue_capacity < 1) problems.push("venue_capacity must be >= 1");
  if (!e.reminder_gap_minutes || e.reminder_gap_minutes < 1) problems.push("reminder_gap_minutes must be >= 1");
  if (!e.rsvp_window_minutes || e.rsvp_window_minutes < 1) problems.push("rsvp_window_minutes must be >= 1");
  if (input.guests.length === 0) problems.push("guest list is empty");
  const ids = new Set<string>();
  for (const g of input.guests) {
    if (!g.guest_id || ids.has(g.guest_id)) problems.push(`guest_id missing or duplicated: "${g.guest_id}"`);
    ids.add(g.guest_id);
    if (!g.email) problems.push(`guest ${g.guest_id} has no email`);
  }
  if (problems.length) throw new Error(`Cannot start RSVP engine: ${problems.join("; ")}.`);

  return {
    config: {
      event_id: e.event_id,
      event_name: e.event_name,
      venue_capacity: e.venue_capacity as number,
      host_email: e.host_email,
      reminder_gap_minutes: e.reminder_gap_minutes as number,
      rsvp_window_minutes: e.rsvp_window_minutes as number,
      max_reminders: 2,
    },
    guests: input.guests.map((g) => ({
      guest_id: g.guest_id, name: g.name, email: g.email, vip: g.vip,
      status: "PENDING", decision: "NONE", resolution: null,
      plusOnes: 0, plusOnesSpecified: false, dietary: [], plusOneDietary: [], seats: 0,
      clarification: "NONE", clarificationAbout: [], unclear: false, optedOut: false, replySeq: null, repliedAt: null,
      initialSentAt: null, remindersSent: 0, lastReminderAt: null, clarificationSentAt: null,
      waitlistNoticeSentAt: null, confirmationSentAt: null, replies: [],
    })),
    startedAt: null, closesAt: null, closed: false, closedAt: null, finalizedAt: null, hostReportSentAt: null,
    seq: 0, sendFailures: {}, escalations: [], log: [],
  };
}

// --------------------------------------------------------------- helpers ---
const clone = (s: EngineState): EngineState => structuredClone(s);
const note = (s: EngineState, at: number, type: LogType, detail: string, guest_id?: string) =>
  s.log.push({ at, type, detail, guest_id } as LogEntry);

export function findGuest(s: EngineState, ref: GuestRef): GuestRecord | undefined {
  if (ref.guest_id) return s.guests.find((g) => g.guest_id === ref.guest_id);
  if (ref.email) {
    const e = ref.email.trim().toLowerCase();
    return s.guests.find((g) => g.email.toLowerCase() === e);
  }
  return undefined;
}

/**
 * Re-derive every guest's status and seats from scratch.
 *  - YES guests are ordered VIPs first, then by the order their YES arrived.
 *  - Each party (guest + plus-ones) is seated whole or not at all. A party that does not fit
 *    is WAITLISTED and the next party is still considered (smaller parties may still fit).
 *  - Logs PROMOTED / BUMPED when an existing allocation changes.
 */
function recompute(s: EngineState, at: number): void {
  const before = new Map(s.guests.map((g) => [g.guest_id, g.status] as const));

  const yes = s.guests
    .filter((g) => g.decision === "YES")
    // VIPs first, then the order the YES ARRIVED (repliedAt), then the order it was processed (replySeq) as tie-break.
    // Arrival time matters: with AI latency or a retry queue, processing order is not reply order.
    .sort((a, b) => Number(b.vip) - Number(a.vip) || (a.repliedAt ?? 0) - (b.repliedAt ?? 0) || (a.replySeq ?? 0) - (b.replySeq ?? 0));
  let remaining = s.config.venue_capacity;
  const seated = new Set<string>();
  for (const g of yes) {
    const size = 1 + g.plusOnes;
    if (size <= remaining) {
      remaining -= size;
      seated.add(g.guest_id);
    }
  }

  for (const g of s.guests) {
    let status: RsvpStatus;
    if (g.decision === "NO") status = "DECLINED";
    else if (g.decision === "YES") status = seated.has(g.guest_id) ? "ATTENDING" : "WAITLISTED";
    else status = s.closed ? "NO_REPLY" : "PENDING";
    g.status = status;
    g.seats = status === "ATTENDING" ? 1 + g.plusOnes : 0;

    const was = before.get(g.guest_id);
    if (was === "WAITLISTED" && status === "ATTENDING")
      note(s, at, "PROMOTED", `${g.name} moved from the waitlist to attending (${g.seats} seats).`, g.guest_id);
    if (was === "ATTENDING" && status === "WAITLISTED")
      note(s, at, "BUMPED", `${g.name} moved from attending to the waitlist (priority/capacity change).`, g.guest_id);
  }
}

// -------------------------------------------------------------- campaign ---
/** Record the time the first email goes out. The RSVP window runs from here. */
export function startCampaign(state: EngineState, at: number): EngineState {
  if (state.startedAt !== null) return state;
  const s = clone(state);
  s.startedAt = at;
  s.closesAt = at + s.config.rsvp_window_minutes * MIN;
  note(s, at, "CAMPAIGN_STARTED", `RSVP window runs until ${new Date(s.closesAt).toISOString()}.`);
  return s;
}

/** True once the window has closed AND every status/seat has been settled in that same step. */
export const isFinal = (s: EngineState): boolean => s.closed && (s.finalizedAt ?? s.closedAt) != null;

export const windowOpen = (s: EngineState, at: number) =>
  s.startedAt !== null && !s.closed && s.closesAt !== null && at < s.closesAt;

// ------------------------------------------------------- contact policy ---
export type ContactDecision = { allowed: boolean; reason: string };

/**
 * The single gatekeeper for outbound contact. The email milestone MUST call this before sending anything.
 * Opted-out and declined guests are never contactable, for any kind of message.
 */
/** Hard ceiling on emails to one guest: 1 invitation + 2 reminders + 1 clarification + 1 final notice (confirmation OR waitlist). */
export const MAX_EMAILS_PER_GUEST = 5;

/** How many emails the system has recorded as sent to this guest. */
export function emailsSentTo(g: GuestRecord): number {
  return (g.initialSentAt !== null ? 1 : 0) + g.remindersSent + (g.clarificationSentAt !== null ? 1 : 0)
    + (g.waitlistNoticeSentAt !== null ? 1 : 0) + (g.confirmationSentAt !== null ? 1 : 0);
}

export function canContact(s: EngineState, guest_id: string, kind: EmailKind, at: number): ContactDecision {
  const g = s.guests.find((x) => x.guest_id === guest_id);
  if (!g) return { allowed: false, reason: "unknown guest" };
  if (g.optedOut) return { allowed: false, reason: "guest opted out and must not be contacted" };
  if (g.status === "DECLINED") return { allowed: false, reason: "guest has declined and must not be contacted again" };
  if (g.status === "NO_REPLY") return { allowed: false, reason: "RSVP window closed without a reply" };
  if ((s.sendFailures?.[`${guest_id}:${kind}`] ?? 0) >= MAX_SEND_FAILURES)
    return { allowed: false, reason: `sending failed ${MAX_SEND_FAILURES} times; needs the host's attention` };
  if (s.startedAt === null) return { allowed: false, reason: "campaign not started" };
  if (emailsSentTo(g) >= MAX_EMAILS_PER_GUEST) return { allowed: false, reason: `per-guest email cap of ${MAX_EMAILS_PER_GUEST} reached` };

  switch (kind) {
    case "INITIAL":
      if (g.initialSentAt !== null) return { allowed: false, reason: "initial email already sent" };
      if (g.status !== "PENDING" || !windowOpen(s, at)) return { allowed: false, reason: "window closed or guest already replied" };
      return { allowed: true, reason: "ok" };
    case "REMINDER":
      if (g.status !== "PENDING") return { allowed: false, reason: "guest has already replied" };
      if (g.initialSentAt === null) return { allowed: false, reason: "initial email not sent yet" };
      if (g.clarification !== "NONE") return { allowed: false, reason: "guest replied; clarification flow applies instead" };
      if (g.remindersSent >= s.config.max_reminders) return { allowed: false, reason: `max ${s.config.max_reminders} reminders reached` };
      if (!windowOpen(s, at)) return { allowed: false, reason: "window closed" };
      return { allowed: true, reason: "ok" };
    case "CLARIFICATION":
      if (g.status !== "PENDING" || g.clarification !== "NEEDED") return { allowed: false, reason: "no clarification needed (only one is ever sent)" };
      if (!windowOpen(s, at)) return { allowed: false, reason: "window closed" };
      return { allowed: true, reason: "ok" };
    case "WAITLIST_NOTICE":
      // Seats are only final once the window has closed: never tell a guest their seat status before that.
      if (!isFinal(s)) return { allowed: false, reason: "seat status is not final until the RSVP window closes" };
      if (g.status !== "WAITLISTED") return { allowed: false, reason: "guest is not on the waitlist" };
      if (g.waitlistNoticeSentAt !== null) return { allowed: false, reason: "waitlist notice already sent" };
      return { allowed: true, reason: "ok" };
    case "CONFIRMATION":
      if (!isFinal(s)) return { allowed: false, reason: "seat confirmations are only sent after final allocation (window closed)" };
      if (g.status !== "ATTENDING") return { allowed: false, reason: "guest is not attending" };
      if (g.confirmationSentAt !== null) return { allowed: false, reason: "confirmation already sent" };
      return { allowed: true, reason: "ok" };
  }
}

/** Everything that is due right now (INITIAL / REMINDER / CLARIFICATION / WAITLIST_NOTICE). Pure: sends nothing. */
export function getDueActions(s: EngineState, now: number): DueAction[] {
  if (s.startedAt === null) return [];
  const gap = s.config.reminder_gap_minutes * MIN;
  const out: DueAction[] = [];
  for (const g of s.guests) {
    if (canContact(s, g.guest_id, "INITIAL", now).allowed) out.push({ guest_id: g.guest_id, kind: "INITIAL" });
    if (canContact(s, g.guest_id, "CLARIFICATION", now).allowed) out.push({ guest_id: g.guest_id, kind: "CLARIFICATION" });
    if (canContact(s, g.guest_id, "REMINDER", now).allowed) {
      const last = g.remindersSent === 0 ? g.initialSentAt : g.lastReminderAt;
      if (last !== null && now >= last + gap) out.push({ guest_id: g.guest_id, kind: "REMINDER" });
    }
    if (canContact(s, g.guest_id, "WAITLIST_NOTICE", now).allowed) out.push({ guest_id: g.guest_id, kind: "WAITLIST_NOTICE" });
    if (canContact(s, g.guest_id, "CONFIRMATION", now).allowed) out.push({ guest_id: g.guest_id, kind: "CONFIRMATION" });
  }
  return out;
}

/** Record that a message was sent. Refuses (and logs) anything the contact policy forbids. */
export function markEmailSent(
  state: EngineState, guest_id: string, kind: EmailKind, at: number, detail?: string,
): { state: EngineState; ok: boolean; reason: string } {
  const decision = canContact(state, guest_id, kind, at);
  const s = clone(state);
  if (!decision.allowed) {
    note(s, at, "CONTACT_BLOCKED", `${kind} blocked: ${decision.reason}.`, guest_id);
    return { state: s, ok: false, reason: decision.reason };
  }
  const g = s.guests.find((x) => x.guest_id === guest_id)!;
  if (kind === "INITIAL") g.initialSentAt = at;
  if (kind === "REMINDER") { g.remindersSent += 1; g.lastReminderAt = at; }
  if (kind === "CLARIFICATION") { g.clarification = "REQUESTED"; g.clarificationSentAt = at; }
  if (kind === "WAITLIST_NOTICE") g.waitlistNoticeSentAt = at;
  if (kind === "CONFIRMATION") g.confirmationSentAt = at;
  note(s, at, "EMAIL_RECORDED", `${kind} recorded for ${g.name}${detail ? ` (${detail})` : ""}.`, guest_id);
  return { state: s, ok: true, reason: "ok" };
}

/** Record a failed send attempt so a permanently failing address is not retried forever. */
export function recordSendFailure(state: EngineState, guest_id: string, kind: EmailKind, at: number, reason: string): EngineState {
  const s = clone(state);
  s.sendFailures = s.sendFailures ?? {};
  const key = `${guest_id}:${kind}`;
  s.sendFailures[key] = (s.sendFailures[key] ?? 0) + 1;
  note(s, at, "SEND_FAILED", `${kind} to ${guest_id} failed (attempt ${s.sendFailures[key]}/${MAX_SEND_FAILURES}): ${reason}`, guest_id);
  return s;
}

/** The address bounced / is unusable: stop all further sends to this guest and tell the host via the log. */
export function markUndeliverable(state: EngineState, guest_id: string, at: number, reason: string): EngineState {
  const s = clone(state);
  const g = s.guests.find((x) => x.guest_id === guest_id);
  if (!g) return state;
  s.sendFailures = s.sendFailures ?? {};
  for (const k of ["INITIAL", "REMINDER", "CLARIFICATION", "WAITLIST_NOTICE", "CONFIRMATION"] as const)
    s.sendFailures[`${guest_id}:${k}`] = MAX_SEND_FAILURES;
  note(s, at, "SEND_FAILED", `${g.name}'s address is undeliverable (${reason}); no further emails will be attempted.`, guest_id);
  return s;
}

// ----------------------------------------------------------- host emails ---
const hostFailKey = (kind: HostEmailKind, guest_id?: string) => `HOST:${kind}${guest_id ? `:${guest_id}` : ""}`;

/**
 * Gatekeeper for emails to the HOST, the counterpart of canContact(). Nothing goes to the host about the outcome
 * until the allocation is final, and each email is sent once: one ESCALATION per unnotified VIP, one FINAL_REPORT.
 */
export function canSendHost(s: EngineState, kind: HostEmailKind, guest_id?: string): ContactDecision {
  if (!isFinal(s)) return { allowed: false, reason: "allocation is not final until the RSVP window closes" };
  if ((s.sendFailures?.[hostFailKey(kind, guest_id)] ?? 0) >= MAX_SEND_FAILURES)
    return { allowed: false, reason: `sending failed ${MAX_SEND_FAILURES} times; needs attention` };
  if (kind === "FINAL_REPORT") {
    if (s.hostReportSentAt != null) return { allowed: false, reason: "final headcount already sent" };
    return { allowed: true, reason: "ok" };
  }
  const e = s.escalations.find((x) => x.guest_id === guest_id);
  if (!e) return { allowed: false, reason: "no such escalation" };
  if (e.notified) return { allowed: false, reason: "host already told about this VIP" };
  return { allowed: true, reason: "ok" };
}

/** Host emails that are due. Escalations come first: for a VIP the host "should hear about it straight away". */
export function getDueHostActions(s: EngineState): HostAction[] {
  if (!isFinal(s)) return [];
  const out: HostAction[] = [];
  for (const e of s.escalations) if (canSendHost(s, "ESCALATION", e.guest_id).allowed) out.push({ kind: "ESCALATION", guest_id: e.guest_id });
  if (canSendHost(s, "FINAL_REPORT").allowed) out.push({ kind: "FINAL_REPORT" });
  return out;
}

export function markHostEmailSent(
  state: EngineState, kind: HostEmailKind, guest_id: string | undefined, at: number, detail?: string,
): { state: EngineState; ok: boolean; reason: string } {
  const decision = canSendHost(state, kind, guest_id);
  const s = clone(state);
  if (!decision.allowed) {
    note(s, at, "CONTACT_BLOCKED", `Host ${kind}${guest_id ? ` [${guest_id}]` : ""} blocked: ${decision.reason}.`, guest_id);
    return { state: s, ok: false, reason: decision.reason };
  }
  if (kind === "FINAL_REPORT") s.hostReportSentAt = at;
  else {
    const e = s.escalations.find((x) => x.guest_id === guest_id)!;
    e.notified = true;
    e.notifiedAt = at;
  }
  note(s, at, "EMAIL_RECORDED", `Host ${kind}${guest_id ? ` [${guest_id}]` : ""} recorded${detail ? ` (${detail})` : ""}.`, guest_id);
  return { state: s, ok: true, reason: "ok" };
}

export function recordHostSendFailure(state: EngineState, kind: HostEmailKind, guest_id: string | undefined, at: number, reason: string): EngineState {
  const s = clone(state);
  s.sendFailures = s.sendFailures ?? {};
  const key = hostFailKey(kind, guest_id);
  s.sendFailures[key] = (s.sendFailures[key] ?? 0) + 1;
  note(s, at, "SEND_FAILED", `Host ${kind}${guest_id ? ` [${guest_id}]` : ""} failed (attempt ${s.sendFailures[key]}/${MAX_SEND_FAILURES}): ${reason}`, guest_id);
  return s;
}

/**
 * The only addresses this system may ever email for an event: the host and the guests listed in the Excel sheet.
 * There is deliberately no way to add anyone else (in particular, never the caterer).
 */
export function isAllowedRecipient(s: EngineState, address: string): boolean {
  const a = address.trim().toLowerCase();
  return a === s.config.host_email.trim().toLowerCase() || s.guests.some((g) => g.email.trim().toLowerCase() === a);
}

const PROCESSED_CAP = 500;
export const hasProcessed = (s: EngineState, id: string) => (s.processedMessageIds ?? []).includes(id);
export function rememberProcessed(state: EngineState, id: string): EngineState {
  const s = clone(state);
  s.processedMessageIds = [...(s.processedMessageIds ?? []), id].slice(-PROCESSED_CAP);
  return s;
}

// ----------------------------------------------------------------- reply ---
/**
 * Apply one guest reply. `input` is the structured RSVP (from the AI extractor or the rule-based
 * fallback). Invalid structured input is NOT dropped: it is treated as an unclear reply and the
 * error is stored on the audit trail.
 */
export function applyReply(
  state: EngineState, ref: GuestRef, input: unknown, at: number,
): { state: EngineState; outcome: ReplyOutcome } {
  const s = clone(state);
  const reject = (message: string, guest_id?: string) => {
    note(s, at, "REPLY_REJECTED", message, guest_id);
    return { state: s, outcome: { ok: false, kind: "REJECTED" as const, message, guest_id } };
  };

  const g = findGuest(s, ref);
  if (!g) return reject("Reply from an unknown guest was ignored.");
  if (s.startedAt === null) return reject("RSVP campaign has not started.", g.guest_id);
  const norm = normalizeRsvp(input);
  const inputError = norm.ok ? undefined : norm.error;
  const rsvp: RsvpInput = norm.ok ? norm.value : { attendance: "UNCLEAR" };

  if (s.closed || (s.closesAt !== null && at >= s.closesAt)) {
    // After the deadline nothing changes the headcount, but a request to be left alone is ALWAYS honoured.
    if (rsvp.attendance === "OPT_OUT") {
      g.replies.push({ at, input: rsvp, inputError });
      if (!g.optedOut) {
        g.optedOut = true;
        note(s, at, "OPT_OUT", `${g.name} asked not to be contacted again (after the window closed; final allocation unchanged).`, g.guest_id);
      }
      return { state: s, outcome: { ok: true, kind: "OPT_OUT", message: `${g.name} opted out after the deadline. No further contact; the final allocation is unchanged.`, guest_id: g.guest_id } };
    }
    return reject(`${g.name}'s reply arrived after the RSVP window closed and was not counted.`, g.guest_id);
  }
  if (g.optedOut) return reject(`${g.name} opted out; further messages are ignored.`, g.guest_id);
  g.replies.push({ at, input: rsvp, inputError });

  const resolveClarification = () => {
    if (g.clarification === "NEEDED" || g.clarification === "REQUESTED") g.clarification = "RESOLVED";
  };
  let outcome: ReplyOutcome;

  switch (rsvp.attendance) {
    case "OPT_OUT": {
      g.optedOut = true;
      g.decision = "NO";
      g.resolution = "OPTED_OUT";
      g.plusOnes = 0; g.plusOnesSpecified = false; g.dietary = []; g.plusOneDietary = [];
      g.replySeq = null;
      g.unclear = false;
      resolveClarification();
      note(s, at, "OPT_OUT", `${g.name} asked not to be contacted again.`, g.guest_id);
      outcome = { ok: true, kind: "OPT_OUT", message: `${g.name} opted out. They will not be contacted again and hold no seats.`, guest_id: g.guest_id };
      break;
    }
    case "NO": {
      g.decision = "NO";
      g.resolution = "DECLINED";
      g.plusOnes = 0; g.plusOnesSpecified = false; g.dietary = []; g.plusOneDietary = [];
      g.replySeq = null;
      g.unclear = false;
      resolveClarification();
      outcome = { ok: true, kind: "DECISION", message: `${g.name} declined.`, guest_id: g.guest_id };
      break;
    }
    case "YES": {
      if (g.decision !== "YES") { g.replySeq = ++s.seq; g.repliedAt = at; } // keep original position on updates
      g.decision = "YES";
      g.resolution = null;
      g.unclear = false;
      g.plusOnes = rsvp.plus_ones ?? 0;
      g.plusOnesSpecified = rsvp.plus_ones !== null && rsvp.plus_ones !== undefined;
      g.dietary = [...(rsvp.dietary ?? [])];
      g.plusOneDietary = [...(rsvp.plus_one_dietary ?? [])];
      resolveClarification();
      outcome = {
        ok: true, kind: "DECISION", guest_id: g.guest_id,
        message: `${g.name} is coming with ${g.plusOnes} plus-one(s)${g.plusOnesSpecified ? "" : " (not stated; counted as 0)"}.`,
      };
      break;
    }
    default: {
      // MAYBE / UNCLEAR
      if (g.decision !== "NONE") {
        note(s, at, "AMBIGUOUS_IGNORED", `${g.name} sent an unclear follow-up; previous answer kept.`, g.guest_id);
        outcome = { ok: true, kind: "AMBIGUOUS_IGNORED", message: `Unclear follow-up from ${g.name}; their earlier answer stands.`, guest_id: g.guest_id };
      } else if (g.clarification === "REQUESTED") {
        g.decision = "NO";
        g.resolution = "UNCLEAR_AFTER_CLARIFICATION";
        g.unclear = true; // counted as not attending, but the host can see it was unclear, not a real "no"
        note(s, at, "UNCLEAR_AFTER_CLARIFICATION", `${g.name} is still unclear after one clarification; counted as not attending.`, g.guest_id);
        outcome = { ok: true, kind: "DECLINED_UNCLEAR", message: `${g.name} is still unclear after clarification, so is counted as not attending.`, guest_id: g.guest_id };
      } else {
        g.clarification = "NEEDED"; // stays NEEDED if another unclear reply lands before the email goes out
        for (const a of rsvp.unclear_about?.length ? rsvp.unclear_about : (["attendance"] as const))
          if (!g.clarificationAbout.includes(a)) g.clarificationAbout.push(a);
        note(s, at, "CLARIFICATION_NEEDED", `${g.name}'s reply is unclear${inputError ? ` (${inputError})` : ""}; one clarification email is needed.`, g.guest_id);
        outcome = { ok: true, kind: "CLARIFICATION_NEEDED", message: `${g.name}'s reply is unclear. One clarification email is needed.`, guest_id: g.guest_id };
      }
    }
  }

  if (outcome.kind !== "AMBIGUOUS_IGNORED" && outcome.kind !== "CLARIFICATION_NEEDED")
    note(s, at, "REPLY_ACCEPTED", outcome.message, g.guest_id);
  recompute(s, at);
  return { state: s, outcome };
}

// ----------------------------------------------------------------- close ---
/**
 * Close the RSVP window. Allowed at/after closesAt (or earlier with force, e.g. host override).
 *  - Guests with no reply become NO_REPLY.
 *  - Guests who were unclear and never clarified count as not attending (DECLINED, UNCLEAR_UNRESOLVED).
 *  - A VIP with no valid response (silent OR still unclear) is NOT counted and is recorded as an escalation.
 */
export function closeWindow(
  state: EngineState, at: number, opts: { force?: boolean } = {},
): { state: EngineState; ok: boolean; message: string } {
  if (state.closed) return { state, ok: true, message: "Window already closed." };
  if (state.startedAt === null) return { state, ok: false, message: "Campaign has not started." };
  if (!opts.force && state.closesAt !== null && at < state.closesAt)
    return { state, ok: false, message: "The RSVP window has not reached its deadline yet." };

  const s = clone(state);
  s.closed = true;
  s.closedAt = at;
  for (const g of s.guests) {
    if (g.decision === "NONE" && (g.clarification === "NEEDED" || g.clarification === "REQUESTED")) {
      g.decision = "NO";
      g.resolution = "UNCLEAR_UNRESOLVED";
      g.unclear = true;
      note(s, at, "UNCLEAR_AFTER_CLARIFICATION", `${g.name} never gave a clear answer; counted as not attending.`, g.guest_id);
    } else if (g.decision === "NONE") {
      g.resolution = "NO_REPLY";
    }
  }
  recompute(s, at);
  s.finalizedAt = at; // allocation frozen in the same step: from here on only opt-outs are honoured, nothing changes seats
  note(s, at, "WINDOW_CLOSED", "RSVP window closed.");
  note(s, at, "FINALIZED", `Final allocation frozen: ${s.guests.reduce((n, g) => n + g.seats, 0)} of ${s.config.venue_capacity} seats.`);
  // A VIP with no VALID response at the deadline (silent, or still unclear) is not counted and the host must be told.
  for (const g of s.guests) {
    if (!g.vip || g.optedOut) continue;
    if (g.status === "NO_REPLY" || g.unclear) {
      const reason = g.status === "NO_REPLY" ? "VIP_NO_REPLY" : "VIP_UNCLEAR";
      s.escalations.push({ guest_id: g.guest_id, name: g.name, reason, at, notified: false });
      note(s, at, "ESCALATION", `VIP ${g.name} ${reason === "VIP_NO_REPLY" ? "did not reply" : "never gave a clear answer"}: not counted in the headcount; host must be told.`, g.guest_id);
    }
  }
  return { state: s, ok: true, message: "RSVP window closed." };
}

// --------------------------------------------------------------- summary ---
export function summarize(s: EngineState): EngineSummary {
  const counts: Record<RsvpStatus, number> = { PENDING: 0, ATTENDING: 0, DECLINED: 0, WAITLISTED: 0, NO_REPLY: 0 };
  const dietary: Record<string, number> = {};
  let seatsUsed = 0, plusOnesAttending = 0, attendingParties = 0, waitlistedSeatsWanted = 0;
  for (const g of s.guests) {
    counts[g.status] += 1;
    if (g.status === "ATTENDING") {
      attendingParties += 1;
      seatsUsed += g.seats;
      plusOnesAttending += g.plusOnes;
      // only people who will actually be fed count towards dietary totals
      for (const d of new Set(g.dietary)) dietary[d] = (dietary[d] ?? 0) + 1;
      for (const d of g.plusOneDietary) dietary[d] = (dietary[d] ?? 0) + 1;
    }
    if (g.status === "WAITLISTED") waitlistedSeatsWanted += 1 + g.plusOnes;
  }
  return {
    capacity: s.config.venue_capacity,
    seatsUsed,
    seatsRemaining: s.config.venue_capacity - seatsUsed,
    counts,
    attendingParties,
    plusOnesAttending,
    waitlistedParties: counts.WAITLISTED,
    waitlistedSeatsWanted,
    optedOut: s.guests.filter((g) => g.optedOut).length,
    unclearCount: s.guests.filter((g) => g.unclear).length,
    clarificationPending: s.guests.filter((g) => g.status === "PENDING" && (g.clarification === "NEEDED" || g.clarification === "REQUESTED")).length,
    plusOnesUnspecified: s.guests.filter((g) => g.status === "ATTENDING" && !g.plusOnesSpecified).length,
    dietary,
    vipNoReply: s.guests.filter((g) => g.vip && g.status === "NO_REPLY").map((g) => g.guest_id),
    vipUnclear: s.guests.filter((g) => g.vip && g.unclear).map((g) => g.guest_id),
  };
}

/** Data for the host's final report. The email itself is formatted in live/templates.ts. */
export function finalReport(s: EngineState): FinalReport {
  const sum = summarize(s);
  const who = (g: GuestRecord) => ({ guest_id: g.guest_id, name: g.name, vip: g.vip });
  return {
    lines: s.guests.map((g) => ({ guest_id: g.guest_id, status: g.status, seats: g.seats, unclear: g.unclear })),
    totalHeadcount: sum.seatsUsed,
    capacity: sum.capacity,
    seatsRemaining: sum.seatsRemaining,
    dietary: sum.dietary,
    escalations: s.escalations,
    waitlisted: s.guests.filter((g) => g.status === "WAITLISTED").map((g) => ({ ...who(g), partySize: 1 + g.plusOnes })),
    unclear: s.guests.filter((g) => g.unclear).map(who),
    noReply: s.guests.filter((g) => g.status === "NO_REPLY").map(who),
    optedOut: s.guests.filter((g) => g.optedOut).map((g) => ({ guest_id: g.guest_id, name: g.name })),
    plusOnesUnspecified: s.guests.filter((g) => g.status === "ATTENDING" && !g.plusOnesSpecified).map((g) => g.guest_id),
    undeliverable: s.guests
      .filter((g) => g.initialSentAt === null || (s.sendFailures?.[`${g.guest_id}:INITIAL`] ?? 0) >= MAX_SEND_FAILURES)
      .map((g) => ({ guest_id: g.guest_id, name: g.name })),
  };
}

/** "G001 | ATTENDING | 2" — the exact per-guest line format from the brief. */
export const formatLine = (l: { guest_id: string; status: RsvpStatus; seats: number }) => `${l.guest_id} | ${l.status} | ${l.seats}`;
