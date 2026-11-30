import { createHmac, timingSafeEqual } from "node:crypto";

// ------------------------------------------------------------------ Svix ----
// Resend signs webhooks with Svix: HMAC-SHA256 over `${svix-id}.${svix-timestamp}.${rawBody}`,
// key = base64-decoded part of the secret after "whsec_"; header holds space-separated "v1,<base64>" values.
export type VerifyResult = { ok: true } | { ok: false; reason: string };

export function verifySvixSignature(args: {
  secret: string;
  id: string | null;
  timestamp: string | null;
  signature: string | null;
  rawBody: string;
  nowSec?: number;
  toleranceSec?: number;
}): VerifyResult {
  const { secret, id, timestamp, signature, rawBody } = args;
  if (!id || !timestamp || !signature) return { ok: false, reason: "missing svix headers" };
  const ts = Number(timestamp);
  if (!Number.isFinite(ts)) return { ok: false, reason: "bad timestamp" };
  const now = args.nowSec ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - ts) > (args.toleranceSec ?? 300)) return { ok: false, reason: "timestamp outside tolerance (possible replay)" };

  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  if (key.length === 0) return { ok: false, reason: "webhook secret is not valid base64" };
  const expected = createHmac("sha256", key).update(`${id}.${timestamp}.${rawBody}`).digest();

  for (const part of signature.split(" ")) {
    const [ver, sig] = part.split(",");
    if (ver !== "v1" || !sig) continue;
    let got: Buffer;
    try { got = Buffer.from(sig, "base64"); } catch { continue; }
    if (got.length === expected.length && timingSafeEqual(got, expected)) return { ok: true };
  }
  return { ok: false, reason: "signature mismatch" };
}

// ---------------------------------------------------------------- events ----
export type ResendEvent =
  | { kind: "received"; emailId: string; from: string; to: string[]; subject: string; messageId?: string }
  | { kind: "bounced" | "complained"; emailId?: string; to: string[]; subject: string }
  | { kind: "ignored"; type: string };

const arr = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/** Pull an address out of `Name <a@b.com>` or a bare address. */
export function bareEmail(s: string): string {
  const m = s.match(/<([^>]+)>/);
  return (m ? m[1] : s).trim().toLowerCase();
}

export function parseResendEvent(json: unknown): ResendEvent | { kind: "invalid"; reason: string } {
  if (typeof json !== "object" || json === null) return { kind: "invalid", reason: "payload is not an object" };
  const o = json as { type?: unknown; data?: unknown };
  if (typeof o.type !== "string" || typeof o.data !== "object" || o.data === null) return { kind: "invalid", reason: "missing type/data" };
  const d = o.data as Record<string, unknown>;
  switch (o.type) {
    case "email.received": {
      if (typeof d.email_id !== "string" || typeof d.from !== "string") return { kind: "invalid", reason: "email.received without email_id/from" };
      return {
        kind: "received",
        emailId: d.email_id,
        from: bareEmail(d.from),
        to: arr(d.to).map(bareEmail),
        subject: typeof d.subject === "string" ? d.subject : "",
        messageId: typeof d.message_id === "string" ? d.message_id : undefined,
      };
    }
    case "email.bounced":
    case "email.complained":
      return {
        kind: o.type === "email.bounced" ? "bounced" : "complained",
        emailId: typeof d.email_id === "string" ? d.email_id : undefined,
        to: arr(d.to).map(bareEmail),
        subject: typeof d.subject === "string" ? d.subject : "",
      };
    default:
      return { kind: "ignored", type: o.type };
  }
}

// -------------------------------------------------------- inbound fetching ---
export type InboundEmail = {
  text: string | null;
  html: string | null;
  headers: Record<string, string>;
  authentication: { spf?: string; dkim?: string; dmarc?: string } | null;
};
export type FetchInboundResult = { ok: true; email: InboundEmail } | { ok: false; error: string; retryable: boolean };
export interface InboundFetcher {
  fetch(emailId: string): Promise<FetchInboundResult>;
}

/** The webhook has no body; the body must be fetched with GET /emails/receiving/{id}. */
export class ResendInboundFetcher implements InboundFetcher {
  constructor(private opts: { apiKey: string; fetchImpl?: typeof fetch; timeoutMs?: number }) {}
  async fetch(emailId: string): Promise<FetchInboundResult> {
    const f = this.opts.fetchImpl ?? fetch;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.opts.timeoutMs ?? 15_000);
    try {
      const res = await f(`https://api.resend.com/emails/receiving/${encodeURIComponent(emailId)}`, {
        signal: ctrl.signal,
        headers: { Authorization: `Bearer ${this.opts.apiKey}`, "User-Agent": "basil-brass-events/0.3" },
      });
      if (!res.ok) {
        const retryable = res.status === 429 || res.status >= 500 || res.status === 404; // 404: may not be stored yet
        return { ok: false, retryable, error: `Resend ${res.status} while fetching received email` };
      }
      const j = (await res.json()) as Record<string, unknown>;
      const headers: Record<string, string> = {};
      if (j.headers && typeof j.headers === "object")
        for (const [k, v] of Object.entries(j.headers as Record<string, unknown>)) if (typeof v === "string") headers[k.toLowerCase()] = v;
      const au = j.authentication && typeof j.authentication === "object" ? (j.authentication as Record<string, string>) : null;
      return {
        ok: true,
        email: {
          text: typeof j.text === "string" ? j.text : null,
          html: typeof j.html === "string" ? j.html : null,
          headers,
          authentication: au ? { spf: au.spf, dkim: au.dkim, dmarc: au.dmarc } : null,
        },
      };
    } catch (e) {
      return { ok: false, retryable: true, error: e instanceof Error && e.name === "AbortError" ? "timed out" : `network error: ${e instanceof Error ? e.message : String(e)}` };
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Reject mail that explicitly FAILS sender authentication (someone spoofing a guest to decline or opt them out). */
export function authFailure(a: InboundEmail["authentication"]): string | null {
  if (!a) return null; // older messages carry no results; do not block
  if (a.dmarc === "fail") return "DMARC failed";
  if (a.spf === "fail" && a.dkim === "fail") return "SPF and DKIM both failed";
  return null;
}
