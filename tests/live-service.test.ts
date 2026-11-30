import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { getConfig } from "../src/lib/live/config";
import type { LlmClient } from "../src/lib/live/ai";
import type { EmailSender, OutboundEmail, SendResult } from "../src/lib/live/email";
import {
  ServiceError, createEvent, deleteEvent, eventView, handleResendWebhook, processInbound, requeueFailed, runDue, startEvent, tick, tickEvent,
  type Deps,
} from "../src/lib/live/service";
import { MemoryStore, type Store } from "../src/lib/live/store";
import type { InboundFetcher, InboundEmail } from "../src/lib/live/webhook";

const MIN = 60_000;
const T0 = 1_800_000_000_000;
const SECRET_RAW = Buffer.from("test-signing-secret");
const ENV = {
  RESEND_API_KEY: "re_x", EMAIL_FROM: "Basil <hi@x.com>", RESEND_INBOUND_DOMAIN: "in.example.com", RESEND_WEBHOOK_SECRET: "whsec_" + SECRET_RAW.toString("base64"),
  SUPABASE_URL: "https://s.supabase.co", SUPABASE_SERVICE_ROLE_KEY: "k", ANTHROPIC_API_KEY: "a", ADMIN_TOKEN: "t", CRON_SECRET: "c",
};
const EVENT = { event_id: "EV-01", event_name: "Dinner", venue_capacity: 10, host_email: "host@x.com", reminder_gap_minutes: 10, rsvp_window_minutes: 60 };
const guests = (...specs: [string, boolean?][]) => specs.map(([id, vip], i) => ({ row: i + 2, guest_id: id, name: `Guest ${id}`, email: `${id.toLowerCase()}@guests.com`, vip: !!vip, hasError: false }));

class FakeSender implements EmailSender {
  sent: OutboundEmail[] = [];
  script: SendResult[] = [];
  async send(e: OutboundEmail): Promise<SendResult> {
    const next = this.script.shift();
    if (next) { if (next.ok) this.sent.push(e); return next; }
    this.sent.push(e);
    return { ok: true, id: `em_${this.sent.length}` };
  }
  to = (kind: string) => this.sent.filter((e) => e.idempotencyKey.includes(`/${kind}/`));
}

/** Scripted "model": picks an answer by looking for a keyword in the reply. */
const scriptedLlm = (): LlmClient & { calls: number; down: boolean } => {
  const o = {
    calls: 0, down: false,
    async callTool(a: { user: string }) {
      o.calls++;
      if (o.down) return { ok: false as const, error: "AI down", retryable: true };
      const t = a.user.toLowerCase();
      const base = { dietary: [] as string[], plus_one_dietary: [] as string[], confidence: 0.95 };
      if (t.includes("count me in with 2")) return { ok: true as const, input: { ...base, attendance: "YES", plus_ones_status: "stated", plus_ones: 2, evidence: "count me in with 2" } };
      if (t.includes("i'll be there")) return { ok: true as const, input: { ...base, attendance: "YES", plus_ones_status: "not_mentioned", plus_ones: null, evidence: "i'll be there" } };
      if (t.includes("can't make it")) return { ok: true as const, input: { ...base, attendance: "NO", plus_ones_status: "not_mentioned", plus_ones: null, evidence: "can't make it" } };
      return { ok: true as const, input: { ...base, attendance: "UNCLEAR", plus_ones_status: "unclear", plus_ones: null, evidence: "" } };
    },
  };
  return o;
};

class FakeFetcher implements InboundFetcher {
  bodies = new Map<string, Partial<InboundEmail>>();
  fail = false;
  async fetch(id: string) {
    if (this.fail) return { ok: false as const, error: "503", retryable: true };
    const b = this.bodies.get(id);
    if (!b) return { ok: false as const, error: "404", retryable: true };
    return { ok: true as const, email: { text: null, html: null, headers: {}, authentication: null, ...b } };
  }
}

function world(opts: { env?: Record<string, string | undefined>; guestSpecs?: [string, boolean?][]; withAi?: boolean } = {}) {
  const clock = { now: T0 };
  const store = new MemoryStore();
  const sender = new FakeSender();
  const llm = scriptedLlm();
  const fetcher = new FakeFetcher();
  const deps: Deps & { store: MemoryStore } = {
    store, sender, llm: opts.withAi === false ? null : llm, inboundFetcher: fetcher, config: getConfig(opts.env ?? ENV),
    now: () => clock.now, sleep: async () => {}, sendPaceMs: 0,
  };
  const gs = guests(...(opts.guestSpecs ?? [["G001", true], ["G002"], ["G003"]]));
  return { clock, store, sender, llm, fetcher, deps, gs, advance: (m: number) => (clock.now += m * MIN) };
}
const state = async (w: ReturnType<typeof world>) => (await w.store.getEvent("ev-01"))!.state;
const guest = async (w: ReturnType<typeof world>, id: string) => (await state(w)).guests.find((g) => g.guest_id === id)!;
async function started(opts?: Parameters<typeof world>[0]) {
  const w = world(opts);
  await createEvent(w.deps, { event: EVENT, guests: w.gs });
  await startEvent(w.deps, "ev-01");
  return w;
}
const inbound = (w: ReturnType<typeof world>, id: string, from: string, text: string, extra: Partial<InboundEmail> = {}, subject = "Re: [EV-01] You're invited") => {
  w.fetcher.bodies.set(id, { text, ...extra });
  return processInbound(w.deps, { emailId: id, from, to: ["rsvp-ev-01@in.example.com"], subject });
};

describe("createEvent / deleteEvent", () => {
  it("creates, lower-cases the key, never overwrites", async () => {
    const w = world();
    expect(await createEvent(w.deps, { event: EVENT, guests: w.gs })).toBe("ev-01");
    await expect(createEvent(w.deps, { event: EVENT, guests: w.gs })).rejects.toMatchObject({ status: 409, code: "event_exists" });
  });
  it("rejects an event id that is unsafe for a reply address, and invalid data", async () => {
    const w = world();
    await expect(createEvent(w.deps, { event: { ...EVENT, event_id: "EV 01@x" }, guests: w.gs })).rejects.toMatchObject({ status: 400, code: "bad_event_id" });
    await expect(createEvent(w.deps, { event: { ...EVENT, venue_capacity: 0 }, guests: w.gs })).rejects.toMatchObject({ status: 400, code: "invalid_event" });
  });
  it("only deletes events that have not started", async () => {
    const w = world();
    await createEvent(w.deps, { event: EVENT, guests: w.gs });
    await deleteEvent(w.deps, "ev-01");
    expect(await w.store.getEvent("ev-01")).toBeNull();
    await createEvent(w.deps, { event: EVENT, guests: w.gs });
    await startEvent(w.deps, "ev-01");
    await expect(deleteEvent(w.deps, "ev-01")).rejects.toMatchObject({ status: 409 });
  });
});

describe("startEvent: no fake success when credentials are missing", () => {
  for (const missing of ["RESEND_API_KEY", "EMAIL_FROM", "RESEND_INBOUND_DOMAIN", "RESEND_WEBHOOK_SECRET", "ANTHROPIC_API_KEY"]) {
    it(`refuses without ${missing}, sends nothing, does not start`, async () => {
      const w = world({ env: { ...ENV, [missing]: undefined } });
      await createEvent(w.deps, { event: EVENT, guests: w.gs });
      const e = await startEvent(w.deps, "ev-01").catch((x) => x);
      expect(e).toBeInstanceOf(ServiceError);
      expect(e).toMatchObject({ status: 503, code: "not_configured" });
      expect(e.message).toContain(missing);
      expect(w.sender.sent).toHaveLength(0);
      expect((await state(w)).startedAt).toBeNull();
    });
  }
});

describe("sending (invitations, reminders)", () => {
  it("sends invitations once, with tag, reply-to and idempotency keys", async () => {
    const w = await started();
    expect(w.sender.sent).toHaveLength(3);
    for (const e of w.sender.sent) {
      expect(e.subject.startsWith("[EV-01] ")).toBe(true);
      expect(e.replyTo).toBe("rsvp-ev-01@in.example.com");
    }
    expect(new Set(w.sender.sent.map((e) => e.idempotencyKey)).size).toBe(3);
    expect(w.sender.sent[0].idempotencyKey).toBe("bb/ev-01/G001/INITIAL/1");
    // starting again and running again must not re-send
    const again = await startEvent(w.deps, "ev-01");
    expect(again.started).toBe(false);
    await runDue(w.deps, "ev-01");
    expect(w.sender.sent).toHaveLength(3);
  });
  it("never emails before the window starts or when nothing is due", async () => {
    const w = world();
    await createEvent(w.deps, { event: EVENT, guests: w.gs });
    expect((await runDue(w.deps, "ev-01")).sent).toBe(0);
    expect(w.sender.sent).toHaveLength(0);
  });
  it("sends at most 2 reminders, spaced by the gap, only to guests who have not replied", async () => {
    const w = await started();
    await inbound(w, "m1", "g002@guests.com", "Sorry, can't make it");
    await runDue(w.deps, "ev-01");
    expect(w.sender.to("REMINDER")).toHaveLength(0); // gap not reached
    w.advance(10);
    await runDue(w.deps, "ev-01");
    expect(w.sender.to("REMINDER").map((e) => e.to).sort()).toEqual(["g001@guests.com", "g003@guests.com"]); // not the decliner
    w.advance(10);
    await runDue(w.deps, "ev-01");
    expect(w.sender.to("REMINDER")).toHaveLength(4);
    w.advance(10);
    await runDue(w.deps, "ev-01");
    expect(w.sender.to("REMINDER")).toHaveLength(4); // capped at 2 each
    expect(w.sender.to("REMINDER").some((e) => e.text.includes("last reminder"))).toBe(true);
  });
  it("rate limiting stops the run without marking anything sent, and the next run continues", async () => {
    const w = world();
    await createEvent(w.deps, { event: EVENT, guests: w.gs });
    w.sender.script = [{ ok: true, id: "a" }, { ok: false, kind: "rate_limited", error: "429" }];
    const r = await startEvent(w.deps, "ev-01");
    expect(r).toMatchObject({ sent: 1, rateLimited: true });
    expect((await guest(w, "G001")).initialSentAt).not.toBeNull();
    expect((await guest(w, "G002")).initialSentAt).toBeNull();
    const r2 = await runDue(w.deps, "ev-01");
    expect(r2.sent).toBe(2);
    expect(w.sender.sent.map((e) => e.to)).toEqual(["g001@guests.com", "g002@guests.com", "g003@guests.com"]); // nobody twice
  });
  it("a fatal error (bad key / unverified domain) halts and is reported", async () => {
    const w = world();
    await createEvent(w.deps, { event: EVENT, guests: w.gs });
    w.sender.script = [{ ok: false, kind: "fatal", error: "Resend 403" }];
    const r = await startEvent(w.deps, "ev-01");
    expect(r.fatal).toBe("Resend 403");
    expect(r.sent).toBe(0);
  });
  it("transient failures are retried later and never counted as sent", async () => {
    const w = world();
    await createEvent(w.deps, { event: EVENT, guests: w.gs });
    w.sender.script = [{ ok: false, kind: "retry_later", error: "500" }];
    const r = await startEvent(w.deps, "ev-01");
    expect(r.transient).toBe(1);
    expect((await guest(w, "G001")).initialSentAt).toBeNull();
    await runDue(w.deps, "ev-01");
    expect((await guest(w, "G001")).initialSentAt).not.toBeNull();
  });
  it("a rejected address is attempted at most 3 times, then left for the host", async () => {
    const w = world({ guestSpecs: [["G001"]] });
    await createEvent(w.deps, { event: EVENT, guests: w.gs });
    w.sender.script = Array.from({ length: 10 }, () => ({ ok: false as const, kind: "rejected" as const, error: "bad address" }));
    await startEvent(w.deps, "ev-01");
    for (let i = 0; i < 6; i++) await runDue(w.deps, "ev-01");
    expect(10 - w.sender.script.length).toBe(3);
    expect((await state(w)).log.filter((l) => l.type === "SEND_FAILED")).toHaveLength(3);
  });
  it("a lost save (concurrent writer) does not double-send: the idempotency key is stable", async () => {
    const w = world({ guestSpecs: [["G001"]] });
    await createEvent(w.deps, { event: EVENT, guests: w.gs });
    // a competing writer bumps the version during our send
    const orig = w.sender.send.bind(w.sender);
    let first = true;
    w.sender.send = async (e) => {
      if (first) { first = false; const row = (await w.store.getEvent("ev-01"))!; await w.store.saveEvent("ev-01", { ...row.state, startedAt: row.state.startedAt ?? T0, closesAt: row.state.closesAt ?? T0 + 60 * MIN }, row.version); }
      return orig(e);
    };
    await startEvent(w.deps, "ev-01");
    const keys = w.sender.sent.map((e) => e.idempotencyKey);
    expect(new Set(keys).size).toBe(1); // same key each time => Resend dedupes the repeat
    expect((await guest(w, "G001")).initialSentAt).not.toBeNull();
  });
  it("does not send waitlist notices or confirmations in this milestone, even after close", async () => {
    const w = await started({ guestSpecs: [["G001"], ["G002"]], env: ENV });
    await inbound(w, "m1", "g001@guests.com", "count me in with 2");
    w.advance(61);
    await tickEvent(w.deps, "ev-01");
    expect((await state(w)).closed).toBe(true);
    await runDue(w.deps, "ev-01");
    expect(w.sender.sent.every((e) => /\/(INITIAL|REMINDER|CLARIFICATION)\//.test(e.idempotencyKey))).toBe(true);
    expect(w.sender.sent).toHaveLength(2);
  });
});

describe("inbound replies", () => {
  it("applies a clear YES with plus-ones through the engine", async () => {
    const w = await started();
    const r = await inbound(w, "m1", "g001@guests.com", "count me in with 2 please");
    expect(r.status).toBe("applied");
    expect(await guest(w, "G001")).toMatchObject({ status: "ATTENDING", plusOnes: 2, seats: 3 });
    expect((await w.store.listInbound({ event_key: "ev-01" }))[0]).toMatchObject({ status: "applied", guest_id: "G001" });
  });
  it("missing plus-one info defaults to 0 but is flagged", async () => {
    const w = await started();
    await inbound(w, "m1", "g002@guests.com", "I'll be there");
    expect(await guest(w, "G002")).toMatchObject({ status: "ATTENDING", plusOnes: 0, plusOnesSpecified: false, seats: 1 });
  });
  it("an unclear reply triggers exactly one clarification email immediately, not a guess", async () => {
    const w = await started();
    const r = await inbound(w, "m1", "g002@guests.com", "hmm what time does it start?");
    expect(r.status).toBe("applied");
    expect(await guest(w, "G002")).toMatchObject({ status: "PENDING", decision: "NONE", clarification: "REQUESTED" });
    expect(w.sender.to("CLARIFICATION")).toHaveLength(1);
    expect(w.sender.to("CLARIFICATION")[0].to).toBe("g002@guests.com");
    // still unclear: no second clarification, counted as not attending with the unclear flag
    await inbound(w, "m2", "g002@guests.com", "i dunno, whatever");
    expect(w.sender.to("CLARIFICATION")).toHaveLength(1);
    expect(await guest(w, "G002")).toMatchObject({ unclear: true, status: "DECLINED", decision: "NO" });
  });
  it("is exactly-once: the same email delivered twice changes nothing", async () => {
    const w = await started();
    await inbound(w, "m1", "g001@guests.com", "count me in with 2");
    const before = JSON.stringify(await state(w));
    expect((await inbound(w, "m1", "g001@guests.com", "count me in with 2")).status).toBe("duplicate");
    expect(JSON.stringify(await state(w))).toBe(before);
  });
  it("crash after the RSVP was saved but before the inbound row was updated: the retry does not apply it twice", async () => {
    const w = await started();
    const real = w.store.updateInbound.bind(w.store);
    let boom = true;
    w.store.updateInbound = async (id, patch) => { if (boom && patch.status === "applied") { boom = false; throw new Error("db died"); } return real(id, patch); };
    w.fetcher.bodies.set("m1", { text: "count me in with 2" });
    const ev = { emailId: "m1", from: "g001@guests.com", to: ["rsvp-ev-01@in.example.com"], subject: "Re: [EV-01] x" };
    await expect(processInbound(w.deps, ev)).rejects.toThrow(/db died/);
    expect((await guest(w, "G001")).replies).toHaveLength(1);
    expect((await processInbound(w.deps, ev)).status).toBe("applied"); // redelivery
    expect((await guest(w, "G001")).replies).toHaveLength(1); // still once
  });
  it("sender not on the guest list / unknown event is surfaced, never applied", async () => {
    const w = await started();
    expect((await inbound(w, "m1", "stranger@x.com", "count me in with 2")).status).toBe("unmatched");
    expect((await state(w)).guests.every((g) => g.status === "PENDING")).toBe(true);
    w.fetcher.bodies.set("m2", { text: "yes" });
    const r = await processInbound(w.deps, { emailId: "m2", from: "g001@guests.com", to: ["rsvp-nope@in.example.com"], subject: "hi" });
    expect(r.status).toBe("unmatched");
    expect((await w.store.listInbound({ statuses: ["unmatched"] })).map((x) => x.message_id).sort()).toEqual(["m1", "m2"]);
  });
  it("finds the event from the [EV-xx] subject tag when the address is generic", async () => {
    const w = await started();
    w.fetcher.bodies.set("m1", { text: "count me in with 2" });
    const r = await processInbound(w.deps, { emailId: "m1", from: "g001@guests.com", to: ["someone@else.com"], subject: "Re: [EV-01] You're invited" });
    expect(r.status).toBe("applied");
  });
  it("quarantines spoofed mail that fails sender authentication", async () => {
    const w = await started();
    const r = await inbound(w, "m1", "g001@guests.com", "can't make it", { authentication: { spf: "fail", dkim: "fail", dmarc: "fail" } });
    expect(r.status).toBe("quarantined");
    expect(await guest(w, "G001")).toMatchObject({ status: "PENDING", decision: "NONE" });
  });
  it("ignores auto-replies and empty messages", async () => {
    const w = await started();
    expect((await inbound(w, "m1", "g001@guests.com", "I am away", { headers: { "auto-submitted": "auto-replied" } })).status).toBe("ignored");
    expect((await inbound(w, "m2", "g001@guests.com", "> quoted only")).status).toBe("ignored");
    expect(await guest(w, "G001")).toMatchObject({ status: "PENDING", clarification: "NONE" });
  });
  it("AI unavailable: reply stays queued and NOTHING is guessed; the tick processes it later", async () => {
    const w = await started();
    w.llm.down = true;
    const r = await inbound(w, "m1", "g001@guests.com", "count me in with 2");
    expect(r.status).toBe("deferred");
    expect(await guest(w, "G001")).toMatchObject({ status: "PENDING", clarification: "NONE" });
    expect(w.sender.to("CLARIFICATION")).toHaveLength(0);
    w.llm.down = false;
    await tick(w.deps);
    expect(await guest(w, "G001")).toMatchObject({ status: "ATTENDING", seats: 3 });
    expect((await w.store.listInbound({ statuses: ["pending"] }))).toHaveLength(0);
  });
  it("missing ANTHROPIC_API_KEY / Resend fetch failure queue the reply instead of faking a result", async () => {
    const w = await started({ withAi: false });
    expect((await inbound(w, "m1", "g001@guests.com", "count me in with 2")).status).toBe("deferred");
    expect((await w.store.listInbound({ statuses: ["pending"] }))[0].note).toMatch(/ANTHROPIC_API_KEY/);
    w.fetcher.fail = true;
    expect((await inbound(w, "m2", "g002@guests.com", "x")).status).toBe("deferred");
    expect((await state(w)).guests.every((g) => g.status === "PENDING")).toBe(true);
  });
  it("gives up after repeated failures and the host can re-queue", async () => {
    const w = await started();
    w.llm.down = true;
    w.fetcher.bodies.set("m1", { text: "count me in with 2" });
    for (let i = 0; i < 6; i++) await processInbound(w.deps, { emailId: "m1", from: "g001@guests.com", to: ["rsvp-ev-01@in.example.com"], subject: "x" });
    expect((await w.store.listInbound({ statuses: ["failed"] })).map((r) => r.message_id)).toEqual(["m1"]);
    w.llm.down = false;
    expect(await requeueFailed(w.deps, "ev-01")).toBe(1);
    await tick(w.deps);
    expect(await guest(w, "G001")).toMatchObject({ status: "ATTENDING" });
  });
  it("opt-out: honoured immediately, no more emails, even if the AI is down", async () => {
    const w = await started();
    w.llm.down = true;
    expect((await inbound(w, "m1", "g003@guests.com", "Please unsubscribe me")).status).toBe("applied");
    expect(await guest(w, "G003")).toMatchObject({ optedOut: true });
    w.advance(30);
    await runDue(w.deps, "ev-01");
    expect(w.sender.to("REMINDER").some((e) => e.to === "g003@guests.com")).toBe(false);
  });
  it("replies after the deadline are rejected and don't change the allocation (opt-outs still honoured)", async () => {
    const w = await started();
    await inbound(w, "m1", "g002@guests.com", "count me in with 2");
    w.advance(61);
    await tickEvent(w.deps, "ev-01");
    const before = (await guest(w, "G002")).seats;
    expect((await inbound(w, "m2", "g003@guests.com", "count me in with 2")).status).toBe("rejected");
    expect(await guest(w, "G003")).toMatchObject({ status: "NO_REPLY" });
    expect((await guest(w, "G002")).seats).toBe(before);
    expect((await inbound(w, "m3", "g002@guests.com", "STOP")).status).toBe("applied");
    expect((await guest(w, "G002"))).toMatchObject({ optedOut: true, seats: before });
  });
  it("never emails a guest who has declined", async () => {
    const w = await started();
    await inbound(w, "m1", "g002@guests.com", "Sorry, can't make it");
    w.advance(10);
    await runDue(w.deps, "ev-01");
    expect(w.sender.sent.filter((e) => e.to === "g002@guests.com")).toHaveLength(1); // the invitation only
  });
});

describe("tick / deadline", () => {
  it("closes the window at the deadline and escalates silent and unclear VIPs", async () => {
    const w = await started({ guestSpecs: [["V1", true], ["V2", true], ["V3", true], ["G9"]] });
    await inbound(w, "m1", "v2@guests.com", "hmm what time?"); // V2 gets a clarification
    await inbound(w, "m2", "v3@guests.com", "count me in with 2"); // V3 answers
    w.advance(61);
    const t = await tick(w.deps);
    expect(t.events[0]).toMatchObject({ action: "closed" });
    const s = await state(w);
    expect(s.closed).toBe(true);
    expect(s.escalations.map((e) => `${e.guest_id}:${e.reason}`).sort()).toEqual(["V1:VIP_NO_REPLY", "V2:VIP_UNCLEAR"]);
    expect(s.guests.find((g) => g.guest_id === "V3")?.status).toBe("ATTENDING");
    expect(w.sender.sent.every((e) => !/\/(CONFIRMATION|WAITLIST_NOTICE)\//.test(e.idempotencyKey))).toBe(true);
  });
  it("does not close early, and is a no-op for unstarted or already closed events", async () => {
    const w = await started();
    w.advance(30);
    expect((await tickEvent(w.deps, "ev-01")).action).toBe("sent");
    expect((await state(w)).closed).toBe(false);
    w.advance(40);
    await tickEvent(w.deps, "ev-01");
    expect((await tickEvent(w.deps, "ev-01"))).toMatchObject({ action: "skipped", detail: "closed" });
  });
  it("one broken event does not stop the others", async () => {
    const w = await started();
    const real = w.store.getEvent.bind(w.store);
    let n = 0;
    w.store.getEvent = async (k: string) => { if (n++ === 0) throw new Error("db hiccup"); return real(k); };
    const t = await tick(w.deps);
    expect(t.events[0].error).toMatch(/db hiccup/);
  });
});

describe("Resend webhook endpoint", () => {
  const sign = (w: ReturnType<typeof world>, body: string, id = "msg_1") => {
    const ts = Math.floor(w.clock.now / 1000);
    return { id, timestamp: String(ts), signature: "v1," + createHmac("sha256", SECRET_RAW).update(`${id}.${ts}.${body}`).digest("base64") };
  };
  const received = (emailId: string, from: string) => JSON.stringify({ type: "email.received", data: { email_id: emailId, from, to: ["rsvp-ev-01@in.example.com"], subject: "Re: [EV-01] hi" } });

  it("503 without a configured secret, 401 for bad/missing signatures; nothing is processed", async () => {
    const w = await started();
    const body = received("m1", "g001@guests.com");
    w.fetcher.bodies.set("m1", { text: "count me in with 2" });
    expect((await handleResendWebhook({ ...w.deps, config: getConfig({ ...ENV, RESEND_WEBHOOK_SECRET: undefined }) }, { rawBody: body, headers: sign(w, body) })).status).toBe(503);
    expect((await handleResendWebhook(w.deps, { rawBody: body, headers: { id: null, timestamp: null, signature: null } })).status).toBe(401);
    expect((await handleResendWebhook(w.deps, { rawBody: body, headers: { ...sign(w, body), signature: "v1,AAAA" } })).status).toBe(401);
    expect((await handleResendWebhook(w.deps, { rawBody: body + " ", headers: sign(w, body) })).status).toBe(401); // tampered
    expect(await guest(w, "G001")).toMatchObject({ status: "PENDING" });
  });
  it("a valid inbound event is applied; redelivery is harmless", async () => {
    const w = await started();
    const body = received("m1", "Ann <G001@guests.com>");
    w.fetcher.bodies.set("m1", { text: "count me in with 2" });
    const r = await handleResendWebhook(w.deps, { rawBody: body, headers: sign(w, body) });
    expect(r).toMatchObject({ status: 200, body: { status: "applied" } });
    const r2 = await handleResendWebhook(w.deps, { rawBody: body, headers: sign(w, body) });
    expect(r2.body.status).toBe("duplicate");
    expect(await guest(w, "G001")).toMatchObject({ seats: 3 });
  });
  it("ignores unrelated events, rejects bad JSON, asks Resend to retry on storage failure", async () => {
    const w = await started();
    const ign = JSON.stringify({ type: "email.delivered", data: {} });
    expect(await handleResendWebhook(w.deps, { rawBody: ign, headers: sign(w, ign) })).toMatchObject({ status: 200, body: { ignored: "email.delivered" } });
    expect((await handleResendWebhook(w.deps, { rawBody: "not json", headers: sign(w, "not json") })).status).toBe(400);
    const body = received("m9", "g001@guests.com");
    const broken: Store = { ...w.store, claimInbound: async () => { throw new Error("db down"); } } as unknown as Store;
    expect((await handleResendWebhook({ ...w.deps, store: broken }, { rawBody: body, headers: sign(w, body) })).status).toBe(500);
  });
  it("a spam complaint is an opt-out; a bounce stops further sends; both are idempotent", async () => {
    const w = await started();
    const complaint = JSON.stringify({ type: "email.complained", data: { email_id: "e1", to: ["g001@guests.com"], subject: "[EV-01] You're invited" } });
    const bounce = JSON.stringify({ type: "email.bounced", data: { email_id: "e2", to: ["g002@guests.com"], subject: "[EV-01] You're invited" } });
    expect((await handleResendWebhook(w.deps, { rawBody: complaint, headers: sign(w, complaint) })).body).toMatchObject({ applied: true });
    expect((await handleResendWebhook(w.deps, { rawBody: complaint, headers: sign(w, complaint) })).body).toMatchObject({ applied: false });
    await handleResendWebhook(w.deps, { rawBody: bounce, headers: sign(w, bounce) });
    expect(await guest(w, "G001")).toMatchObject({ optedOut: true });
    w.advance(10);
    await runDue(w.deps, "ev-01");
    const reminded = w.sender.to("REMINDER").map((e) => e.to);
    expect(reminded).toEqual(["g003@guests.com"]); // not the complainer, not the bounced address
  });
});

describe("views", () => {
  it("eventView exposes the roster, due actions and the inbound queue, without secrets", async () => {
    const w = await started();
    await inbound(w, "m1", "stranger@x.com", "hi");
    const v = await eventView(w.deps, "ev-01");
    expect(v.summary).toBeTruthy();
    expect(v.inbound.map((r) => r.status)).toEqual(["unmatched"]);
    expect(JSON.stringify(v)).not.toMatch(/re_x|whsec_|service/);
  });
});
