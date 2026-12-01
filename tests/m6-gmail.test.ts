import { describe, expect, it } from "vitest";
import { getConfig, integrationStatus } from "../src/lib/live/config";
import { GmailSender, mapSmtpError, type MailTransport } from "../src/lib/live/email";
import { buildSender } from "../src/lib/live/runtime";
import { checkGmail, checkResend, runDiagnostics } from "../src/lib/live/diagnostics";
import { createEvent, startEvent, tick } from "../src/lib/live/service";
import { ENV, EVENT, guests, inbound, world } from "./helpers";

const GMAIL_ENV = { ...ENV, EMAIL_PROVIDER: "gmail", GMAIL_USER: "Sender.Test@gmail.com", GMAIL_APP_PASSWORD: "abcd efgh ijkl mnop", EMAIL_FROM: undefined, RESEND_API_KEY: "re_x" };
const email = { to: "guest@example.org", subject: "[EV-01] Hi", text: "t", html: "<p>t</p>", replyTo: "rsvp-ev-01@in.example.com", idempotencyKey: "bb/ev-01/G001/INITIAL/1", headers: { "Auto-Submitted": "auto-generated" } };

class FakeTransport implements MailTransport {
  sent: Parameters<MailTransport["sendMail"]>[0][] = [];
  fail: unknown = null;
  async sendMail(m: Parameters<MailTransport["sendMail"]>[0]) {
    if (this.fail) throw this.fail;
    this.sent.push(m);
    return { messageId: m.messageId };
  }
}

describe("M6: optional Gmail sender (Resend stays the default)", () => {
  it("default config is unchanged: Resend, and Gmail variables are ignored", () => {
    const c = getConfig({ ...ENV, GMAIL_USER: "a@gmail.com", GMAIL_APP_PASSWORD: "x" });
    expect(c.emailProvider).toBe("resend");
    expect(integrationStatus(c).emailSending.ready).toBe(true);
    expect(buildSender(c)?.constructor.name).toBe("ResendSender");
  });

  it("gmail provider: needs user + app password, normalises them, builds a GmailSender", () => {
    const c = getConfig(GMAIL_ENV);
    expect(c.gmailUser).toBe("sender.test@gmail.com");
    expect(c.gmailAppPassword).toBe("abcdefghijklmnop");
    expect(integrationStatus(c).emailSending.ready).toBe(true);
    expect(buildSender(c)?.constructor.name).toBe("GmailSender");
    const noPw = getConfig({ ...GMAIL_ENV, GMAIL_APP_PASSWORD: undefined });
    expect(integrationStatus(noPw).emailSending).toEqual({ ready: false, missing: ["GMAIL_APP_PASSWORD"] });
    expect(buildSender(noPw)).toBeNull();
    const badDomain = getConfig({ ...GMAIL_ENV, RESEND_INBOUND_DOMAIN: "<x>@a.resend.app" });
    expect(integrationStatus(badDomain).emailSending.ready).toBe(false);
  });

  it("sends as the Gmail account with reply-to, headers and a deterministic Message-ID", async () => {
    const t = new FakeTransport();
    const r = await new GmailSender({ user: "sender.test@gmail.com", transport: t }).send(email);
    expect(r.ok).toBe(true);
    expect(t.sent[0]).toMatchObject({ to: "guest@example.org", replyTo: email.replyTo, headers: email.headers });
    expect(t.sent[0].from).toBe('"Basil & Brass Events" <sender.test@gmail.com>');
    expect(t.sent[0].messageId).toBe("<bb.ev-01.G001.INITIAL.1@basil-brass.invalid>");
  });

  it("maps SMTP failures to the same outcomes the engine already understands, without leaking credentials", async () => {
    expect(mapSmtpError({ code: "EAUTH", responseCode: 535, response: "535 5.7.8 Username and Password not accepted" })).toMatchObject({ ok: false, kind: "fatal" });
    expect(mapSmtpError({ responseCode: 550, response: "550 5.4.5 Daily user sending quota exceeded" })).toMatchObject({ kind: "rate_limited" });
    expect(mapSmtpError({ responseCode: 421, response: "421 4.7.0 try later" })).toMatchObject({ kind: "retry_later" });
    expect(mapSmtpError({ responseCode: 550, response: "550 5.1.1 no such user" })).toMatchObject({ kind: "rejected" });
    expect(mapSmtpError({ code: "ETIMEDOUT", message: "connect ETIMEDOUT" })).toMatchObject({ kind: "retry_later" });
    const leaky = mapSmtpError({ code: "EAUTH", responseCode: 535, response: "535 abcdefghijklmnop" });
    expect(leaky.ok).toBe(false);
    const t = new FakeTransport();
    t.fail = { code: "EAUTH", responseCode: 535, response: "535 bad password abcdefghijklmnop" };
    const r = await new GmailSender({ user: "a@gmail.com", transport: t, secrets: ["abcdefghijklmnop"] }).send(email);
    expect(JSON.stringify(r)).not.toContain("abcdefghijklmnop");
  });

  it("end to end with a fake transport: invitation goes out via Gmail, a reply is applied, a clarification is sent via Gmail", async () => {
    const w = world({ env: GMAIL_ENV, guestSpecs: [["G001"], ["G002"]] });
    const t = new FakeTransport();
    w.deps.sender = new GmailSender({ user: "sender.test@gmail.com", transport: t });
    await createEvent(w.deps, { event: EVENT, guests: w.gs });
    await startEvent(w.deps, "ev-01");
    expect(t.sent.map((m) => m.to).sort()).toEqual(["g001@guests.com", "g002@guests.com"]);
    expect(t.sent.every((m) => m.subject.startsWith("[EV-01] ") && m.replyTo === "rsvp-ev-01@in.example.com")).toBe(true);
    await inbound(w, "r1", "g001@guests.com", "hmm not sure");
    w.advance(1);
    await tick(w.deps);
    expect(t.sent.filter((m) => m.to === "g001@guests.com")).toHaveLength(2); // invitation + the one clarification
    // the sending account itself is ignored as a reply source (loop guard)
    const loop = await inbound(w, "r2", "sender.test@gmail.com", "count me in with 2");
    expect(loop.status).toBe("ignored");
  });

  it("refuses a guest list that contains the sending Gmail account (their replies could never be heard)", async () => {
    const w = world({ env: GMAIL_ENV });
    const gs = [...guests(["G001"]), { row: 3, guest_id: "G002", name: "Me", email: "Sender.Test@gmail.com", vip: false, hasError: false }];
    await expect(createEvent(w.deps, { event: EVENT, guests: gs })).rejects.toMatchObject({ status: 422, code: "guest_is_sender" });
    expect(await w.store.getEvent("ev-01")).toBeNull();
  });

  it("diagnostics: gmail login pass/fail; resend sender-domain check is not required when Gmail sends", async () => {
    const cfg = getConfig(GMAIL_ENV);
    expect((await checkGmail(cfg, async () => true))[0].status).toBe("pass");
    const bad = await checkGmail(cfg, async () => { throw new Error("Invalid login: 535 abcdefghijklmnop"); });
    expect(bad[0].status).toBe("fail");
    expect(JSON.stringify(bad)).not.toContain("abcdefghijklmnop");
    expect(await checkGmail(getConfig(ENV), async () => true)).toEqual([]);
    const f = (async (u: string) => new Response(JSON.stringify({ data: String(u).endsWith("/domains") ? [] : [] }))) as unknown as typeof fetch;
    const r = await checkResend(cfg, null, f);
    expect(r.find((x) => x.name === "sender domain")!.status).toBe("pass");
    const d = await runDiagnostics({ cfg, query: async () => [], origin: null, fetchImpl: f, gmailVerify: async () => true });
    expect(JSON.stringify(d)).not.toContain("abcdefghijklmnop");
  });
});
