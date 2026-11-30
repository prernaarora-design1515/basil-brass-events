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

const AUTO_SUBJECT = /^(automatic reply|auto(matic)?[\s-]?reply|autoreply|out of office|ooo\b|undeliverable|delivery status notification|mail delivery (failed|subsystem)|returned mail)/i;
const AUTO_SENDER = /(mailer-daemon|postmaster|no-?reply|donotreply)@/i;

export type ReplyExtraction =
  | { kind: "text"; text: string }
  | { kind: "auto_reply"; reason: string }
  | { kind: "empty" };

/** Decide whether an inbound message is a human reply, and extract just their words. */
export function extractReplyText(args: { email: InboundEmail; subject: string; from: string }): ReplyExtraction {
  const { email, subject, from } = args;
  const h = email.headers;
  if (h["auto-submitted"] && h["auto-submitted"].toLowerCase() !== "no") return { kind: "auto_reply", reason: "Auto-Submitted header" };
  if (h["x-autoreply"] || h["x-autorespond"]) return { kind: "auto_reply", reason: "auto-responder header" };
  if (/^(bulk|auto_reply|junk)$/i.test(h["precedence"] ?? "")) return { kind: "auto_reply", reason: "Precedence header" };
  if (AUTO_SUBJECT.test(subject.trim())) return { kind: "auto_reply", reason: "automatic-reply subject" };
  if (AUTO_SENDER.test(from)) return { kind: "auto_reply", reason: "system sender" };

  const source = email.text && email.text.trim() ? email.text : email.html ? htmlToText(email.html) : "";
  const text = stripQuoted(source).slice(0, MAX_CHARS).trim();
  return text ? { kind: "text", text } : { kind: "empty" };
}
