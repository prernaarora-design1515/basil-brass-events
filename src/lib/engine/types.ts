// ---------------------------------------------------------------------------
// RSVP engine types. Everything here is plain JSON-serialisable data so the
// state can later be persisted (M3) without changes. Times are epoch ms.
// ---------------------------------------------------------------------------

export type RsvpStatus = "PENDING" | "ATTENDING" | "DECLINED" | "WAITLISTED" | "NO_REPLY";

/** What a guest's reply means, after parsing (by AI in a later milestone, or by the rule-based fallback). */
export type Attendance = "YES" | "NO" | "MAYBE" | "UNCLEAR" | "OPT_OUT";

/** The structured RSVP record every reply must be reduced to. */
export type RsvpInput = {
  attendance: Attendance;
  /** People the guest brings. null/undefined = guest did not say (counted as 0 and flagged). */
  plus_ones?: number | null;
  /** Dietary requirements of the guest. */
  dietary?: string[] | null;
  /** Dietary requirements of the plus-ones, if stated. */
  plus_one_dietary?: string[] | null;
  raw_text?: string;
  /** For unclear replies: what the clarification email should ask about. */
  unclear_about?: ("attendance" | "plus_ones")[];
};

export type ClarificationState = "NONE" | "NEEDED" | "REQUESTED" | "RESOLVED";
export type Decision = "NONE" | "YES" | "NO";
export type Resolution =
  | "DECLINED"
  | "OPTED_OUT"
  | "UNCLEAR_AFTER_CLARIFICATION"
  | "UNCLEAR_UNRESOLVED"
  | "NO_REPLY";

export type EmailKind = "INITIAL" | "REMINDER" | "CLARIFICATION" | "WAITLIST_NOTICE" | "CONFIRMATION";

/** Emails that go to the host (never to a guest, never to the caterer). Only possible once allocation is final. */
export type HostEmailKind = "FINAL_REPORT" | "ESCALATION";
export type HostAction = { kind: HostEmailKind; /** set for ESCALATION: the VIP concerned */ guest_id?: string };

export type GuestRecord = {
  guest_id: string;
  name: string;
  email: string;
  vip: boolean;
  /** Derived. Never set directly: always recomputed from decision + allocation. */
  status: RsvpStatus;
  /** Latest decisive answer. NONE until the guest gives one. */
  decision: Decision;
  resolution: Resolution | null;
  plusOnes: number;
  plusOnesSpecified: boolean;
  dietary: string[];
  plusOneDietary: string[];
  /** Seats held: 1 + plusOnes when ATTENDING, otherwise 0. */
  seats: number;
  clarification: ClarificationState;
  /** What the (single) clarification email should ask about. */
  clarificationAbout: ("attendance" | "plus_ones")[];
  /** True when the guest was counted as not attending because their reply never became clear. Kept for the host. */
  unclear: boolean;
  optedOut: boolean;
  /** Order in which this guest's current YES arrived (lower = earlier). null if not a YES. */
  replySeq: number | null;
  repliedAt: number | null;
  initialSentAt: number | null;
  remindersSent: number;
  lastReminderAt: number | null;
  clarificationSentAt: number | null;
  waitlistNoticeSentAt: number | null;
  confirmationSentAt: number | null;
  /** Audit trail of everything the guest said, as parsed. */
  replies: { at: number; input: RsvpInput; inputError?: string }[];
};

export type LogType =
  | "CAMPAIGN_STARTED"
  | "EMAIL_RECORDED"
  | "CONTACT_BLOCKED"
  | "REPLY_ACCEPTED"
  | "REPLY_REJECTED"
  | "CLARIFICATION_NEEDED"
  | "UNCLEAR_AFTER_CLARIFICATION"
  | "AMBIGUOUS_IGNORED"
  | "OPT_OUT"
  | "PROMOTED"
  | "BUMPED"
  | "WINDOW_CLOSED"
  | "FINALIZED"
  | "ESCALATION"
  | "SEND_FAILED"
  | "NOTE";

export type LogEntry = { at: number; type: LogType; guest_id?: string; detail: string };

export type Escalation = {
  guest_id: string;
  name: string;
  reason: "VIP_NO_REPLY" | "VIP_UNCLEAR";
  at: number;
  /** True once the ESCALATION email to the host has actually been sent. */
  notified: boolean;
  notifiedAt?: number | null;
};

export type EngineConfig = {
  event_id: string;
  event_name: string;
  venue_capacity: number;
  host_email: string;
  reminder_gap_minutes: number;
  rsvp_window_minutes: number;
  max_reminders: number; // fixed at 2 by the brief
};

export type EngineState = {
  config: EngineConfig;
  guests: GuestRecord[];
  startedAt: number | null; // time the first email goes out; the window runs from here
  closesAt: number | null;
  closed: boolean;
  closedAt: number | null;
  /**
   * Set at the moment the window closes, in the same step that settles every guest's status and seats.
   * Confirmations, waitlist notices and the host report are only possible once this is set, so nobody is
   * ever told their seat status before the allocation is final. Older stored states may lack it (see isFinal).
   */
  finalizedAt?: number | null;
  /** When the single "Final headcount" email was sent to the host. */
  hostReportSentAt?: number | null;
  seq: number;
  /** "<guest_id>:<kind>" -> failed send attempts. After MAX_SEND_FAILURES the engine stops offering that action. */
  sendFailures: Record<string, number>;
  /** Inbound message ids already applied (newest last, capped): makes webhook redelivery exactly-once. */
  processedMessageIds?: string[];
  escalations: Escalation[];
  log: LogEntry[];
};

export type GuestRef = { guest_id?: string; email?: string };

export type ReplyOutcome = {
  ok: boolean;
  kind:
    | "REJECTED"
    | "DECISION"
    | "CLARIFICATION_NEEDED"
    | "DECLINED_UNCLEAR"
    | "OPT_OUT"
    | "AMBIGUOUS_IGNORED";
  message: string;
  guest_id?: string;
};

export type DueAction = { guest_id: string; kind: EmailKind };

/** Everything the host's "Final headcount" email is made of. Pure data; formatting lives in live/templates.ts. */
export type FinalReport = {
  /** One per guest, in the order of the Excel sheet. `unclear` marks a "not attending" that was never a real "no". */
  lines: { guest_id: string; status: RsvpStatus; seats: number; unclear: boolean }[];
  /** Seats held by ATTENDING parties: guests plus their plus-ones. */
  totalHeadcount: number;
  capacity: number;
  seatsRemaining: number;
  /** Dietary requirement -> number of seated people. Only people who will actually be fed. */
  dietary: Record<string, number>;
  escalations: Escalation[];
  waitlisted: { guest_id: string; name: string; vip: boolean; partySize: number }[];
  unclear: { guest_id: string; name: string; vip: boolean }[];
  noReply: { guest_id: string; name: string; vip: boolean }[];
  optedOut: { guest_id: string; name: string }[];
  /** Seated guests who never said whether they bring anyone (counted as 0 plus-ones). */
  plusOnesUnspecified: string[];
  /** Guests whose invitation could not be delivered (bounced or failed repeatedly). */
  undeliverable: { guest_id: string; name: string }[];
};

export type EngineSummary = {
  capacity: number;
  seatsUsed: number;
  seatsRemaining: number;
  counts: Record<RsvpStatus, number>;
  attendingParties: number;
  plusOnesAttending: number;
  waitlistedParties: number;
  waitlistedSeatsWanted: number;
  optedOut: number;
  clarificationPending: number;
  unclearCount: number;
  plusOnesUnspecified: number;
  dietary: Record<string, number>;
  vipNoReply: string[];
  vipUnclear: string[];
};
