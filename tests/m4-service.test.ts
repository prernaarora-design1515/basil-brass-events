import { describe, expect, it } from "vitest";
import { ResendSender } from "../src/lib/live/email";
import {
  MAX_INBOUND_ATTEMPTS, createEvent, eventView, guardedSend, processInbound, runDue, runFinal, startEvent, tick, tickEvent,
} from "../src/lib/live/service";
import { finalHeadcountEmail } from "../src/lib/live/templates";
import { finalReport } from "../src/lib/engine/engine";
import { EVENT, closeOnly, guest, inbound, started, state, world } from "./helpers";

// Every email in this file goes to a FakeSender. Nothing here can reach a real address.

const HOST = EVENT.host_email;
const finals = (w: Awaited<ReturnType<typeof started>>) => w.sender.sent.filter((e) => /\/(HOST|CONFIRMATION|WAITLIST_NOTICE)\b|\/HOST\//.test(e.idempotencyKey));
const kindOf = (e: { idempotencyKey: string }) => e.idempotencyKey.split("/").slice(2, 4).join("/");

/** Event with: V1 (VIP, silent), G001 (3 seats), G002 (2 seats, vegan + gluten-free plus-one), G003 (6 seats: does not fit), G004 (declined). */
async function scenario() {
  const w = await started({ guestSpecs: [["V1", true], ["G001"], ["G002"], ["G003"], ["G004"]] });
  await inbound(w, "m1", "g001@guests.com", "count me in with 2");
  w.advance(1);
  await inbound(w, "m2", "g002@guests.com", "yes vegan with 1");
  w.advance(1);
  await inbound(w, "m3", "g003@guests.com", "count me in with 5");
  w.advance(1);
  await inbound(w, "m4", "g004@guests.com", "Sorry, can't make it");
  return w;
}
const pastDeadline = (w: Awaited<ReturnType<typeof started>>) => w.advance(61);

describe("M4: closing the window sends the right emails to the right people, in the right order", () => {
  it("sends escalation, then the final headcount, then confirmations and waitlist notices; nobody else", async () => {
    const w = await scenario();
    const before = w.sender.sent.length;
    pastDeadline(w);
    const t = await tick(w.deps);
    expect(t.events[0]).toMatchObject({ action: "closed" });
    const after = w.sender.sent.slice(before).filter((e) => !/\/(REMINDER)\//.test(e.idempotencyKey));

    // order: host emails first, guests after
    const kinds = after.map(kindOf);
    expect(kinds[0]).toBe("HOST/ESCALATION");
    expect(kinds[1]).toBe("HOST/FINAL_REPORT");
    expect(kinds.slice(2).sort()).toEqual(["G001/CONFIRMATION", "G002/CONFIRMATION", "G003/WAITLIST_NOTICE"]);

    // recipients: V1 and G004 get nothing; host gets exactly two
    expect(after.filter((e) => e.to === HOST)).toHaveLength(2);
    expect(after.map((e) => e.to).filter((a) => a !== HOST).sort()).toEqual(["g001@guests.com", "g002@guests.com", "g003@guests.com"]);

    // subjects
    const bySubject = (re: RegExp) => after.filter((e) => re.test(e.subject));
    expect(bySubject(/^\[EV-01\] ESCALATION \[V1\]$/)).toHaveLength(1);
    expect(bySubject(/^\[EV-01\] Final headcount$/)).toHaveLength(1);
    expect(after.every((e) => e.subject.startsWith("[EV-01] "))).toBe(true);
  });

  it("the final headcount has the exact lines, the total including plus-ones, and the dietary counts", async () => {
    const w = await scenario();
    pastDeadline(w);
    await tick(w.deps);
    const report = w.sender.sent.find((e) => e.subject === "[EV-01] Final headcount")!;
    expect(report.to).toBe(HOST);
    const lines = report.text.split("\n").filter((l) => /^[A-Z0-9]+ \| [A-Z_]+ \| \d+$/.test(l));
    expect(lines).toEqual([
      "V1 | NO_REPLY | 0", "G001 | ATTENDING | 3", "G002 | ATTENDING | 2", "G003 | WAITLISTED | 0", "G004 | DECLINED | 0",
    ]);
    expect(report.text).toContain("Total headcount including plus-ones: 5 (venue capacity 10, 5 seats free).");
    expect(report.text).toMatch(/vegan: 1/);
    expect(report.text).toMatch(/gluten-free: 1/);
  });

  it("confirmation and waitlist emails say the right thing to the right guest", async () => {
    const w = await scenario();
    pastDeadline(w);
    await tick(w.deps);
    const g1 = w.sender.sent.find((e) => e.to === "g001@guests.com" && /CONFIRMATION/.test(e.idempotencyKey))!;
    expect(g1.text).toMatch(/Seats reserved: 3 \(you and 2 guests\)/);
    const g3 = w.sender.sent.find((e) => e.to === "g003@guests.com" && /WAITLIST_NOTICE/.test(e.idempotencyKey))!;
    expect(g3.text).toMatch(/WAITLIST/);
    expect(g3.text).toMatch(/do not have a seat/);
  });

  it("allocation is final first: the state is frozen before the first final email leaves", async () => {
    const w = await scenario();
    pastDeadline(w);
    // observe the stored state at the moment each final email is sent
    const seen: { kind: string; finalized: boolean; closed: boolean }[] = [];
    const orig = w.sender.send.bind(w.sender);
    w.sender.send = async (e) => {
      if (!/\/(INITIAL|REMINDER|CLARIFICATION)\//.test(e.idempotencyKey)) {
        const s = (await w.store.getEvent("ev-01"))!.state;
        seen.push({ kind: kindOf(e), finalized: s.finalizedAt != null, closed: s.closed });
      }
      return orig(e);
    };
    await tick(w.deps);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((x) => x.finalized && x.closed)).toBe(true);
  });

  it("nothing about seats, confirmations or the host report is sent before the deadline", async () => {
    const w = await scenario(); // 3 minutes in; the window is 60
    w.advance(50);
    await tick(w.deps);
    await tickEvent(w.deps, "ev-01");
    await runFinal(w.deps, "ev-01"); // even called directly: the engine refuses
    expect(w.sender.sent.filter((e) => /\/(HOST|CONFIRMATION|WAITLIST_NOTICE)\b/.test(e.idempotencyKey) || /Final headcount|ESCALATION/.test(e.subject))).toHaveLength(0);
  });

  it("is exactly-once: more ticks and direct runs send nothing more", async () => {
    const w = await scenario();
    pastDeadline(w);
    await tick(w.deps);
    const n = w.sender.sent.length;
    for (let i = 0; i < 3; i++) { w.advance(5); await tick(w.deps); await runFinal(w.deps, "ev-01"); await runDue(w.deps, "ev-01"); }
    expect(w.sender.sent).toHaveLength(n);
    expect(new Set(w.sender.sent.map((e) => e.idempotencyKey)).size).toBe(w.sender.sent.length);
    const s = await state(w);
    expect(s.hostReportSentAt).not.toBeNull();
    expect(s.escalations.every((e) => e.notified)).toBe(true);
    expect(s.guests.filter((g) => g.confirmationSentAt !== null).map((g) => g.guest_id)).toEqual(["G001", "G002"]);
    expect(s.guests.filter((g) => g.waitlistNoticeSentAt !== null).map((g) => g.guest_id)).toEqual(["G003"]);
  });

  it("the host report is only 'recorded as sent' after Resend accepted it; a lost save re-uses the same idempotency key", async () => {
    const w = await scenario();
    pastDeadline(w);
    await closeOnly(w);
    await runFinal(w.deps, "ev-01");
    const key1 = w.sender.sent.find((e) => e.subject === "[EV-01] Final headcount")!.idempotencyKey;
    // simulate the save being lost after the send: the state forgets it was sent
    const row = (await w.store.getEvent("ev-01"))!;
    const s = structuredClone(row.state);
    s.hostReportSentAt = null;
    await w.store.saveEvent("ev-01", s, row.version);
    await runFinal(w.deps, "ev-01");
    const keys = w.sender.sent.filter((e) => e.subject === "[EV-01] Final headcount").map((e) => e.idempotencyKey);
    expect(keys).toEqual([key1, key1]); // Resend collapses the repeat because the key is identical
  });
});

describe("M4: failure handling", () => {
  it("a failing escalation does not block the final headcount or the guest emails", async () => {
    const w = await scenario();
    pastDeadline(w);
    // first send after close = the escalation: reject it
    w.sender.script = [{ ok: false, kind: "rejected", error: "bad" }];
    await tick(w.deps);
    expect(w.sender.sent.some((e) => e.subject === "[EV-01] Final headcount")).toBe(true);
    expect(w.sender.sent.filter((e) => /CONFIRMATION|WAITLIST/.test(e.idempotencyKey))).toHaveLength(3);
    expect(w.sender.sent.some((e) => /ESCALATION/.test(e.subject))).toBe(false);
  });
  it("transient failures are retried by later ticks until everything is out, without duplicates", async () => {
    const w = await scenario();
    pastDeadline(w);
    w.sender.script = [
      { ok: false, kind: "retry_later", error: "500" }, { ok: false, kind: "retry_later", error: "500" }, { ok: false, kind: "retry_later", error: "500" },
    ];
    await tick(w.deps);
    for (let i = 0; i < 4; i++) { w.advance(1); await tick(w.deps); }
    const keys = w.sender.sent.map((e) => e.idempotencyKey);
    expect(new Set(keys).size).toBe(keys.length);
    expect(w.sender.sent.filter((e) => e.subject === "[EV-01] Final headcount")).toHaveLength(1);
    expect(w.sender.sent.filter((e) => /ESCALATION/.test(e.subject))).toHaveLength(1);
    expect(w.sender.sent.filter((e) => /\/(CONFIRMATION|WAITLIST_NOTICE)\//.test(e.idempotencyKey))).toHaveLength(3);
  });
  it("rate limiting mid-way resumes on the next tick, host emails first, nobody twice", async () => {
    const w = await scenario();
    pastDeadline(w);
    w.sender.script = [{ ok: true, id: "a" }, { ok: true, id: "b" }, { ok: false, kind: "rate_limited", error: "429" }];
    await tick(w.deps);
    expect(w.sender.sent.filter((e) => /\/(CONFIRMATION|WAITLIST_NOTICE)\//.test(e.idempotencyKey))).toHaveLength(0); // limited right after the host emails
    w.advance(1);
    await tick(w.deps);
    expect(w.sender.sent.filter((e) => /\/(CONFIRMATION|WAITLIST_NOTICE)\//.test(e.idempotencyKey))).toHaveLength(3);
    expect(new Set(w.sender.sent.map((e) => e.idempotencyKey)).size).toBe(w.sender.sent.length);
  });
  it("a host email that keeps being rejected is tried 3 times, then left for a human; guests still hear back", async () => {
    const w = await started({ guestSpecs: [["G001"], ["G002"]] });
    await inbound(w, "m1", "g001@guests.com", "count me in with 2");
    pastDeadline(w);
    const orig = w.sender.send.bind(w.sender);
    let hostTries = 0;
    w.sender.send = async (e) => (e.to === HOST ? (hostTries++, { ok: false as const, kind: "rejected" as const, error: "bad host address" }) : orig(e));
    for (let i = 0; i < 6; i++) { await tick(w.deps); w.advance(1); }
    expect(hostTries).toBe(3);
    expect(w.sender.sent.some((e) => e.to === HOST)).toBe(false);
    expect((await state(w)).log.filter((l) => l.type === "SEND_FAILED").length).toBe(3);
    expect(w.sender.sent.some((e) => e.to === "g001@guests.com" && /CONFIRMATION/.test(e.idempotencyKey))).toBe(true);
  });
  it("closing does not depend on email being configured; final emails wait, then go out once it is", async () => {
    const w = await scenario();
    pastDeadline(w);
    const sender = w.deps.sender;
    w.deps.sender = null;
    const t = await tickEvent(w.deps, "ev-01");
    expect(t).toMatchObject({ action: "closed" });
    expect((await state(w)).finalizedAt).not.toBeNull();
    expect(await tickEvent(w.deps, "ev-01")).toMatchObject({ action: "skipped", detail: expect.stringContaining("final emails are waiting") });
    w.deps.sender = sender;
    expect(await tickEvent(w.deps, "ev-01")).toMatchObject({ action: "final" });
    expect(w.sender.sent.some((e) => e.subject === "[EV-01] Final headcount")).toBe(true);
  });
  it("a guest whose invitation bounced gets no confirmation or waitlist email, and the host is told", async () => {
    const w = await started({ guestSpecs: [["G001"], ["G002"]] });
    await inbound(w, "m1", "g001@guests.com", "count me in with 2");
    const { processDeliveryEvent } = await import("../src/lib/live/service");
    await processDeliveryEvent(w.deps, { kind: "bounced", emailId: "b1", to: ["g001@guests.com"], subject: "[EV-01] You're invited: Dinner" });
    pastDeadline(w);
    await tick(w.deps);
    expect(w.sender.sent.some((e) => e.to === "g001@guests.com" && /CONFIRMATION/.test(e.idempotencyKey))).toBe(false);
    expect(w.sender.sent.find((e) => e.subject === "[EV-01] Final headcount")!.text).toMatch(/Invitation never reached these guests.*G001/);
  });
});

describe("M4: ambiguous and silent guests are never counted as attending", () => {
  it("unclear after the one clarification => counted as not attending, no confirmation or waitlist email", async () => {
    const w = await started({ guestSpecs: [["G001"], ["G002"]] });
    await inbound(w, "m1", "g001@guests.com", "hmm not sure yet");
    expect(w.sender.to("CLARIFICATION")).toHaveLength(1);
    await inbound(w, "m2", "g001@guests.com", "still thinking");
    pastDeadline(w);
    await tick(w.deps);
    expect(await guest(w, "G001")).toMatchObject({ status: "DECLINED", seats: 0, unclear: true });
    expect(w.sender.sent.some((e) => e.to === "g001@guests.com" && /CONFIRMATION|WAITLIST/.test(e.idempotencyKey))).toBe(false);
    const rep = w.sender.sent.find((e) => e.subject === "[EV-01] Final headcount")!;
    expect(rep.text).toContain("G001 | DECLINED | 0");
    expect(rep.text).toMatch(/Counted as NOT attending because their reply stayed unclear.*G001/);
    expect(rep.text).toContain("Total headcount including plus-ones: 0");
  });
  it("unclear and never clarified before the deadline is not counted either", async () => {
    const w = await started({ guestSpecs: [["G001"]] });
    w.sender.script = []; // clarification sending is fine, but we stop the guest from ever answering it
    await inbound(w, "m1", "g001@guests.com", "maybe");
    pastDeadline(w);
    await tick(w.deps);
    expect(await guest(w, "G001")).toMatchObject({ status: "DECLINED", seats: 0, unclear: true });
  });
  it("a VIP who stays unclear is escalated (reason says so) and a VIP who declined is not", async () => {
    const w = await started({ guestSpecs: [["V1", true], ["V2", true], ["G9"]] });
    await inbound(w, "m1", "v1@guests.com", "hmm maybe");
    await inbound(w, "m2", "v1@guests.com", "dunno yet");
    await inbound(w, "m3", "v2@guests.com", "Sorry, can't make it");
    pastDeadline(w);
    await tick(w.deps);
    const esc = w.sender.sent.filter((e) => /ESCALATION/.test(e.subject));
    expect(esc.map((e) => e.subject)).toEqual(["[EV-01] ESCALATION [V1]"]);
    expect(esc[0].text).toMatch(/never gave a clear answer/);
    expect(esc[0].to).toBe(HOST);
  });
  it("silent VIP: escalated straight away at close, separate email per VIP", async () => {
    const w = await started({ guestSpecs: [["V1", true], ["V2", true], ["G9"]] });
    pastDeadline(w);
    await tick(w.deps);
    const esc = w.sender.sent.filter((e) => /ESCALATION/.test(e.subject));
    expect(esc.map((e) => e.subject).sort()).toEqual(["[EV-01] ESCALATION [V1]", "[EV-01] ESCALATION [V2]"]);
    const rep = w.sender.sent.find((e) => e.subject === "[EV-01] Final headcount")!;
    expect(rep.text).toContain("V1 | NO_REPLY | 0");
    expect(rep.text).toContain("Total headcount including plus-ones: 0");
  });
});

describe("M4: recipients and subjects are enforced at the single exit point", () => {
  it("guardedSend refuses any address that is not the host or a listed guest (e.g. a caterer) and never calls the sender", async () => {
    const w = await started();
    const s = await state(w);
    const before = w.sender.sent.length;
    const email = { subject: "[EV-01] Final headcount", text: "x", html: "x" };
    for (const to of ["caterer@catering.com", "g001@guests.com.evil.com", "", "host@x.com, caterer@catering.com"]) {
      const r = await guardedSend(w.deps, s, { to, email, key: "k", noReply: true });
      expect(r).toMatchObject({ ok: false, kind: "rejected" });
    }
    expect(w.sender.sent).toHaveLength(before);
  });
  it("guardedSend refuses a subject that does not start with the event id", async () => {
    const w = await started();
    const s = await state(w);
    const before = w.sender.sent.length;
    for (const subject of ["Final headcount", "EV-01 Final headcount", "[EV-02] Final headcount", " [EV-01] x"]) {
      expect(await guardedSend(w.deps, s, { to: HOST, email: { subject, text: "x", html: "x" }, key: "k", noReply: true })).toMatchObject({ ok: false, kind: "rejected" });
    }
    expect(w.sender.sent).toHaveLength(before);
    expect(await guardedSend(w.deps, s, { to: HOST, email: { subject: "[EV-01] Final headcount", text: "x", html: "x" }, key: "k", noReply: true })).toMatchObject({ ok: true });
  });
  it("across a whole event (invites, reminders, replies, close) every email goes only to the host or a listed guest, with the event tag", async () => {
    const w = await scenario();
    w.advance(10); await tick(w.deps);
    w.advance(10); await tick(w.deps);
    pastDeadline(w);
    await tick(w.deps);
    const allowed = new Set([HOST, ...(await state(w)).guests.map((g) => g.email)]);
    expect(w.sender.sent.length).toBeGreaterThan(10);
    for (const e of w.sender.sent) {
      expect(allowed.has(e.to)).toBe(true);
      expect(e.subject.startsWith("[EV-01] ")).toBe(true);
    }
  });
  it("post-deadline emails carry Auto-Submitted (so other auto-responders never answer them); invitations do not", async () => {
    const w = await scenario();
    pastDeadline(w);
    await tick(w.deps);
    for (const e of w.sender.sent) {
      const post = /\/(HOST|CONFIRMATION|WAITLIST_NOTICE)\b|\/HOST\//.test(e.idempotencyKey);
      if (post) expect(e.headers).toEqual({ "Auto-Submitted": "auto-generated" });
      else expect(e.headers).toBeUndefined();
    }
    expect(finals(w).length).toBeGreaterThan(0);
  });
  it("ResendSender puts the headers on the wire only when given", async () => {
    const bodies: Record<string, unknown>[] = [];
    const fetchImpl = (async (_u: unknown, init: { body: string }) => {
      bodies.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ id: "em_1" }), { status: 200 });
    }) as unknown as typeof fetch;
    const rs = new ResendSender({ apiKey: "re_x", from: "B <b@x.com>", fetchImpl });
    await rs.send({ to: "a@x.com", subject: "[EV-01] a", text: "t", idempotencyKey: "k1" });
    await rs.send({ to: "a@x.com", subject: "[EV-01] a", text: "t", idempotencyKey: "k2", headers: { "Auto-Submitted": "auto-generated" } });
    expect(bodies[0]).not.toHaveProperty("headers");
    expect(bodies[1]).toMatchObject({ headers: { "Auto-Submitted": "auto-generated" } });
  });
});

describe("M4: replies that arrive automatically (the professor's workflow) without loops, duplicates or wrong allocations", () => {
  it("the same email delivered twice (webhook redelivery) is applied once", async () => {
    const w = await started();
    expect((await inbound(w, "dup", "g001@guests.com", "count me in with 2")).status).toBe("applied");
    expect((await inbound(w, "dup", "g001@guests.com", "count me in with 2")).status).toBe("duplicate");
    expect((await guest(w, "G001")).replies).toHaveLength(1);
    expect((await state(w)).seq).toBe(1);
  });
  it("the same answer sent again as a NEW email does not change the allocation or send anything", async () => {
    const w = await started();
    await inbound(w, "a", "g001@guests.com", "count me in with 2");
    const g1 = await guest(w, "G001");
    const sent = w.sender.sent.length;
    for (let i = 0; i < 5; i++) await inbound(w, `again${i}`, "g001@guests.com", "count me in with 2");
    const g2 = await guest(w, "G001");
    expect(g2).toMatchObject({ status: "ATTENDING", seats: 3, replySeq: g1.replySeq, repliedAt: g1.repliedAt });
    expect(w.sender.sent).toHaveLength(sent);
  });
  it("a machine-flagged (Auto-Submitted) reply with a clear answer IS applied", async () => {
    const w = await started();
    const r = await inbound(w, "auto1", "g001@guests.com", "count me in with 2", { headers: { "auto-submitted": "auto-generated" } });
    expect(r.status).toBe("applied");
    expect(await guest(w, "G001")).toMatchObject({ status: "ATTENDING", seats: 3 });
  });
  it("a machine-flagged vague reply is ignored: no clarification email is wasted, nothing counted", async () => {
    const w = await started();
    const sent = w.sender.sent.length;
    const r = await inbound(w, "auto2", "g001@guests.com", "I will get back to you", { headers: { "auto-submitted": "auto-replied" } });
    expect(r.status).toBe("ignored");
    expect(w.sender.sent).toHaveLength(sent);
    expect((await guest(w, "G001")).clarification).toBe("NONE");
  });
  it("out-of-office mail and bounces are ignored outright", async () => {
    const w = await started();
    expect((await inbound(w, "o1", "g001@guests.com", "I am away", {}, "Automatic reply: [EV-01] You're invited")).status).toBe("ignored");
    expect((await inbound(w, "o2", "mailer-daemon@guests.com", "bounce", {}, "[EV-01] undeliverable")).status).toBe("unmatched");
  });
  it("mail from the system's own sending address or receiving domain is ignored (two robots cannot loop)", async () => {
    const w = await started();
    const sent = w.sender.sent.length;
    expect((await inbound(w, "own1", "hi@x.com", "count me in with 2")).status).toBe("ignored");
    expect((await inbound(w, "own2", "rsvp-ev-01@in.example.com", "count me in with 2")).status).toBe("ignored");
    expect((await inbound(w, "own3", "anything@in.example.com", "yes")).status).toBe("ignored");
    expect(w.sender.sent).toHaveLength(sent);
    expect((await state(w)).seq).toBe(0);
  });
  it("replies from the host or an unknown address are never applied and trigger no email", async () => {
    const w = await scenario();
    pastDeadline(w);
    await tick(w.deps);
    const sent = w.sender.sent.length;
    expect((await inbound(w, "h1", HOST, "thanks!", {}, "Re: [EV-01] Final headcount")).status).toBe("unmatched");
    expect((await inbound(w, "h2", "stranger@else.com", "count me in with 2")).status).toBe("unmatched");
    expect(w.sender.sent).toHaveLength(sent);
  });
  it("an address shared by two guests cannot be attributed: the reply is not applied and the host must review", async () => {
    const w = world({ guestSpecs: [["G001"], ["G002"]] });
    w.gs[1].email = w.gs[0].email;
    await createEvent(w.deps, { event: EVENT, guests: w.gs });
    await startEvent(w.deps, "ev-01");
    const r = await inbound(w, "shared", "g001@guests.com", "count me in with 2");
    expect(r.status).toBe("unmatched");
    expect(r.note).toMatch(/2 guests \(G001, G002\)/);
    expect((await state(w)).guests.every((g) => g.status === "PENDING")).toBe(true);
  });
  it("a barrage of vague replies yields exactly ONE clarification email, never a loop", async () => {
    const w = await started({ guestSpecs: [["G001"]] });
    for (let i = 0; i < 25; i++) await inbound(w, `v${i}`, "g001@guests.com", "hmm maybe");
    expect(w.sender.to("CLARIFICATION")).toHaveLength(1);
    expect(w.sender.sent).toHaveLength(2); // invitation + the one clarification
  });
  it("a guest answering every email we send cannot make us send more than 5 emails (1 invite + 2 reminders + 1 clarification + 1 final)", async () => {
    const w = await started({ guestSpecs: [["G001"], ["G002"]] });
    // G001 answers vaguely every time; G002 stays silent
    for (let i = 0; i < 30; i++) {
      w.advance(3);
      await inbound(w, `x${i}`, "g001@guests.com", "hmm maybe");
      await tick(w.deps);
    }
    pastDeadline(w);
    for (let i = 0; i < 5; i++) { await tick(w.deps); await inbound(w, `late${i}`, "g001@guests.com", "count me in with 2"); }
    for (const id of ["g001@guests.com", "g002@guests.com"]) expect(w.sender.sent.filter((e) => e.to === id).length).toBeLessThanOrEqual(5);
    expect(w.sender.sent.filter((e) => e.to === "g001@guests.com" && /CLARIFICATION/.test(e.idempotencyKey))).toHaveLength(1);
  });
  it("replies to our confirmation / waitlist / host emails after the deadline change nothing and trigger no email", async () => {
    const w = await scenario();
    pastDeadline(w);
    await tick(w.deps);
    const sent = w.sender.sent.length;
    const before = JSON.stringify((await state(w)).guests.map((g) => [g.guest_id, g.status, g.seats]));
    await inbound(w, "l1", "g001@guests.com", "can't make it", {}, "Re: [EV-01] Your seat is confirmed: Dinner");
    await inbound(w, "l2", "g003@guests.com", "count me in with 2", {}, "Re: [EV-01] You are on the waitlist: Dinner");
    await tick(w.deps);
    expect(w.sender.sent).toHaveLength(sent);
    expect(JSON.stringify((await state(w)).guests.map((g) => [g.guest_id, g.status, g.seats]))).toBe(before);
  });
  it("'please stop' after the deadline is honoured: no further emails, the final allocation is unchanged", async () => {
    const w = await started({ guestSpecs: [["G001"], ["G002"]] });
    await inbound(w, "m1", "g001@guests.com", "count me in with 2");
    pastDeadline(w);
    await closeOnly(w); // closed, final emails not sent yet
    const r = await inbound(w, "stop", "g001@guests.com", "please stop");
    expect(r.status).toBe("applied");
    await tick(w.deps);
    expect(w.sender.sent.some((e) => e.to === "g001@guests.com" && /CONFIRMATION/.test(e.idempotencyKey))).toBe(false);
    expect(await guest(w, "G001")).toMatchObject({ status: "ATTENDING", seats: 3, optedOut: true });
  });
  it("a reply that arrives after the deadline is not counted, even if it is processed at once", async () => {
    const w = await scenario();
    pastDeadline(w);
    await tick(w.deps);
    const r = await inbound(w, "late", "g004@guests.com", "count me in with 2");
    expect(r.status).toBe("rejected");
    expect(await guest(w, "G004")).toMatchObject({ status: "DECLINED" });
  });
});

describe("M4: replies that arrived on time are not lost because processing was slow", () => {
  it("AI down at the deadline: closing waits for the on-time reply, applies it with its ARRIVAL time, then closes", async () => {
    const w = await started({ guestSpecs: [["V1", true], ["G001"], ["G002"]] });
    w.advance(50);
    w.llm.down = true;
    expect((await inbound(w, "late-ai", "v1@guests.com", "count me in with 2")).status).toBe("deferred");
    w.advance(11); // now past the deadline (61 min), reply arrived at 50
    const t1 = await tick(w.deps);
    expect(t1.events[0]).toMatchObject({ action: "waiting" });
    expect((await state(w)).closed).toBe(false);
    expect(w.sender.sent.some((e) => /Final headcount|ESCALATION/.test(e.subject))).toBe(false);
    w.llm.down = false;
    w.advance(1);
    const t2 = await tick(w.deps);
    expect(t2.events[0]).toMatchObject({ action: "closed" });
    expect(await guest(w, "V1")).toMatchObject({ status: "ATTENDING", seats: 3 });
    expect(w.sender.sent.some((e) => /ESCALATION \[V1\]/.test(e.subject))).toBe(false); // the VIP DID reply in time: no escalation
    expect(w.sender.sent.find((e) => e.subject === "[EV-01] Final headcount")!.text).toContain("V1 | ATTENDING | 3");
  });

  it("AI still down after the grace period: closes anyway, tells the host which on-time replies could not be read, and nothing is guessed", async () => {
    const w = await started({ guestSpecs: [["V1", true], ["G001"]] });
    w.advance(50);
    w.llm.down = true;
    await inbound(w, "stuck", "v1@guests.com", "count me in with 2");
    w.advance(11);
    expect((await tick(w.deps)).events[0]).toMatchObject({ action: "waiting" });
    w.advance(11); // grace (10 min) over
    expect((await tick(w.deps)).events[0]).toMatchObject({ action: "closed" });
    const s = await state(w);
    expect(s.guests.find((g) => g.guest_id === "V1")).toMatchObject({ status: "NO_REPLY", seats: 0 });
    const rep = w.sender.sent.find((e) => e.subject === "[EV-01] Final headcount")!;
    expect(rep.text).toMatch(/arrived before the deadline but could not be processed in time.*V1/);
    expect(w.sender.sent.some((e) => /ESCALATION \[V1\]/.test(e.subject))).toBe(true); // the host must still decide on this VIP
    // later the AI comes back: the stuck reply is NOT applied (allocation is frozen) and no new email goes out
    w.llm.down = false;
    const sent = w.sender.sent.length;
    await tick(w.deps);
    expect(w.sender.sent).toHaveLength(sent);
    expect((await w.store.listInbound({ event_key: "ev-01" })).find((r) => r.message_id === "stuck")).toMatchObject({ status: "failed" });
    expect(await guest(w, "V1")).toMatchObject({ status: "NO_REPLY", seats: 0 });
  });

  it("an outage that lasts long enough to exhaust the retries before the deadline is still reported to the host", async () => {
    const w = await started({ guestSpecs: [["G001"], ["G002"]] });
    w.advance(5);
    w.llm.down = true;
    await inbound(w, "r1", "g001@guests.com", "count me in with 2");
    for (let i = 0; i < MAX_INBOUND_ATTEMPTS + 2; i++) { w.advance(1); await tick(w.deps); }
    expect((await w.store.listInbound({ event_key: "ev-01" }))[0].status).toBe("failed");
    w.advance(60);
    await tick(w.deps);
    const rep = w.sender.sent.find((e) => e.subject === "[EV-01] Final headcount")!;
    expect(rep.text).toMatch(/could not be processed in time.*G001/);
  });

  it("order of replies is by arrival even when the AI makes processing order different", async () => {
    // capacity 1; G001 arrives first but is processed last
    const w = world({ guestSpecs: [["G001"], ["G002"]] });
    await createEvent(w.deps, { event: { ...EVENT, venue_capacity: 1 }, guests: w.gs });
    await startEvent(w.deps, "ev-01");
    w.advance(5);
    w.llm.down = true;
    await inbound(w, "first", "g001@guests.com", "I'll be there");
    w.llm.down = false;
    w.advance(2);
    await inbound(w, "second", "g002@guests.com", "I'll be there");
    w.advance(2);
    await tick(w.deps); // retries "first"
    const s = (await w.store.getEvent("ev-01"))!.state;
    expect(s.guests.find((g) => g.guest_id === "G001")).toMatchObject({ status: "ATTENDING" });
    expect(s.guests.find((g) => g.guest_id === "G002")).toMatchObject({ status: "WAITLISTED" });
  });
});

describe("M4: host-facing view", () => {
  it("eventView exposes the final state: frozen, host report sent, escalations notified, the report itself", async () => {
    const w = await scenario();
    expect((await eventView(w.deps, "ev-01")).final).toBeNull();
    pastDeadline(w);
    await tick(w.deps);
    const v = await eventView(w.deps, "ev-01");
    expect(v.final).toMatchObject({ finalized: true, hostReportSent: true, hostEmailsDue: 0 });
    expect(v.final!.escalations).toEqual([{ guest_id: "V1", name: "Guest V1", reason: "VIP_NO_REPLY", notified: true }]);
    expect(v.final!.report.totalHeadcount).toBe(5);
    expect(v.due).toEqual([]);
  });
  it("the report email is built from the same data the view shows (no second source of truth)", async () => {
    const w = await scenario();
    pastDeadline(w);
    await tick(w.deps);
    const s = await state(w);
    const rebuilt = finalHeadcountEmail(s.config, finalReport(s));
    expect(w.sender.sent.find((e) => e.subject === "[EV-01] Final headcount")!.text).toBe(rebuilt.text);
  });
});
