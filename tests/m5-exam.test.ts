import { describe, expect, it } from "vitest";
import { createEvent, processPendingInbound, startEvent, tick, tickEvent } from "../src/lib/live/service";
import { EVENT, MIN, guest, inbound, started, state, world } from "./helpers";

// M5: exam-case stress tests. Every email goes to a FakeSender; nothing can reach a real address.

const many = (n: number): [string, boolean?][] => Array.from({ length: n }, (_, i) => [`G${String(i + 1).padStart(3, "0")}`] as [string]);
const perGuest = (w: Awaited<ReturnType<typeof started>>, id: string) => w.sender.sent.filter((e) => e.to === `${id.toLowerCase()}@guests.com`);

describe("M5 gap: the whole guest list is invited when the campaign starts", () => {
  it("invites all 40 guests at start, not just the first 10", async () => {
    const w = world({ guestSpecs: many(40) });
    await createEvent(w.deps, { event: EVENT, guests: w.gs });
    await startEvent(w.deps, "ev-01");
    const invited = w.sender.sent.filter((e) => e.idempotencyKey.includes("/INITIAL/"));
    expect(invited).toHaveLength(40);
  });
});

describe("M5 gap: a guest whose on-time reply is still queued is not nagged", () => {
  it("sends no reminder to a guest whose reply is waiting in the retry queue", async () => {
    const w = await started({ guestSpecs: [["G001"], ["G002"]] });
    w.llm.down = true;
    await inbound(w, "q1", "g001@guests.com", "count me in with 2"); // AI down: stays queued
    w.advance(11); // reminder gap (10) elapsed
    await tick(w.deps);
    expect(perGuest(w, "G001").filter((e) => e.idempotencyKey.includes("/REMINDER/"))).toHaveLength(0);
    expect(perGuest(w, "G002").filter((e) => e.idempotencyKey.includes("/REMINDER/"))).toHaveLength(1);
  });
});

import { MAX_EMAILS_PER_GUEST, canContact, emailsSentTo } from "../src/lib/engine/engine";

describe("M5: no guest ever receives more than 5 emails, and the cap never blocks what the case requires", () => {
  it("cap is exactly invitation + 2 reminders + clarification + one final notice", () => {
    expect(MAX_EMAILS_PER_GUEST).toBe(5);
  });

  it("hostile run: ambiguous replies, reminders, clarification, close, repeated ticks -> at most 5 per guest", async () => {
    const w = await started({ guestSpecs: [["G001"], ["G002"], ["G003"], ["G004", true]] });
    await inbound(w, "a1", "g001@guests.com", "hmm not sure about it");
    w.advance(1);
    await inbound(w, "a2", "g001@guests.com", "maybe, maybe not");
    for (let i = 0; i < 8; i++) { w.advance(8); await tick(w.deps); }
    await inbound(w, "b1", "g002@guests.com", "count me in with 5");
    w.advance(70);
    for (let i = 0; i < 6; i++) { await tick(w.deps); w.advance(5); }
    const st = await state(w);
    for (const g of st.guests) {
      expect(perGuest(w, g.guest_id).length, g.guest_id).toBeLessThanOrEqual(5);
      expect(emailsSentTo(g), g.guest_id).toBe(perGuest(w, g.guest_id).length);
    }
    // G001 stayed ambiguous: invitation, <=2 reminders, exactly one clarification
    const g1 = perGuest(w, "G001").map((e) => e.idempotencyKey.split("/")[3]);
    expect(g1.filter((k) => k === "CLARIFICATION")).toHaveLength(1);
    expect(g1.filter((k) => k === "REMINDER").length).toBeLessThanOrEqual(2);
  });

  it("backstop: once 5 are recorded, canContact refuses everything", async () => {
    const w = await started({ guestSpecs: [["G001"]] });
    const st = structuredClone(await state(w));
    const g = st.guests[0];
    g.remindersSent = 2; g.clarificationSentAt = 1; g.confirmationSentAt = 1;
    expect(emailsSentTo(g)).toBe(5);
    for (const k of ["INITIAL", "REMINDER", "CLARIFICATION", "WAITLIST_NOTICE", "CONFIRMATION"] as const)
      expect(canContact(st, "G001", k, w.clock.now).allowed).toBe(false);
  });
});

describe("M5: end-to-end exam scenario (capacity 10, VIP priority, whole-party waitlist, backfill, deadline)", () => {
  it("VIP seated first, oversized party waitlisted whole, later small party backfilled, late reply ignored", async () => {
    const w = await started({ guestSpecs: [["V1", true], ["G001"], ["G002"], ["G003"], ["G004"], ["G005"]] });
    await inbound(w, "r1", "g001@guests.com", "count me in with 5"); // 6 seats, first in
    w.advance(1);
    await inbound(w, "r2", "g002@guests.com", "count me in with 3"); // 4 seats -> 10 full
    w.advance(1);
    await inbound(w, "r3", "g003@guests.com", "count me in with 2"); // 3 seats: waitlisted whole
    w.advance(1);
    await inbound(w, "r4", "v1@guests.com", "yes alone vegetarian"); // VIP arrives last but outranks everyone
    w.advance(1);
    await inbound(w, "r5", "g004@guests.com", "Sorry, can't make it");
    let st = await state(w);
    const seats = (id: string) => st.guests.find((g) => g.guest_id === id)!;
    expect(seats("V1").status).toBe("ATTENDING");
    expect(seats("G001").status).toBe("ATTENDING");
    expect(seats("G002").status).toBe("WAITLISTED"); // 1 + 6 + 4 > 10 once the VIP took a seat
    expect(seats("G003").status).toBe("ATTENDING"); // backfill: 3 seats fit around the VIP and G001
    expect(seats("G004").status).toBe("DECLINED");
    const total = st.guests.reduce((n, g) => n + g.seats, 0);
    expect(total).toBeLessThanOrEqual(10);

    // deadline: a reply exactly after closesAt is not applied
    w.advance(61);
    await inbound(w, "late", "g005@guests.com", "count me in with 2");
    await tick(w.deps);
    st = await state(w);
    expect(seats("G005").status).not.toBe("ATTENDING");
    expect(st.guests.reduce((n, g) => n + g.seats, 0)).toBeLessThanOrEqual(10);
    // every email in the whole run: only the host or an Excel-listed guest, always tagged [EV-01]
    for (const e of w.sender.sent) {
      expect(e.subject.startsWith("[EV-01] ")).toBe(true);
      expect(e.to === "host@x.com" || w.gs.some((g) => g.email === e.to)).toBe(true);
    }
    // declined guest G004 got only the invitation (no reminders, no final notice)
    expect(perGuest(w, "G004")).toHaveLength(1);
  });
});
