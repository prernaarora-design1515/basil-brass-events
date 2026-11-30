import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { ResendSender } from "../src/lib/live/email";
import { AnthropicClient } from "../src/lib/live/ai";
import { ResendInboundFetcher, authFailure, bareEmail, parseResendEvent, verifySvixSignature } from "../src/lib/live/webhook";
import { extractReplyText, stripQuoted, htmlToText } from "../src/lib/live/replyText";
import { checkAdmin, checkCron } from "../src/lib/live/auth";
import { eventKeyFromAddress, getConfig, integrationStatus, replyAddressFor } from "../src/lib/live/config";

const res = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers });
const mail = { to: "a@x.com", subject: "[EV-01] hi", text: "t", html: "<p>t</p>", replyTo: "rsvp-ev-01@in.resend.app", idempotencyKey: "bb/ev-01/G001/INITIAL/0" };

describe("ResendSender", () => {
  it("sends the right request: bearer key, idempotency key, reply_to, from", async () => {
    const f = vi.fn().mockResolvedValue(res(200, { id: "em_1" }));
    const r = await new ResendSender({ apiKey: "re_secret", from: "Basil <hi@x.com>", fetchImpl: f as never }).send(mail);
    expect(r).toEqual({ ok: true, id: "em_1" });
    const [url, init] = f.mock.calls[0];
    expect(url).toBe("https://api.resend.com/emails");
    expect(init.method).toBe("POST");
    expect(init.headers.Authorization).toBe("Bearer re_secret");
    expect(init.headers["Idempotency-Key"]).toBe("bb/ev-01/G001/INITIAL/0");
    const body = JSON.parse(init.body);
    expect(body).toMatchObject({ from: "Basil <hi@x.com>", to: ["a@x.com"], subject: "[EV-01] hi", reply_to: "rsvp-ev-01@in.resend.app" });
  });
  const kind = async (status: number, body: unknown = {}, h: Record<string, string> = {}) =>
    new ResendSender({ apiKey: "k", from: "f@x.com", fetchImpl: (async () => res(status, body, h)) as never }).send(mail);
  it("maps statuses", async () => {
    expect(await kind(429, { message: "slow" }, { "retry-after": "3" })).toMatchObject({ ok: false, kind: "rate_limited", retryAfterSec: 3 });
    expect(await kind(401, { name: "restricted_api_key", message: "no" })).toMatchObject({ ok: false, kind: "fatal" });
    expect(await kind(403, { message: "domain not verified" })).toMatchObject({ ok: false, kind: "fatal" });
    expect(await kind(422, { message: "bad to" })).toMatchObject({ ok: false, kind: "rejected" });
    expect(await kind(500, "oops")).toMatchObject({ ok: false, kind: "retry_later" });
    expect(await kind(409, { name: "concurrent_idempotent_requests" })).toMatchObject({ ok: false, kind: "retry_later" });
  });
  it("treats invalid_idempotent_request as already sent (never resend)", async () => {
    expect(await kind(409, { name: "invalid_idempotent_request" })).toMatchObject({ ok: true, duplicate: true });
  });
  it("network failure is retryable and never throws; key is not in the error", async () => {
    const r = await new ResendSender({ apiKey: "re_secret", from: "f@x.com", fetchImpl: (async () => { throw new Error("boom"); }) as never }).send(mail);
    expect(r).toMatchObject({ ok: false, kind: "retry_later" });
    expect(JSON.stringify(r)).not.toContain("re_secret");
  });
});

describe("Svix signature verification", () => {
  const secretRaw = Buffer.from("super-secret-key-bytes");
  const secret = "whsec_" + secretRaw.toString("base64");
  const body = '{"type":"email.received"}';
  const now = 1_800_000_000;
  const sign = (id: string, ts: number, b: string) => "v1," + createHmac("sha256", secretRaw).update(`${id}.${ts}.${b}`).digest("base64");
  const v = (o: Partial<Parameters<typeof verifySvixSignature>[0]> = {}) =>
    verifySvixSignature({ secret, id: "msg_1", timestamp: String(now), signature: sign("msg_1", now, body), rawBody: body, nowSec: now, ...o });
  it("accepts a valid signature", () => expect(v().ok).toBe(true));
  it("accepts when one of several signatures matches", () => expect(v({ signature: `v1,AAAA ${sign("msg_1", now, body)}` }).ok).toBe(true));
  it("rejects a tampered body", () => expect(v({ rawBody: body + " " }).ok).toBe(false));
  it("rejects a wrong secret", () => expect(v({ secret: "whsec_" + Buffer.from("other").toString("base64") }).ok).toBe(false));
  it("rejects missing headers", () => expect(v({ id: null }).ok).toBe(false));
  it("rejects a replayed old timestamp", () => {
    const old = now - 3600;
    expect(v({ timestamp: String(old), signature: sign("msg_1", old, body) }).ok).toBe(false);
  });
  it("rejects a non-v1 version and garbage", () => {
    expect(v({ signature: "v2,abc" }).ok).toBe(false);
    expect(v({ signature: "nonsense" }).ok).toBe(false);
  });
});

describe("parseResendEvent / helpers", () => {
  it("parses email.received and lower-cases addresses", () => {
    const e = parseResendEvent({ type: "email.received", data: { email_id: "e1", from: "Ann <Ann@X.com>", to: ["RSVP-EV-01@in.resend.app"], subject: "Re: [EV-01] hi" } });
    expect(e).toMatchObject({ kind: "received", emailId: "e1", from: "ann@x.com", to: ["rsvp-ev-01@in.resend.app"] });
  });
  it("parses bounce/complaint, ignores others, rejects junk", () => {
    expect(parseResendEvent({ type: "email.bounced", data: { to: ["a@x.com"] } })).toMatchObject({ kind: "bounced", to: ["a@x.com"] });
    expect(parseResendEvent({ type: "email.complained", data: { to: ["a@x.com"] } })).toMatchObject({ kind: "complained" });
    expect(parseResendEvent({ type: "email.sent", data: {} })).toEqual({ kind: "ignored", type: "email.sent" });
    expect(parseResendEvent(null)).toMatchObject({ kind: "invalid" });
    expect(parseResendEvent({ type: "email.received", data: { from: "a@x.com" } })).toMatchObject({ kind: "invalid" });
  });
  it("bareEmail", () => expect(bareEmail("A B <A@b.com>")).toBe("a@b.com"));
  it("authFailure only on explicit failure", () => {
    expect(authFailure(null)).toBeNull();
    expect(authFailure({ spf: "pass", dkim: "pass", dmarc: "pass" })).toBeNull();
    expect(authFailure({ dmarc: "fail" })).toMatch(/DMARC/);
    expect(authFailure({ spf: "fail", dkim: "fail" })).toMatch(/SPF/);
    expect(authFailure({ spf: "fail", dkim: "pass" })).toBeNull();
  });
});

describe("ResendInboundFetcher", () => {
  it("fetches the body with the bearer key and normalises headers", async () => {
    const f = vi.fn().mockResolvedValue(res(200, { text: "yes", html: null, headers: { "Auto-Submitted": "no" }, authentication: { spf: "pass", dkim: "pass", dmarc: "pass" } }));
    const r = await new ResendInboundFetcher({ apiKey: "k", fetchImpl: f as never }).fetch("em/1");
    expect(f.mock.calls[0][0]).toBe("https://api.resend.com/emails/receiving/em%2F1");
    expect(r).toMatchObject({ ok: true, email: { text: "yes", headers: { "auto-submitted": "no" } } });
  });
  it("flags retryable vs permanent failures", async () => {
    const run = (s: number) => new ResendInboundFetcher({ apiKey: "k", fetchImpl: (async () => res(s, {})) as never }).fetch("x");
    expect(await run(500)).toMatchObject({ ok: false, retryable: true });
    expect(await run(404)).toMatchObject({ ok: false, retryable: true });
    expect(await run(401)).toMatchObject({ ok: false, retryable: false });
  });
});

describe("reply text extraction", () => {
  const em = (o: Partial<{ text: string | null; html: string | null; headers: Record<string, string> }> = {}) => ({ text: null, html: null, headers: {}, authentication: null, ...o });
  it("strips quoted history and signatures", () => {
    const t = "Yes, I'll come with 1 guest.\n\nOn Mon, 1 Jan 2026 at 10:00, Basil <rsvp@x.com> wrote:\n> Will you attend?\n> 1. Will you...";
    expect(stripQuoted(t)).toBe("Yes, I'll come with 1 guest.");
    expect(stripQuoted("No\n\n-----Original Message-----\nFrom: x\nWill you attend?")).toBe("No");
  });
  it("does not let the quoted invitation leak a 'yes' question into the reply", () => {
    const r = extractReplyText({ email: em({ text: "Can't make it\n> Will you be able to attend?" }), subject: "Re: [EV-01]", from: "a@x.com" });
    expect(r).toEqual({ kind: "text", text: "Can't make it" });
  });
  it("converts html-only mail", () => {
    expect(htmlToText("<p>Yes&nbsp;please</p><br>bye")).toContain("Yes please");
    expect(extractReplyText({ email: em({ html: "<div>Count me in</div>" }), subject: "Re: x", from: "a@x.com" })).toMatchObject({ kind: "text", text: "Count me in" });
  });
  it("detects auto-replies and empty mail", () => {
    expect(extractReplyText({ email: em({ text: "I'm away", headers: { "auto-submitted": "auto-replied" } }), subject: "x", from: "a@x.com" }).kind).toBe("auto_reply");
    expect(extractReplyText({ email: em({ text: "away" }), subject: "Automatic reply: hi", from: "a@x.com" }).kind).toBe("auto_reply");
    expect(extractReplyText({ email: em({ text: "bounce" }), subject: "x", from: "MAILER-DAEMON@x.com" }).kind).toBe("auto_reply");
    expect(extractReplyText({ email: em({ text: "  \n " }), subject: "x", from: "a@x.com" }).kind).toBe("empty");
    expect(extractReplyText({ email: em({ text: "> only quoted" }), subject: "x", from: "a@x.com" }).kind).toBe("empty");
  });
  it("caps very long replies", () => {
    const r = extractReplyText({ email: em({ text: "yes ".repeat(5000) }), subject: "x", from: "a@x.com" });
    expect(r.kind === "text" && r.text.length <= 4000).toBe(true);
  });
});

describe("AnthropicClient", () => {
  it("forces the tool call and returns its input", async () => {
    const f = vi.fn().mockResolvedValue(res(200, { content: [{ type: "text", text: "x" }, { type: "tool_use", name: "record_rsvp", input: { a: 1 } }] }));
    const r = await new AnthropicClient({ apiKey: "sk", model: "m", fetchImpl: f as never }).callTool({ system: "s", user: "u", toolName: "record_rsvp", toolDescription: "d", schema: {} });
    expect(r).toEqual({ ok: true, input: { a: 1 } });
    const init = f.mock.calls[0][1];
    expect(init.headers["x-api-key"]).toBe("sk");
    expect(JSON.parse(init.body).tool_choice).toEqual({ type: "tool", name: "record_rsvp" });
  });
  it("reports failures as ok:false with retryability, without leaking the key", async () => {
    const run = (s: number) => new AnthropicClient({ apiKey: "sk-leak", model: "m", fetchImpl: (async () => res(s, {})) as never }).callTool({ system: "", user: "", toolName: "record_rsvp", toolDescription: "", schema: {} });
    expect(await run(401)).toMatchObject({ ok: false, retryable: false });
    expect(await run(529)).toMatchObject({ ok: false, retryable: true });
    expect(JSON.stringify(await run(401))).not.toContain("sk-leak");
    const none = await new AnthropicClient({ apiKey: "k", model: "m", fetchImpl: (async () => res(200, { content: [] })) as never }).callTool({ system: "", user: "", toolName: "record_rsvp", toolDescription: "", schema: {} });
    expect(none).toMatchObject({ ok: false });
  });
});

describe("config & auth", () => {
  it("status lists missing variable NAMES and never values", () => {
    const c = getConfig({ RESEND_API_KEY: "re_topsecret", ADMIN_TOKEN: "tok" });
    const s = integrationStatus(c);
    expect(s.emailSending.ready).toBe(false);
    expect(s.emailSending.missing).toEqual(["EMAIL_FROM", "RESEND_INBOUND_DOMAIN"]);
    expect(s.supabase.missing).toEqual(["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY"]);
    expect(JSON.stringify(s)).not.toContain("re_topsecret");
    expect(s.adminAuth.ready).toBe(true);
  });
  it("blank env vars count as missing; model has a default", () => {
    const c = getConfig({ RESEND_API_KEY: "   " });
    expect(c.resendApiKey).toBeUndefined();
    expect(c.anthropicModel).toBeTruthy();
  });
  it("reply address round-trips", () => {
    const a = replyAddressFor("EV-01", "in.resend.app");
    expect(a).toBe("rsvp-ev-01@in.resend.app");
    expect(eventKeyFromAddress(a)).toBe("ev-01");
    expect(eventKeyFromAddress("Basil <rsvp-ev-01@in.resend.app>")).toBe("ev-01");
    expect(eventKeyFromAddress("someone@x.com")).toBeNull();
  });
  const req = (h?: string) => new Request("http://x", { headers: h ? { authorization: h } : {} });
  it("admin API is closed when ADMIN_TOKEN is unset, and checks the token otherwise", () => {
    expect(checkAdmin(req("Bearer x"), getConfig({}))?.status).toBe(503);
    const c = getConfig({ ADMIN_TOKEN: "right" });
    expect(checkAdmin(req(), c)?.status).toBe(401);
    expect(checkAdmin(req("Bearer wrong"), c)?.status).toBe(401);
    expect(checkAdmin(req("Bearer right"), c)).toBeNull();
  });
  it("cron endpoint is closed without CRON_SECRET", () => {
    expect(checkCron(req("Bearer x"), getConfig({}))?.status).toBe(503);
    const c = getConfig({ CRON_SECRET: "s" });
    expect(checkCron(req("Bearer nope"), c)?.status).toBe(401);
    expect(checkCron(req("Bearer s"), c)).toBeNull();
  });
});
