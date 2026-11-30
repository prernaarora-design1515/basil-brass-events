import type { EngineConfig, GuestRecord } from "../engine/types";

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
