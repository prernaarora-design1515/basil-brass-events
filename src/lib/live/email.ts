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
