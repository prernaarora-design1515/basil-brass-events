import { describe, it, expect } from "vitest";
import {
  applyReply, canContact, closeWindow, createEngine, finalReport, formatLine, getDueActions, markEmailSent,
  recordSendFailure, startCampaign, summarize,
} from "../src/lib/engine/engine";
import type { EngineState, RsvpInput } from "../src/lib/engine/types";

const MIN = 60_000;
const T0 = 1_000_000_000_000;
const at = (min: number) => T0 + min * MIN;

const EVENT = {
  event_id: "EV-01", event_name: "Dinner", venue_capacity: 10,
  host_email: "host@example.com", reminder_gap_minutes: 15, rsvp_window_minutes: 45,
};
type G = { guest_id: string; name: string; email: string; vip: boolean };
const mk = (id: string, vip = false): G => ({ guest_id: id, name: `Guest ${id}`, email: `${id.toLowerCase()}@example.com`, vip });

function setup(guests: G[], capacity = 10, started = true): EngineState {
  let s = createEngine({ event: { ...EVENT, venue_capacity: capacity }, guests });
  if (started) {
    s = startCampaign(s, at(0));
    for (const g of guests) s = markEmailSent(s, g.guest_id, "INITIAL", at(0)).state;
  }
  return s;
}
const yes = (plus = 0, extra: Partial<RsvpInput> = {}): RsvpInput => ({ attendance: "YES", plus_ones: plus, ...extra });
const reply = (s: EngineState, id: string, input: unknown, min: number) => applyReply(s, { guest_id: id }, input, at(min));
const st = (s: EngineState, id: string) => s.guests.find((g) => g.guest_id === id)!;

describe("setup", () => {
  it("refuses to start on bad data instead of running silently", () => {
    expect(() => createEngine({ event: { ...EVENT, venue_capacity: 0 }, guests: [mk("G1")] })).toThrow(/venue_capacity/);
    expect(() => createEngine({ event: EVENT, guests: [] })).toThrow(/guest list is empty/);
    expect(() => createEngine({ event: EVENT, guests: [mk("G1"), mk("G1")] })).toThrow(/duplicated/);
    expect(() => createEngine({ event: { ...EVENT, host_email: "" }, guests: [mk("G1")] })).toThrow(/host_email/);
  });
  it("starts everyone PENDING with zero seats", () => {
    const s = setup([mk("G1"), mk("G2")]);
    expect(s.guests.every((g) => g.status === "PENDING" && g.seats === 0)).toBe(true);
    expect(s.closesAt).toBe(at(45));
  });
  it("does not mutate the previous state", () => {
    const s = setup([mk("G1")]);
    const frozen = JSON.stringify(s);
    reply(s, "G1", yes(2), 5);
    closeWindow(s, at(45));
    expect(JSON.stringify(s)).toBe(frozen);
  });
});

describe("status tracking + seat maths", () => {
  it("ATTENDING counts guest plus plus-ones", () => {
    let s = setup([mk("G1"), mk("G2")]);
    s = reply(s, "G1", yes(2), 1).state;
    expect(st(s, "G1")).toMatchObject({ status: "ATTENDING", seats: 3 });
    expect(summarize(s)).toMatchObject({ seatsUsed: 3, seatsRemaining: 7, plusOnesAttending: 2 });
  });
  it("DECLINED holds 0 seats and ignores any plus-ones sent with a no", () => {
    let s = setup([mk("G1")]);
    s = reply(s, "G1", { attendance: "NO", plus_ones: 3 }, 1).state;
    expect(st(s, "G1")).toMatchObject({ status: "DECLINED", seats: 0, plusOnes: 0 });
  });
  it("plus-ones not stated are counted as 0 and flagged, not hidden", () => {
    let s = setup([mk("G1")]);
    s = reply(s, "G1", { attendance: "YES" }, 1).state;
    expect(st(s, "G1").seats).toBe(1);
    expect(summarize(s).plusOnesUnspecified).toBe(1);
  });
  it("a guest can change their answer before the window closes (latest wins)", () => {
    let s = setup([mk("G1")]);
    s = reply(s, "G1", yes(1), 1).state;
    s = reply(s, "G1", yes(3), 2).state;
    expect(st(s, "G1").seats).toBe(4);
    s = reply(s, "G1", { attendance: "NO" }, 3).state;
    expect(st(s, "G1")).toMatchObject({ status: "DECLINED", seats: 0 });
  });
  it("rejects invalid structured data as UNCLEAR with the error kept on the audit trail", () => {
    let s = setup([mk("G1")]);
    const r = reply(s, "G1", { attendance: "YES", plus_ones: -2 }, 1);
    expect(r.outcome.kind).toBe("CLARIFICATION_NEEDED");
    expect(st(r.state, "G1").replies[0].inputError).toMatch(/plus_ones/);
    expect(st(r.state, "G1").status).toBe("PENDING");
  });
});

describe("capacity: VIPs first, then reply order", () => {
  it("fills in reply order and waitlists the overflow", () => {
    let s = setup([mk("A"), mk("B"), mk("C")], 4);
    s = reply(s, "A", yes(1), 1).state; // 2
    s = reply(s, "B", yes(1), 2).state; // 2 -> full
    s = reply(s, "C", yes(0), 3).state;
    expect([st(s, "A").status, st(s, "B").status, st(s, "C").status]).toEqual(["ATTENDING", "ATTENDING", "WAITLISTED"]);
    expect(summarize(s)).toMatchObject({ seatsUsed: 4, waitlistedParties: 1, waitlistedSeatsWanted: 1 });
  });
  it("seats exactly to capacity (boundary) and never above", () => {
    let s = setup([mk("A"), mk("B")], 3);
    s = reply(s, "A", yes(2), 1).state;
    s = reply(s, "B", yes(0), 2).state;
    expect(summarize(s).seatsUsed).toBe(3);
    expect(st(s, "B").status).toBe("WAITLISTED");
  });
  it("plus-ones take seats: a guest with 3 plus-ones needs 4", () => {
    let s = setup([mk("A"), mk("B")], 5);
    s = reply(s, "A", yes(3), 1).state; // 4
    s = reply(s, "B", yes(1), 2).state; // needs 2, only 1 left
    expect(st(s, "B").status).toBe("WAITLISTED");
  });
  it("never splits a party: the guest is not seated without their plus-ones", () => {
    let s = setup([mk("A")], 2);
    s = reply(s, "A", yes(2), 1).state; // party of 3 > capacity 2
    expect(st(s, "A")).toMatchObject({ status: "WAITLISTED", seats: 0 });
  });
  it("VIPs get seats first even if they reply last; a bumped non-VIP is logged", () => {
    let s = setup([mk("A"), mk("B"), mk("V", true)], 2);
    s = reply(s, "A", yes(0), 1).state;
    s = reply(s, "B", yes(0), 2).state;
    expect([st(s, "A").status, st(s, "B").status]).toEqual(["ATTENDING", "ATTENDING"]);
    s = reply(s, "V", yes(0), 3).state;
    expect(st(s, "V").status).toBe("ATTENDING");
    expect(st(s, "A").status).toBe("ATTENDING"); // earlier non-VIP keeps the seat
    expect(st(s, "B").status).toBe("WAITLISTED"); // latest non-VIP is displaced
    expect(s.log.some((l) => l.type === "BUMPED" && l.guest_id === "B")).toBe(true);
  });
  it("VIPs are ordered among themselves by reply order", () => {
    let s = setup([mk("V1", true), mk("V2", true), mk("A")], 1);
    s = reply(s, "V2", yes(0), 1).state;
    s = reply(s, "V1", yes(0), 2).state;
    expect(st(s, "V2").status).toBe("ATTENDING");
    expect(st(s, "V1").status).toBe("WAITLISTED");
  });
  it("a smaller later party can use seats a larger earlier party could not (never split, never idle)", () => {
    let s = setup([mk("A"), mk("B"), mk("C")], 4);
    s = reply(s, "A", yes(2), 1).state; // 3 of 4
    s = reply(s, "B", yes(1), 2).state; // needs 2, only 1 left -> waitlist
    s = reply(s, "C", yes(0), 3).state; // needs 1 -> fits
    expect([st(s, "A").status, st(s, "B").status, st(s, "C").status]).toEqual(["ATTENDING", "WAITLISTED", "ATTENDING"]);
  });
  it("a decline promotes the waitlist (VIP first, then reply order) and logs PROMOTED", () => {
    let s = setup([mk("A"), mk("B"), mk("C"), mk("V", true)], 2);
    s = reply(s, "A", yes(0), 1).state;
    s = reply(s, "B", yes(0), 2).state;
    s = reply(s, "C", yes(0), 3).state; // waitlisted
    s = reply(s, "V", yes(0), 4).state; // takes a seat, B bumped -> waitlist [C, B]? order by seq: B(2) before C(3)
    expect(st(s, "V").status).toBe("ATTENDING");
    expect(st(s, "A").status).toBe("ATTENDING");
    expect([st(s, "B").status, st(s, "C").status]).toEqual(["WAITLISTED", "WAITLISTED"]);
    s = reply(s, "A", { attendance: "NO" }, 5).state;
    expect(st(s, "B").status).toBe("ATTENDING"); // earlier replier promoted first
    expect(st(s, "C").status).toBe("WAITLISTED");
    expect(s.log.some((l) => l.type === "PROMOTED" && l.guest_id === "B")).toBe(true);
  });
  it("an attending guest who raises their plus-ones beyond the room is moved to the waitlist, not over-seated", () => {
    let s = setup([mk("A"), mk("B")], 3);
    s = reply(s, "A", yes(0), 1).state;
    s = reply(s, "B", yes(1), 2).state; // 1 + 2 = 3, full
    s = reply(s, "A", yes(3), 3).state; // A now needs 4 > 3
    expect(summarize(s).seatsUsed).toBeLessThanOrEqual(3);
    expect(st(s, "A").status).toBe("WAITLISTED");
    expect(st(s, "B").status).toBe("ATTENDING");
  });
  it("a declined guest who later says yes gets a new position at the back", () => {
    let s = setup([mk("A"), mk("B")], 1);
    s = reply(s, "A", { attendance: "NO" }, 1).state;
    s = reply(s, "B", yes(0), 2).state;
    s = reply(s, "A", yes(0), 3).state;
    expect(st(s, "B").status).toBe("ATTENDING");
    expect(st(s, "A").status).toBe("WAITLISTED");
  });
  it("updating plus-ones keeps the original reply position", () => {
    let s = setup([mk("A"), mk("B")], 2);
    s = reply(s, "A", yes(0), 1).state;
    s = reply(s, "B", yes(0), 2).state;
    s = reply(s, "A", yes(0), 3).state; // re-confirm
    expect(st(s, "A").replySeq).toBe(1);
  });
});

describe("ambiguous replies", () => {
  it("first unclear reply needs exactly one clarification and keeps the guest PENDING", () => {
    let s = setup([mk("G1")]);
    const r = reply(s, "G1", { attendance: "MAYBE" }, 3);
    expect(r.outcome.kind).toBe("CLARIFICATION_NEEDED");
    s = r.state;
    expect(st(s, "G1")).toMatchObject({ status: "PENDING", clarification: "NEEDED" });
    expect(getDueActions(s, at(3)).filter((a) => a.kind === "CLARIFICATION")).toHaveLength(1);
    s = markEmailSent(s, "G1", "CLARIFICATION", at(4)).state;
    expect(st(s, "G1").clarification).toBe("REQUESTED");
    // never a second clarification
    expect(canContact(s, "G1", "CLARIFICATION", at(5)).allowed).toBe(false);
    expect(markEmailSent(s, "G1", "CLARIFICATION", at(5)).ok).toBe(false);
  });
  it("a second unclear reply before the clarification goes out does not use up the one clarification", () => {
    let s = setup([mk("G1")]);
    s = reply(s, "G1", { attendance: "MAYBE" }, 1).state;
    s = reply(s, "G1", { attendance: "UNCLEAR" }, 2).state;
    expect(st(s, "G1")).toMatchObject({ status: "PENDING", clarification: "NEEDED" });
  });
  it("still unclear AFTER the clarification => counted as not attending, never contacted again", () => {
    let s = setup([mk("G1")]);
    s = reply(s, "G1", { attendance: "MAYBE" }, 1).state;
    s = markEmailSent(s, "G1", "CLARIFICATION", at(2)).state;
    const r = reply(s, "G1", { attendance: "MAYBE" }, 3);
    expect(r.outcome.kind).toBe("DECLINED_UNCLEAR");
    s = r.state;
    expect(st(s, "G1")).toMatchObject({ status: "DECLINED", seats: 0, resolution: "UNCLEAR_AFTER_CLARIFICATION" });
    expect(getDueActions(s, at(20))).toEqual([]);
  });
  it("a clear answer to the clarification resolves it", () => {
    let s = setup([mk("G1")]);
    s = reply(s, "G1", { attendance: "MAYBE" }, 1).state;
    s = markEmailSent(s, "G1", "CLARIFICATION", at(2)).state;
    s = reply(s, "G1", yes(1), 3).state;
    expect(st(s, "G1")).toMatchObject({ status: "ATTENDING", seats: 2, clarification: "RESOLVED" });
  });
  it("never answers the clarification => counted as not attending at the deadline, flagged unclear (a non-VIP is not escalated)", () => {
    let s = setup([mk("N"), mk("V", true)]);
    for (const id of ["N", "V"]) {
      s = reply(s, id, { attendance: "MAYBE" }, 1).state;
      s = markEmailSent(s, id, "CLARIFICATION", at(2)).state;
    }
    s = closeWindow(s, at(45)).state;
    expect(st(s, "N")).toMatchObject({ status: "DECLINED", resolution: "UNCLEAR_UNRESOLVED", seats: 0, unclear: true });
    expect(s.escalations.map((e) => [e.guest_id, e.reason])).toEqual([["V", "VIP_UNCLEAR"]]);
  });
  it("an unclear follow-up after a clear answer does not erase the clear answer", () => {
    let s = setup([mk("G1")]);
    s = reply(s, "G1", yes(1), 1).state;
    const r = reply(s, "G1", { attendance: "MAYBE" }, 2);
    expect(r.outcome.kind).toBe("AMBIGUOUS_IGNORED");
    expect(st(r.state, "G1")).toMatchObject({ status: "ATTENDING", seats: 2, clarification: "NONE" });
  });
});

describe("opt-outs", () => {
  it("opt-out => no seats, DECLINED, and no further contact of ANY kind", () => {
    let s = setup([mk("G1"), mk("G2")]);
    const r = reply(s, "G1", { attendance: "OPT_OUT" }, 2);
    expect(r.outcome.kind).toBe("OPT_OUT");
    s = r.state;
    expect(st(s, "G1")).toMatchObject({ status: "DECLINED", optedOut: true, seats: 0 });
    for (const k of ["INITIAL", "REMINDER", "CLARIFICATION", "WAITLIST_NOTICE"] as const)
      expect(canContact(s, "G1", k, at(20)).allowed).toBe(false);
    expect(getDueActions(s, at(20)).some((a) => a.guest_id === "G1")).toBe(false);
    expect(markEmailSent(s, "G1", "REMINDER", at(20)).ok).toBe(false);
    expect(markEmailSent(s, "G1", "REMINDER", at(20)).state.log.some((l) => l.type === "CONTACT_BLOCKED")).toBe(true);
  });
  it("opt-out is terminal: later replies (even a yes) are rejected", () => {
    let s = setup([mk("G1")]);
    s = reply(s, "G1", { attendance: "OPT_OUT" }, 1).state;
    const r = reply(s, "G1", yes(1), 2);
    expect(r.outcome.ok).toBe(false);
    expect(st(r.state, "G1")).toMatchObject({ status: "DECLINED", optedOut: true });
  });
  it("an attending guest who opts out frees their seats and the waitlist moves up", () => {
    let s = setup([mk("A"), mk("B")], 2);
    s = reply(s, "A", yes(1), 1).state;
    s = reply(s, "B", yes(0), 2).state;
    expect(st(s, "B").status).toBe("WAITLISTED");
    s = reply(s, "A", { attendance: "OPT_OUT" }, 3).state;
    expect(st(s, "B").status).toBe("ATTENDING");
    expect(summarize(s).optedOut).toBe(1);
  });
  it("opt-out while a clarification is pending also stops the clarification", () => {
    let s = setup([mk("G1")]);
    s = reply(s, "G1", { attendance: "MAYBE" }, 1).state;
    s = reply(s, "G1", { attendance: "OPT_OUT" }, 2).state;
    expect(getDueActions(s, at(3))).toEqual([]);
  });
});

describe("declined guests are never contacted again", () => {
  it("no reminder / clarification / waitlist notice for DECLINED", () => {
    let s = setup([mk("G1")]);
    s = reply(s, "G1", { attendance: "NO" }, 1).state;
    for (const k of ["REMINDER", "CLARIFICATION", "WAITLIST_NOTICE", "INITIAL"] as const)
      expect(canContact(s, "G1", k, at(30)).allowed).toBe(false);
  });
});

describe("reply gating", () => {
  it("rejects replies before the campaign starts, from unknown guests, and after the deadline", () => {
    const pre = setup([mk("G1")], 10, false);
    expect(reply(pre, "G1", yes(0), 1).outcome.ok).toBe(false);
    const s = setup([mk("G1")]);
    expect(reply(s, "NOPE", yes(0), 1).outcome.ok).toBe(false);
    const late = reply(s, "G1", yes(0), 45); // exactly at the deadline = closed
    expect(late.outcome.ok).toBe(false);
    expect(st(late.state, "G1").status).toBe("PENDING");
    expect(late.state.log.at(-1)?.type).toBe("REPLY_REJECTED");
  });
  it("accepts a reply one minute before the deadline", () => {
    const s = reply(setup([mk("G1")]), "G1", yes(0), 44).state;
    expect(st(s, "G1").status).toBe("ATTENDING");
  });
  it("rejects replies after closeWindow, even if the clock is earlier", () => {
    let s = setup([mk("G1")]);
    s = closeWindow(s, at(10), { force: true }).state;
    expect(reply(s, "G1", yes(0), 11).outcome.ok).toBe(false);
  });
  it("finds a guest by email, case-insensitively", () => {
    const s = setup([mk("G1")]);
    const r = applyReply(s, { email: "G1@Example.COM" }, yes(0), at(1));
    expect(r.outcome.ok).toBe(true);
  });
});

describe("deadline + VIP non-response", () => {
  const build = () => {
    let s = setup([mk("V1", true), mk("V2", true), mk("V3", true), mk("V4", true), mk("N1"), mk("N2")]);
    s = reply(s, "V1", yes(1), 1).state; // attending
    s = reply(s, "V2", { attendance: "NO" }, 2).state; // declined
    // V3 never replies, V4 never replies; N1 never replies
    s = reply(s, "N2", yes(0), 3).state;
    return s;
  };
  it("cannot close before the deadline unless forced", () => {
    const s = build();
    expect(closeWindow(s, at(10)).ok).toBe(false);
    expect(closeWindow(s, at(10), { force: true }).ok).toBe(true);
  });
  it("non-responders become NO_REPLY; silent VIPs are escalated and not counted", () => {
    const { state: s } = closeWindow(build(), at(45));
    expect(st(s, "V3")).toMatchObject({ status: "NO_REPLY", seats: 0 });
    expect(st(s, "N1")).toMatchObject({ status: "NO_REPLY", seats: 0 });
    expect(s.escalations.map((e) => e.guest_id)).toEqual(["V3", "V4"]);
    expect(s.escalations.every((e) => e.reason === "VIP_NO_REPLY" && e.notified === false)).toBe(true);
    expect(summarize(s)).toMatchObject({ seatsUsed: 3, vipNoReply: ["V3", "V4"] });
  });
  it("a VIP who declined or attends is not escalated; a silent non-VIP is not escalated", () => {
    const { state: s } = closeWindow(build(), at(45));
    expect(s.escalations.some((e) => ["V1", "V2", "N1", "N2"].includes(e.guest_id))).toBe(false);
  });
  it("a silent VIP does not hold a seat that would otherwise go to someone else", () => {
    let s = setup([mk("V", true), mk("A"), mk("B")], 1);
    s = reply(s, "A", yes(0), 1).state;
    s = reply(s, "B", yes(0), 2).state;
    s = closeWindow(s, at(45)).state;
    expect(st(s, "A").status).toBe("ATTENDING");
    expect(st(s, "B").status).toBe("WAITLISTED");
    expect(st(s, "V").status).toBe("NO_REPLY");
  });
  it("closing twice does not duplicate escalations", () => {
    let s = closeWindow(build(), at(45)).state;
    s = closeWindow(s, at(50)).state;
    expect(s.escalations).toHaveLength(2);
  });
  it("after close nobody except the waitlist is due a message, and each waitlisted guest is told once", () => {
    let s = setup([mk("A"), mk("B"), mk("N")], 1);
    s = reply(s, "A", yes(0), 1).state;
    s = reply(s, "B", yes(0), 2).state;
    s = closeWindow(s, at(45)).state;
    expect(getDueActions(s, at(46))).toEqual([
      { guest_id: "A", kind: "CONFIRMATION" },
      { guest_id: "B", kind: "WAITLIST_NOTICE" },
    ]);
    s = markEmailSent(s, "B", "WAITLIST_NOTICE", at(46)).state;
    s = markEmailSent(s, "A", "CONFIRMATION", at(46)).state;
    expect(getDueActions(s, at(47))).toEqual([]);
    expect(markEmailSent(s, "B", "WAITLIST_NOTICE", at(47)).ok).toBe(false);
  });
});

describe("reminders", () => {
  it("first reminder after the gap, second after another gap, never a third", () => {
    let s = setup([mk("G1")]);
    expect(getDueActions(s, at(14))).toEqual([]);
    expect(getDueActions(s, at(15))).toEqual([{ guest_id: "G1", kind: "REMINDER" }]);
    s = markEmailSent(s, "G1", "REMINDER", at(15)).state;
    expect(getDueActions(s, at(29))).toEqual([]);
    expect(getDueActions(s, at(30))).toEqual([{ guest_id: "G1", kind: "REMINDER" }]);
    s = markEmailSent(s, "G1", "REMINDER", at(30)).state;
    expect(getDueActions(s, at(44))).toEqual([]);
    expect(canContact(s, "G1", "REMINDER", at(44)).reason).toMatch(/max 2/);
    expect(markEmailSent(s, "G1", "REMINDER", at(44)).ok).toBe(false);
  });
  it("a late first reminder still waits a full gap before the second", () => {
    let s = setup([mk("G1")]);
    s = markEmailSent(s, "G1", "REMINDER", at(20)).state;
    expect(getDueActions(s, at(34))).toEqual([]);
    expect(getDueActions(s, at(35))).toEqual([{ guest_id: "G1", kind: "REMINDER" }]);
  });
  it("guests who replied (any way) get no reminders", () => {
    let s = setup([mk("A"), mk("B"), mk("C")]);
    s = reply(s, "A", yes(0), 1).state;
    s = reply(s, "B", { attendance: "NO" }, 1).state;
    s = reply(s, "C", { attendance: "MAYBE" }, 1).state;
    expect(getDueActions(s, at(20)).filter((a) => a.kind === "REMINDER")).toEqual([]);
  });
  it("no reminder once the window has closed", () => {
    let s = setup([mk("G1")]);
    s = markEmailSent(s, "G1", "REMINDER", at(15)).state;
    s = markEmailSent(s, "G1", "REMINDER", at(30)).state;
    expect(canContact(setup([mk("G1")]), "G1", "REMINDER", at(46)).allowed).toBe(false);
  });
  it("the initial email is due for everyone not yet emailed, and only once", () => {
    let s = setup([mk("G1"), mk("G2")], 10, false);
    s = startCampaign(s, at(0));
    expect(getDueActions(s, at(0)).map((a) => a.kind)).toEqual(["INITIAL", "INITIAL"]);
    s = markEmailSent(s, "G1", "INITIAL", at(0)).state;
    expect(markEmailSent(s, "G1", "INITIAL", at(1)).ok).toBe(false);
  });
});

describe("dietary + final report", () => {
  it("counts each requirement for ATTENDING guests and plus-ones only", () => {
    let s = setup([mk("A"), mk("B"), mk("C"), mk("D")], 4);
    s = reply(s, "A", yes(1, { dietary: ["vegetarian"], plus_one_dietary: ["vegan"] }), 1).state; // 2 seats
    s = reply(s, "B", yes(0, { dietary: ["vegetarian", "nut-allergy"] }), 2).state; // 1 seat
    s = reply(s, "C", yes(0, { dietary: ["jain"] }), 3).state; // 1 seat -> full
    s = reply(s, "D", yes(0, { dietary: ["vegan"] }), 4).state; // waitlisted: must NOT count
    s = reply(s, "D", yes(0, { dietary: ["vegan"] }), 4).state;
    expect(summarize(s).dietary).toEqual({ vegetarian: 2, vegan: 1, "nut-allergy": 1, jain: 1 });
  });
  it("declined / opted-out guests contribute no dietary data", () => {
    let s = setup([mk("A")]);
    s = reply(s, "A", yes(0, { dietary: ["vegan"] }), 1).state;
    s = reply(s, "A", { attendance: "NO", dietary: ["vegan"] }, 2).state;
    expect(summarize(s).dietary).toEqual({});
  });
  it("produces the exact per-guest line format from the brief", () => {
    let s = setup([mk("G001"), mk("G002"), mk("G003"), mk("G004", true)], 3);
    s = reply(s, "G001", yes(1), 1).state;
    s = reply(s, "G002", { attendance: "NO" }, 2).state;
    s = reply(s, "G003", yes(1), 3).state; // needs 2, only 1 left
    s = closeWindow(s, at(45)).state;
    const rep = finalReport(s);
    expect(rep.lines.map(formatLine)).toEqual([
      "G001 | ATTENDING | 2",
      "G002 | DECLINED | 0",
      "G003 | WAITLISTED | 0",
      "G004 | NO_REPLY | 0",
    ]);
    expect(rep.totalHeadcount).toBe(2);
    expect(rep.escalations.map((e) => e.guest_id)).toEqual(["G004"]);
  });
});

describe("invariants (randomised)", () => {
  // deterministic PRNG so failures are reproducible
  const rng = (seed: number) => () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  it("never over-seats, never splits a party, waitlist only when it really does not fit", () => {
    for (let seed = 1; seed <= 300; seed++) {
      const r = rng(seed);
      const n = 3 + Math.floor(r() * 12);
      const cap = 1 + Math.floor(r() * 12);
      const guests = Array.from({ length: n }, (_, i) => mk(`G${i}`, r() < 0.3));
      let s = setup(guests, cap);
      for (let t = 1; t < 40; t++) {
        const g = guests[Math.floor(r() * n)].guest_id;
        const roll = r();
        const input: RsvpInput =
          roll < 0.55 ? yes(Math.floor(r() * 4))
          : roll < 0.7 ? { attendance: "NO" }
          : roll < 0.85 ? { attendance: "MAYBE" }
          : roll < 0.9 ? { attendance: "OPT_OUT" }
          : { attendance: "UNCLEAR" };
        s = reply(s, g, input, t).state;
        if (r() < 0.2) {
          const c = s.guests.find((x) => x.clarification === "NEEDED");
          if (c) s = markEmailSent(s, c.guest_id, "CLARIFICATION", at(t)).state;
        }
        const sum = summarize(s);
        expect(sum.seatsUsed).toBeLessThanOrEqual(cap);
        for (const x of s.guests) {
          if (x.status === "ATTENDING") expect(x.seats).toBe(1 + x.plusOnes);
          else expect(x.seats).toBe(0);
          if (x.status === "WAITLISTED") expect(1 + x.plusOnes).toBeGreaterThan(sum.seatsRemaining);
          if (x.optedOut) expect(x.status).toBe("DECLINED");
          if (x.status === "DECLINED") for (const k of ["INITIAL", "REMINDER", "CLARIFICATION", "WAITLIST_NOTICE"] as const)
            expect(canContact(s, x.guest_id, k, at(t)).allowed).toBe(false);
        }
      }
      // a waitlisted VIP implies no non-VIP seated whose seats the VIP could have used ... checked via determinism:
      const closed = closeWindow(s, at(45)).state;
      expect(summarize(closed).seatsUsed).toBeLessThanOrEqual(cap);
      for (const e of closed.escalations) {
        const g = closed.guests.find((x) => x.guest_id === e.guest_id)!;
        expect(g.vip).toBe(true);
        expect(e.reason === "VIP_NO_REPLY" ? g.status === "NO_REPLY" : g.unclear && g.status === "DECLINED").toBe(true);
      }
      // seats of any ATTENDING guest are never zero and DECLINED/NO_REPLY/PENDING guests never hold seats
      for (const g of closed.guests) if (g.status !== "ATTENDING") expect(g.seats).toBe(0);
    }
  });
  it("allocation depends only on the final answers + reply order, not on how many updates happened", () => {
    const guests = [mk("A"), mk("B"), mk("V", true)];
    let s1 = setup(guests, 3);
    s1 = reply(s1, "A", yes(1), 1).state;
    s1 = reply(s1, "B", yes(1), 2).state;
    s1 = reply(s1, "V", yes(0), 3).state;
    let s2 = setup(guests, 3);
    s2 = reply(s2, "A", yes(5), 1).state;
    s2 = reply(s2, "B", yes(0), 2).state;
    s2 = reply(s2, "V", yes(0), 3).state;
    s2 = reply(s2, "A", yes(1), 4).state;
    s2 = reply(s2, "B", yes(1), 5).state;
    expect(s1.guests.map((g) => [g.guest_id, g.status, g.seats])).toEqual(s2.guests.map((g) => [g.guest_id, g.status, g.seats]));
  });
});


// ======================= M3: the four agreed engine decisions =======================
describe("decision 1: missing plus-one info defaults to 0 but is flagged", () => {
  it("counts 0, flags it in the summary, and a stated 0 is NOT flagged", () => {
    let s = setup([mk("A"), mk("B")]);
    s = reply(s, "A", { attendance: "YES" }, 1).state;
    s = reply(s, "B", { attendance: "YES", plus_ones: 0 }, 2).state;
    expect(st(s, "A")).toMatchObject({ seats: 1, plusOnes: 0, plusOnesSpecified: false });
    expect(st(s, "B")).toMatchObject({ seats: 1, plusOnes: 0, plusOnesSpecified: true });
    expect(summarize(s).plusOnesUnspecified).toBe(1);
  });
});

describe("decision 2: VIPs with no valid response at the deadline are escalated (silent OR unresolved)", () => {
  it("escalates a silent VIP, a VIP unclear after clarification, and a VIP never clarified; not responders, not opt-outs", () => {
    const guests = [mk("V1", true), mk("V2", true), mk("V3", true), mk("V4", true), mk("V5", true), mk("V6", true), mk("N1")];
    let s = setup(guests);
    // V2: unclear -> clarification sent -> unclear again (resolved early as not attending)
    s = reply(s, "V2", { attendance: "MAYBE" }, 1).state;
    s = markEmailSent(s, "V2", "CLARIFICATION", at(2)).state;
    s = reply(s, "V2", { attendance: "UNCLEAR" }, 3).state;
    // V3: unclear, clarification sent, never answers
    s = reply(s, "V3", { attendance: "MAYBE" }, 4).state;
    s = markEmailSent(s, "V3", "CLARIFICATION", at(5)).state;
    // V4 attends, V5 declines, V6 opts out
    s = reply(s, "V4", yes(0), 6).state;
    s = reply(s, "V5", { attendance: "NO" }, 7).state;
    s = reply(s, "V6", { attendance: "OPT_OUT" }, 8).state;
    s = reply(s, "N1", { attendance: "MAYBE" }, 9).state; // non-VIP unclear
    s = closeWindow(s, at(45)).state;
    expect(s.escalations.map((e) => [e.guest_id, e.reason])).toEqual([
      ["V1", "VIP_NO_REPLY"], ["V2", "VIP_UNCLEAR"], ["V3", "VIP_UNCLEAR"],
    ]);
    expect(summarize(s)).toMatchObject({ vipNoReply: ["V1"], vipUnclear: ["V2", "V3"], seatsUsed: 1 });
  });
  it("a VIP who was unclear but later gave a clear answer is not escalated", () => {
    let s = setup([mk("V", true)]);
    s = reply(s, "V", { attendance: "MAYBE" }, 1).state;
    s = markEmailSent(s, "V", "CLARIFICATION", at(2)).state;
    s = reply(s, "V", { attendance: "UNCLEAR" }, 3).state; // unclear -> flagged, DECLINED
    s = reply(s, "V", yes(0), 10).state; // changes mind before the window closes
    expect(st(s, "V")).toMatchObject({ status: "ATTENDING", unclear: false });
    s = closeWindow(s, at(45)).state;
    expect(s.escalations).toEqual([]);
  });
});

describe("decision 3: no seat confirmations before final allocation", () => {
  it("neither CONFIRMATION nor WAITLIST_NOTICE can be sent or recorded while the window is open", () => {
    let s = setup([mk("A"), mk("B")], 1);
    s = reply(s, "A", yes(0), 1).state;
    s = reply(s, "B", yes(0), 2).state; // waitlisted
    for (const [id, kind] of [["A", "CONFIRMATION"], ["B", "WAITLIST_NOTICE"], ["B", "CONFIRMATION"], ["A", "WAITLIST_NOTICE"]] as const) {
      expect(canContact(s, id, kind, at(10)).allowed).toBe(false);
      expect(markEmailSent(s, id, kind, at(10)).ok).toBe(false);
    }
    expect(getDueActions(s, at(44)).filter((a) => a.kind === "CONFIRMATION" || a.kind === "WAITLIST_NOTICE")).toEqual([]);
  });
  it("replying does not make a confirmation due (no acknowledgement of the seat)", () => {
    let s = setup([mk("A")]);
    s = reply(s, "A", yes(0), 1).state;
    expect(getDueActions(s, at(1))).toEqual([]);
  });
  it("after the window closes: attending guests get one CONFIRMATION, waitlisted guests one WAITLIST_NOTICE, others nothing", () => {
    let s = setup([mk("A"), mk("B"), mk("C"), mk("D")], 1);
    s = reply(s, "A", yes(0), 1).state;
    s = reply(s, "B", yes(0), 2).state;
    s = reply(s, "C", { attendance: "NO" }, 3).state;
    s = closeWindow(s, at(45)).state;
    expect(getDueActions(s, at(46))).toEqual([
      { guest_id: "A", kind: "CONFIRMATION" },
      { guest_id: "B", kind: "WAITLIST_NOTICE" },
    ]);
    s = markEmailSent(s, "A", "CONFIRMATION", at(46)).state;
    expect(markEmailSent(s, "A", "CONFIRMATION", at(47)).ok).toBe(false); // only once
  });
});

describe("decision 4: unresolved replies count as not attending but keep an 'unclear' flag", () => {
  it("flag set after a second unclear reply, visible in the summary and final report, never confused with a real decline", () => {
    let s = setup([mk("A"), mk("B")]);
    s = reply(s, "A", { attendance: "MAYBE" }, 1).state;
    s = markEmailSent(s, "A", "CLARIFICATION", at(2)).state;
    s = reply(s, "A", { attendance: "MAYBE" }, 3).state;
    s = reply(s, "B", { attendance: "NO" }, 3).state;
    expect(st(s, "A")).toMatchObject({ status: "DECLINED", unclear: true, seats: 0 });
    expect(st(s, "B")).toMatchObject({ status: "DECLINED", unclear: false });
    expect(summarize(s).unclearCount).toBe(1);
    s = closeWindow(s, at(45)).state;
    expect(finalReport(s).lines.find((l) => l.guest_id === "A")).toMatchObject({ status: "DECLINED", seats: 0, unclear: true });
    expect(finalReport(s).lines.find((l) => l.guest_id === "B")).toMatchObject({ unclear: false });
  });
  it("the flag is cleared if the guest later gives a clear answer", () => {
    let s = setup([mk("A")]);
    s = reply(s, "A", { attendance: "MAYBE" }, 1).state;
    s = markEmailSent(s, "A", "CLARIFICATION", at(2)).state;
    s = reply(s, "A", { attendance: "MAYBE" }, 3).state;
    s = reply(s, "A", yes(1), 4).state;
    expect(st(s, "A")).toMatchObject({ status: "ATTENDING", unclear: false });
  });
});

describe("opt-outs after the window closes", () => {
  it("are honoured for contact but never change the final allocation", () => {
    let s = setup([mk("A"), mk("B")], 1);
    s = reply(s, "A", yes(0), 1).state;
    s = reply(s, "B", yes(0), 2).state; // waitlisted
    s = closeWindow(s, at(45)).state;
    const r = applyReply(s, { guest_id: "A" }, { attendance: "OPT_OUT" }, at(50));
    expect(r.outcome).toMatchObject({ ok: true, kind: "OPT_OUT" });
    s = r.state;
    expect(st(s, "A")).toMatchObject({ optedOut: true, status: "ATTENDING", seats: 1 }); // allocation frozen
    expect(st(s, "B").status).toBe("WAITLISTED"); // no promotion after the final report
    expect(canContact(s, "A", "CONFIRMATION", at(51)).allowed).toBe(false);
    expect(getDueActions(s, at(51)).some((a) => a.guest_id === "A")).toBe(false);
  });
  it("non-opt-out replies after close are still rejected", () => {
    let s = closeWindow(setup([mk("A")]), at(45)).state;
    expect(applyReply(s, { guest_id: "A" }, yes(0), at(50)).outcome.ok).toBe(false);
  });
});

describe("send failures", () => {
  it("stops offering an action after 3 failures and logs each one", () => {
    let s = setup([mk("G1")], 10, false);
    s = startCampaign(s, at(0));
    for (let i = 0; i < 3; i++) {
      expect(getDueActions(s, at(0)).map((a) => a.kind)).toEqual(["INITIAL"]);
      s = recordSendFailure(s, "G1", "INITIAL", at(0), "boom");
    }
    expect(getDueActions(s, at(1))).toEqual([]);
    expect(s.log.filter((l) => l.type === "SEND_FAILED")).toHaveLength(3);
  });
});
