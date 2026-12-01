export type OutboundEmail = {
  to: string;
  subject: string;
  text: string;
  html?: string;
  replyTo?: string;
  /** Extra headers, e.g. `Auto-Submitted: auto-generated` on emails that must never be auto-answered. */
  headers?: Record<string, string>;
  idempotencyKey: string;
};

export type SendResult =
  | { ok: true; id: string; duplicate?: boolean }
  | { ok: false; error: string; kind: "rate_limited" | "retry_later" | "rejected" | "fatal"; retryAfterSec?: number };

/** Anything that can send an email. Production = ResendSender; tests inject a fake. */
export interface EmailSender {
  send(email: OutboundEmail): Promise<SendResult>;
}

type FetchLike = typeof fetch;

export class ResendSender implements EmailSender {
  constructor(private opts: { apiKey: string; from: string; fetchImpl?: FetchLike; timeoutMs?: number }) {}

  async send(email: OutboundEmail): Promise<SendResult> {
    const f = this.opts.fetchImpl ?? fetch;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.opts.timeoutMs ?? 15_000);
    try {
      const res = await f("https://api.resend.com/emails", {
        method: "POST",
        signal: ctrl.signal,
        headers: {
          Authorization: `Bearer ${this.opts.apiKey}`,
          "Content-Type": "application/json",
          "Idempotency-Key": email.idempotencyKey,
          "User-Agent": "basil-brass-events/0.4",
        },
        body: JSON.stringify({
          from: this.opts.from,
          to: [email.to],
          subject: email.subject,
          text: email.text,
          html: email.html,
          reply_to: email.replyTo,
          ...(email.headers && Object.keys(email.headers).length ? { headers: email.headers } : {}),
        }),
      });
      const raw = await res.text();
      let body: { id?: string; name?: string; message?: string } = {};
      try { body = JSON.parse(raw); } catch { /* non-JSON error body */ }

      if (res.ok && body.id) return { ok: true, id: body.id };
      const msg = `Resend ${res.status}${body.name ? ` ${body.name}` : ""}: ${(body.message ?? raw).slice(0, 200)}`;
      if (res.status === 429) {
        const ra = Number(res.headers.get("retry-after"));
        return { ok: false, kind: "rate_limited", error: msg, retryAfterSec: Number.isFinite(ra) && ra > 0 ? ra : undefined };
      }
      if (res.status === 401 || res.status === 403) return { ok: false, kind: "fatal", error: `${msg} (check RESEND_API_KEY and that EMAIL_FROM's domain is verified)` };
      if (res.status === 409) {
        // same key + different payload => the first request already went out; do not send again
        if (body.name === "invalid_idempotent_request") return { ok: true, id: "already-sent", duplicate: true };
        return { ok: false, kind: "retry_later", error: msg }; // concurrent_idempotent_requests
      }
      if (res.status >= 500) return { ok: false, kind: "retry_later", error: msg };
      return { ok: false, kind: "rejected", error: msg }; // 400/422: bad address, unverified domain, etc.
    } catch (e) {
      const aborted = e instanceof Error && e.name === "AbortError";
      return { ok: false, kind: "retry_later", error: aborted ? "Resend request timed out" : `Network error: ${e instanceof Error ? e.message : String(e)}` };
    } finally {
      clearTimeout(timer);
    }
  }
}

// ------------------------------------------------------------- Gmail SMTP ---
/** The one method of a nodemailer transport that we use (tests inject a fake). */
export interface MailTransport {
  sendMail(m: {
    from: string; to: string; subject: string; text: string; html?: string; replyTo?: string;
    headers?: Record<string, string>; messageId?: string;
  }): Promise<{ messageId?: string }>;
}

/** Optional sender: Gmail over SMTP with an app password. Used only when EMAIL_PROVIDER=gmail. */
export class GmailSender implements EmailSender {
  constructor(private opts: { user: string; transport: MailTransport; displayName?: string; secrets?: string[] }) {}

  /** Gmail always rewrites the From address to the authenticated account, so we send as that account. */
  get from() {
    const name = (this.opts.displayName ?? "Basil & Brass Events").replace(/["<>\r\n]/g, "");
    return `"${name}" <${this.opts.user}>`;
  }

  async send(email: OutboundEmail): Promise<SendResult> {
    try {
      const info = await this.opts.transport.sendMail({
        from: this.from,
        to: email.to,
        subject: email.subject,
        text: email.text,
        html: email.html,
        replyTo: email.replyTo,
        headers: email.headers,
        // deterministic id: the same logical email always carries the same Message-ID, which makes duplicates traceable
        messageId: `<${email.idempotencyKey.replace(/[^A-Za-z0-9._-]/g, ".")}@basil-brass.invalid>`,
      });
      return { ok: true, id: info.messageId ?? "gmail-smtp" };
    } catch (e) {
      const r = mapSmtpError(e);
      if (r.ok) return r;
      return { ...r, error: (this.opts.secrets ?? []).reduce((t, x) => (x.length >= 4 ? t.split(x).join("[redacted]") : t), r.error) };
    }
  }
}

/** Translate an SMTP/nodemailer error into our four outcomes. Never includes credentials. */
export function mapSmtpError(e: unknown): SendResult {
  const err = e as { code?: string; responseCode?: number; response?: string; message?: string };
  const text = `${err?.response ?? err?.message ?? String(e)}`.replace(/\s+/g, " ").slice(0, 200);
  const rc = err?.responseCode;
  if (err?.code === "EAUTH" || rc === 535 || rc === 534) return { ok: false, kind: "fatal", error: `Gmail rejected the login: ${text} (check GMAIL_USER and GMAIL_APP_PASSWORD)` };
  if (rc === 550 && /5\.4\.5|daily user sending|quota/i.test(text)) return { ok: false, kind: "rate_limited", error: `Gmail daily sending limit reached: ${text}`, retryAfterSec: 3600 };
  if (rc === 421 || rc === 450 || rc === 451 || rc === 452 || (rc !== undefined && rc >= 400 && rc < 500)) return { ok: false, kind: "retry_later", error: `Gmail temporary failure ${rc}: ${text}` };
  if (rc !== undefined && rc >= 500) return { ok: false, kind: "rejected", error: `Gmail refused the message (${rc}): ${text}` };
  if (err?.code === "EENVELOPE") return { ok: false, kind: "rejected", error: `Invalid recipient: ${text}` };
  return { ok: false, kind: "retry_later", error: `Gmail network error${err?.code ? ` (${err.code})` : ""}: ${text}` };
}
