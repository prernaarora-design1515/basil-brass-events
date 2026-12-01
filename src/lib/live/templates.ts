import { formatLine } from "../engine/engine";
import type { EngineConfig, Escalation, FinalReport, GuestRecord } from "../engine/types";

export type Email = { subject: string; text: string; html: string };

/** Header-safe single line. Subjects always start with the event id, e.g. "[EV-01] ...". */
export const safeLine = (s: string, max = 200) => s.replace(/[\r\n\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
export const subjectFor = (event_id: string, rest: string) => `[${safeLine(event_id, 40)}] ${safeLine(rest, 150)}`;

export const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

const OPT_OUT_LINE = "If you would rather not hear from us again, just reply STOP and we won't email you again.";

function wrap(paragraphs: string[], list?: string[]): { text: string; html: string } {
  const text = [
    ...paragraphs.slice(0, 1),
    ...(list ? ["", ...list.map((l, i) => `${i + 1}. ${l}`), ""] : [""]),
    ...paragraphs.slice(1),
  ].join("\n");
  const html =
    `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#1c1917">` +
    `<p>${escapeHtml(paragraphs[0])}</p>` +
    (list ? `<ol>${list.map((l) => `<li>${escapeHtml(l)}</li>`).join("")}</ol>` : "") +
    paragraphs.slice(1).map((p) => `<p>${escapeHtml(p)}</p>`).join("") +
    `</div>`;
  return { text, html };
}

const QUESTIONS = [
  "Will you be able to attend?",
  "Will you be bringing anyone with you? If so, how many people?",
  "Do you or anyone coming with you have dietary requirements?",
];

export function invitationEmail(cfg: EngineConfig, g: GuestRecord): Email {
  const { text, html } = wrap(
    [
      `Hello ${safeLine(g.name, 80)}, you are invited to ${safeLine(cfg.event_name, 120)}.`,
      `Just reply to this email in your own words. Please reply within ${cfg.rsvp_window_minutes} minutes of receiving this, as seating is limited.`,
      OPT_OUT_LINE,
      "Basil & Brass Events",
    ],
    QUESTIONS,
  );
  return { subject: subjectFor(cfg.event_id, `You're invited: ${cfg.event_name}`), text, html };
}

export function reminderEmail(cfg: EngineConfig, g: GuestRecord, n: number): Email {
  const { text, html } = wrap(
    [
      `Hello ${safeLine(g.name, 80)}, a quick reminder: we have not yet heard whether you can join us for ${safeLine(cfg.event_name, 120)}.`,
      n >= 2 ? "This is our last reminder. Please reply as soon as you can so we can plan seating and catering." : "Please reply as soon as you can so we can plan seating and catering.",
      OPT_OUT_LINE,
      "Basil & Brass Events",
    ],
    QUESTIONS,
  );
  return { subject: subjectFor(cfg.event_id, `Reminder: ${cfg.event_name}`), text, html };
}

export function clarificationEmail(cfg: EngineConfig, g: GuestRecord): Email {
  const about: string[] = g.clarificationAbout.length ? g.clarificationAbout : ["attendance"];
  const qs: string[] = [];
  if (about.includes("attendance")) qs.push("Will you be able to attend? (a plain yes or no is perfect)");
  if (about.includes("plus_ones")) qs.push("Exactly how many people will you bring with you, not counting yourself? (0 is fine)");
  const { text, html } = wrap(
    [
      `Hello ${safeLine(g.name, 80)}, thanks for your reply about ${safeLine(cfg.event_name, 120)}. We were not quite sure we understood it, and we want to get it right.`,
      "This is the only follow-up question we will send. If we cannot tell from your next reply, we will have to note you as not attending.",
      OPT_OUT_LINE,
      "Basil & Brass Events",
    ],
    qs,
  );
  return { subject: subjectFor(cfg.event_id, `A quick question about your RSVP`), text, html };
}

// ------------------------------------------------------------------ M4 ------
// Post-deadline emails. None of them invites a reply: the guest and host emails say so, and the service marks
// them "Auto-Submitted: auto-generated" so other automatic responders do not answer them.

const STYLE = "font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#1c1917";

/** Plain paragraphs separated by blank lines, with an HTML twin. */
function compose(paragraphs: string[]): { text: string; html: string } {
  return {
    text: paragraphs.join("\n\n"),
    html: `<div style="${STYLE}">${paragraphs.map((p) => `<p>${escapeHtml(p).replace(/\n/g, "<br>")}</p>`).join("")}</div>`,
  };
}

const people = (n: number) => `${n} ${n === 1 ? "person" : "people"}`;
const guestsWord = (n: number) => `${n} ${n === 1 ? "guest" : "guests"}`;

/** To a seated guest, sent only after the allocation is final. */
export function confirmationEmail(cfg: EngineConfig, g: GuestRecord): Email {
  const party = 1 + g.plusOnes;
  const diet = [...new Set([...g.dietary, ...g.plusOneDietary])];
  const { text, html } = compose([
    `Hello ${safeLine(g.name, 80)}, good news: your seat for ${safeLine(cfg.event_name, 120)} is confirmed.`,
    g.plusOnes > 0
      ? `Seats reserved: ${party} (you and ${guestsWord(g.plusOnes)}).`
      : `Seats reserved: 1 (just you).`,
    ...(diet.length ? [`Dietary requirements we have noted: ${diet.map((d) => safeLine(d, 60)).join(", ")}.`] : []),
    "Seating is now final and no reply is needed. If your plans change, please let the host know directly.",
    "Basil & Brass Events",
  ]);
  return { subject: subjectFor(cfg.event_id, `Your seat is confirmed: ${cfg.event_name}`), text, html };
}

/** To a guest the venue could not fit. Says plainly that they have NO seat. */
export function waitlistEmail(cfg: EngineConfig, g: GuestRecord): Email {
  const party = 1 + g.plusOnes;
  const { text, html } = compose([
    `Hello ${safeLine(g.name, 80)}, thank you for replying about ${safeLine(cfg.event_name, 120)}.`,
    `Unfortunately there were not enough seats left for ${g.plusOnes > 0 ? `you and your ${guestsWord(g.plusOnes)} (${people(party)} in all)` : "you"}. You are on the WAITLIST, which means you do not have a seat.`,
    "Seating is now final. Please do not plan to attend unless the host contacts you directly. No reply is needed, and we are sorry we could not fit you in.",
    "Basil & Brass Events",
  ]);
  return { subject: subjectFor(cfg.event_id, `You are on the waitlist: ${cfg.event_name}`), text, html };
}

/** Extra facts the service knows but the engine does not. */
export type ReportExtras = {
  /** Guests whose reply reached us before the deadline but could not be processed in time (e.g. AI unavailable). */
  unprocessedOnTime?: string[];
};

/**
 * The one "Final headcount" email to the host. The guest lines are EXACTLY `G001 | ATTENDING | 2`, one per guest,
 * in Excel order. Everything else (total, dietary, notes) comes below them and never looks like a guest line.
 */
export function finalHeadcountEmail(cfg: EngineConfig, r: FinalReport, extras: ReportExtras = {}): Email {
  const lines = r.lines.map((l) => formatLine({ ...l, guest_id: safeLine(l.guest_id, 40) }));
  const dietary = Object.entries(r.dietary).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const nm = (g: { guest_id: string; name: string; vip?: boolean }) => `${safeLine(g.guest_id, 40)} ${safeLine(g.name, 80)}${g.vip ? " (VIP)" : ""}`;

  const notes: string[] = [];
  if (r.escalations.length)
    notes.push(`VIPs the host needs to decide on (not counted; each has its own ESCALATION email): ${r.escalations.map((e) => `${safeLine(e.guest_id, 40)} ${safeLine(e.name, 80)}`).join(", ")}.`);
  if (r.waitlisted.length)
    notes.push(`Waitlisted because there were not enough seats (they are told they have no seat): ${r.waitlisted.map((w) => `${nm(w)}, party of ${w.partySize}`).join("; ")}.`);
  if (r.unclear.length)
    notes.push(`Counted as NOT attending because their reply stayed unclear after one clarification (shown as DECLINED above): ${r.unclear.map(nm).join(", ")}.`);
  if (r.optedOut.length)
    notes.push(`Asked not to be contacted again: ${r.optedOut.map(nm).join(", ")}.`);
  if (r.plusOnesUnspecified.length)
    notes.push(`Seated without saying whether they bring anyone (counted as no plus-ones): ${r.plusOnesUnspecified.map((x) => safeLine(x, 40)).join(", ")}.`);
  if (r.undeliverable.length)
    notes.push(`Invitation never reached these guests (bad or bouncing address): ${r.undeliverable.map(nm).join(", ")}.`);
  if (extras.unprocessedOnTime?.length)
    notes.push(`A reply from these guests arrived before the deadline but could not be processed in time, so it is NOT counted. Please check with them: ${extras.unprocessedOnTime.map((x) => safeLine(x, 40)).join(", ")}.`);
  notes.push("This system only emails guests and you. It has not contacted the caterer; passing this headcount on is up to you.");

  const header = `Final headcount for ${safeLine(cfg.event_name, 120)} (${safeLine(cfg.event_id, 40)}). The RSVP window has closed and seating is final.`;
  const total = `Total headcount including plus-ones: ${r.totalHeadcount} (venue capacity ${r.capacity}, ${r.seatsRemaining} seat${r.seatsRemaining === 1 ? "" : "s"} free).`;
  const dietHead = "Dietary requirements (people who are seated):";
  const dietLines = dietary.length ? dietary.map(([d, n]) => `${safeLine(d, 60)}: ${n}`) : ["None stated"];

  const text = [header, "", lines.join("\n"), "", total, "", dietHead, ...dietLines, "", "Notes:", ...notes.map((n) => `- ${n}`)].join("\n");
  const html =
    `<div style="${STYLE}"><p>${escapeHtml(header)}</p>` +
    `<pre style="font-family:Menlo,Consolas,monospace;font-size:14px;background:#f5f5f4;padding:10px;border-radius:6px">${escapeHtml(lines.join("\n"))}</pre>` +
    `<p><strong>${escapeHtml(total)}</strong></p>` +
    `<p>${escapeHtml(dietHead)}</p><ul>${dietLines.map((d) => `<li>${escapeHtml(d)}</li>`).join("")}</ul>` +
    `<p>Notes:</p><ul>${notes.map((n) => `<li>${escapeHtml(n)}</li>`).join("")}</ul></div>`;
  return { subject: subjectFor(cfg.event_id, "Final headcount"), text, html };
}

/** A separate email per VIP the host must decide on: subject `[EV-01] ESCALATION [G004]`. */
export function escalationEmail(cfg: EngineConfig, e: Escalation, guest: GuestRecord, r: FinalReport): Email {
  const why = e.reason === "VIP_NO_REPLY"
    ? "has not replied, even after the invitation and reminders,"
    : "never gave a clear answer, even after one clarifying email,";
  const { text, html } = compose([
    `VIP ${safeLine(guest.name, 80)} (${safeLine(guest.guest_id, 40)}, ${safeLine(guest.email, 120)}) ${why} and the RSVP window for ${safeLine(cfg.event_name, 120)} has now closed.`,
    `This is your call. They are NOT counted in the headcount and hold no seat. The final headcount is ${r.totalHeadcount} of ${r.capacity} seats, so ${r.seatsRemaining} ${r.seatsRemaining === 1 ? "seat is" : "seats are"} free.`,
    "If you want them there, please contact them directly. This system will not email them again, and it has not contacted the caterer.",
    "Basil & Brass Events",
  ]);
  return { subject: subjectFor(cfg.event_id, `ESCALATION [${safeLine(guest.guest_id, 40)}]`), text, html };
}
