import type { InboundEmail } from "./webhook";

const MAX_CHARS = 4000;

const decodeEntities = (s: string) =>
  s.replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&").replace(/&lt;/gi, "<").replace(/&gt;/gi, ">").replace(/&quot;/gi, '"').replace(/&#39;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));

export function htmlToText(html: string): string {
  return decodeEntities(
    html
      .replace(/<(style|script)[\s\S]*?<\/\1>/gi, " ")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|li|tr|h\d|blockquote)>/gi, "\n")
      .replace(/<[^>]+>/g, " "),
  );
}

const QUOTE_START: RegExp[] = [
  /^on .{5,300}wrote:\s*$/i, // Gmail / Apple Mail
  /^-{2,}\s*(original|forwarded) message\s*-{2,}/i,
  /^_{5,}\s*$/, // Outlook separator
  /^(from|sent):\s.+/i, // start of a pasted header block
  /^sent from my /i,
  /^get outlook for /i,
];

/** Keep only what the guest actually wrote: drop quoted history, signatures and the invitation we sent. */
export function stripQuoted(text: string): string {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line.startsWith(">")) continue;
    // "On Mon, 1 Jan 2026 at 10:00, Name <x@y>\nwrote:" split over two lines
    if (/^on .{5,300}$/i.test(line) && /wrote:\s*$/i.test((lines[i + 1] ?? "").trim())) break;
    if (QUOTE_START.some((re) => re.test(line)) && kept.some((k) => k.trim() !== "")) break;
    kept.push(lines[i]);
  }
  return kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

// Never an RSVP: bounce notices and out-of-office text. Ignored outright.
const NOT_AN_RSVP_SUBJECT = /^(automatic reply|auto(matic)?[\s-]?reply|autoreply|out of office|ooo\b|undeliverable|delivery status notification|mail delivery (failed|subsystem)|returned mail)/i;
const SYSTEM_SENDER = /(mailer-daemon|postmaster)@/i;
const NO_REPLY_SENDER = /(no-?reply|donotreply)@/i;

export type ReplyExtraction =
  | { kind: "text"; text: string; /** Set when only a header suggests a machine sent it: apply it only if it is a clear answer. */ automated?: string }
  | { kind: "auto_reply"; reason: string }
  | { kind: "empty" };

/**
 * Decide whether an inbound message is a reply to act on, and extract just the words in it.
 *
 * A guest's reply may legitimately come from an automated workflow (the professor's workflow automates the guests' replies), so a
 * machine-looking header alone must not discard an RSVP. We split the signals in two:
 *  - clearly not an RSVP (bounce, system sender, "Automatic reply"/"Out of office" subject): ignored outright;
 *  - merely machine-flagged (Auto-Submitted, auto-responder or Precedence header, no-reply sender): returned as text
 *    with `automated` set, and the caller applies it only when it is a clear yes / no / stop. A vague one is dropped,
 *    so an out-of-office can neither trigger the one clarification email nor count as an answer.
 * Neither path can cause a reply loop: every email we send is gated by the engine's one-shot rules.
 */
export function extractReplyText(args: { email: InboundEmail; subject: string; from: string }): ReplyExtraction {
  const { email, subject, from } = args;
  const h = email.headers;
  if (NOT_AN_RSVP_SUBJECT.test(subject.trim())) return { kind: "auto_reply", reason: "automatic-reply subject" };
  if (SYSTEM_SENDER.test(from)) return { kind: "auto_reply", reason: "system sender" };

  let automated: string | undefined;
  if (h["auto-submitted"] && h["auto-submitted"].toLowerCase() !== "no") automated = "Auto-Submitted header";
  else if (h["x-autoreply"] || h["x-autorespond"]) automated = "auto-responder header";
  else if (/^(bulk|auto_reply|junk)$/i.test(h["precedence"] ?? "")) automated = "Precedence header";
  else if (NO_REPLY_SENDER.test(from)) automated = "no-reply sender";

  const source = email.text && email.text.trim() ? email.text : email.html ? htmlToText(email.html) : "";
  const text = stripQuoted(source).slice(0, MAX_CHARS).trim();
  return text ? { kind: "text", text, ...(automated ? { automated } : {}) } : { kind: "empty" };
}
