import { describe, expect, it } from "vitest";
import {
  applyReply, canContact, canSendHost, closeWindow, createEngine, finalReport, formatLine, getDueActions, getDueHostActions, isAllowedRecipient,
  isFinal, markEmailSent, markHostEmailSent, markUndeliverable, recordHostSendFailure, startCampaign, summarize,
} from "../src/lib/engine/engine";
import type { EngineState, RsvpInput } from "../src/lib/engine/types";
import {
  clarificationEmail, confirmationEmail, escalationEmail, finalHeadcountEmail, invitationEmail, reminderEmail, waitlistEmail,
} from "../src/lib/live/templates";

const MIN = 60_000;
const T0 = 1_000_000_000_000;
const at = (min: number) => T0 + min * MIN;
const EVENT = { event_id: "EV-01", event_name: "Dinner", venue_capacity: 10, host_email: "host@example.com", reminder_gap_minutes: 15, rsvp_window_minutes: 45 };
type G = { guest_id: string; name: string; email: string; vip: boolean };
const mk = (id: string, vip = false): G => ({ guest_id: id, name: `Guest ${id}`, email: `${id.toLowerCase()}@example.com`, vip });
function setup(guests: G[], capacity = 10): EngineState {
  let s = createEngine({ event: { ...EVENT, venue_capacity: capacity }, guests });
  s = startCampaign(s, at(0));
  for (const g of guests) s = markEmailSent(s, g.guest_id, "INITIAL", at(0)).state;
  return s;
}
const yes = (plus = 0, extra: Partial<RsvpInput> = {}): RsvpInput => ({ attendance: "YES", plus_ones: plus, ...extra });
const reply = (s: EngineState, id: string, input: unknown, min: number) => applyReply(s, { guest_id: id }, input, at(min)).state;
const close = (s: EngineState) => closeWindow(s, at(45)).state;
const st = (s: EngineState, id: string) => s.guests.find((g) => g.guest_id === id)!;

describe("final allocation is frozen before anything is sent", () => {
  it("is not final while open; closing settles statuses and finalizes in one step", () => {
    let s = setup([mk("G1"), mk("G2")]);
    s = reply(s, "G1", yes(1), 1);
    expect(isFinal(s)).toBe(false);
    expect(s.finalizedAt).toBeNull();
    s = close(s);
    expect(isFinal(s)).toBe(true);
    expect(s.finalizedAt).toBe(at(45));
    expect(st(s, "G1").status).toBe("ATTENDING");
    expect(st(s, "G2").status).toBe("NO_REPLY");
    expect(s.log.some((l) => l.type === "FINALIZED")).toBe(true);
  });
  it("confirmations, waitlist notices and host emails are all impossible before finalisation", () => {
    let s = setup([mk("G1"), mk("G2"), mk("V", true)], 2);
    s = reply(s, "G1", yes(0), 1);
    s = reply(s, "G2", yes(0), 2);
    s = reply(s, "V", yes(0), 3); // VIP bumps G2 for now
    expect(canContact(s, "V", "CONFIRMATION", at(10))).toMatchObject({ allowed: false });
    expect(canContact(s, "G2", "WAITLIST_NOTICE", at(10))).toMatchObject({ allowed: false });
    expect(getDueActions(s, at(44)).some((a) => a.kind === "CONFIRMATION" || a.kind === "WAITLIST_NOTICE")).toBe(false);
    expect(getDueHostActions(s)).toEqual([]);
    expect(canSendHost(s, "FINAL_REPORT")).toMatchObject({ allowed: false });
  });
  it("a state that says closed but has no closedAt/finalizedAt is NOT final (nothing may go out)", () => {
    const s = { ...setup([mk("G1")]), closed: true, closedAt: null, finalizedAt: undefined } as EngineState;
    expect(isFinal(s)).toBe(false);
    expect(getDueHostActions(s)).toEqual([]);
  });
  it("older stored states (closed with closedAt, no finalizedAt field) still work", () => {
    const s = close(reply(setup([mk("G1")]), "G1", yes(0), 1));
    const legacy = { ...s } as EngineState;
    delete legacy.finalizedAt;
    expect(isFinal(legacy)).toBe(true);
    expect(canContact(legacy, "G1", "CONFIRMATION", at(50)).allowed).toBe(true);
  });
  it("after finalisation exactly the seated guests get CONFIRMATION and the unseated get WAITLIST_NOTICE", () => {
    let s = setup([mk("A"), mk("B"), mk("C"), mk("D"), mk("E")], 3);
    s = reply(s, "A", yes(0), 1);      // 1 seat
    s = reply(s, "B", yes(2), 2);      // 3 seats -> does not fit after A
    s = reply(s, "C", yes(0), 3);      // fits
    s = reply(s, "D", { attendance: "NO" }, 4);
    s = close(s);
    const due = getDueActions(s, at(46)).map((a) => `${a.guest_id}:${a.kind}`).sort();
    expect(due).toEqual(["A:CONFIRMATION", "B:WAITLIST_NOTICE", "C:CONFIRMATION"]); // D declined, E no reply
  });
  it("a guest who opts out after the deadline gets no confirmation, but their seat is unchanged", () => {
    let s = reply(setup([mk("A")]), "A", yes(1), 1);
    s = close(s);
    s = applyReply(s, { guest_id: "A" }, { attendance: "OPT_OUT" }, at(50)).state;
    expect(canContact(s, "A", "CONFIRMATION", at(51))).toMatchObject({ allowed: false });
    expect(st(s, "A")).toMatchObject({ status: "ATTENDING", seats: 2 });
  });
  it("an undeliverable address never gets a confirmation or waitlist notice attempted", () => {
    let s = reply(setup([mk("A")]), "A", yes(0), 1);
    s = markUndeliverable(s, "A", at(2), "bounced");
    s = close(s);
    expect(getDueActions(s, at(46))).toEqual([]);
  });
  it("sending a confirmation twice is refused by the engine", () => {
    let s = close(reply(setup([mk("A")]), "A", yes(0), 1));
    s = markEmailSent(s, "A", "CONFIRMATION", at(46)).state;
    expect(markEmailSent(s, "A", "CONFIRMATION", at(47))).toMatchObject({ ok: false, reason: "confirmation already sent" });
    expect(getDueActions(s, at(48))).toEqual([]);
  });
});

describe("allocation order follows when replies ARRIVED, not when they were processed", () => {
  it("a reply that was processed late (retry queue, slow AI) keeps its place", () => {
    let s = setup([mk("A"), mk("B"), mk("C")], 2);
    s = reply(s, "B", yes(0), 5); // processed first, arrived at 5
    s = reply(s, "C", yes(0), 6);
    s = reply(s, "A", yes(0), 3); // processed last but arrived FIRST
    s = close(s);
    expect(st(s, "A").status).toBe("ATTENDING");
    expect(st(s, "B").status).toBe("ATTENDING");
    expect(st(s, "C").status).toBe("WAITLISTED");
  });
  it("VIPs still come first regardless of arrival time", () => {
    let s = setup([mk("A"), mk("V", true)], 1);
    s = reply(s, "A", yes(0), 1);
    s = reply(s, "V", yes(0), 40);
    expect(st(s, "V").status).toBe("ATTENDING");
    expect(st(s, "A").status).toBe("WAITLISTED");
  });
  it("equal arrival times fall back to processing order, deterministically", () => {
    let s = setup([mk("A"), mk("B")], 1);
    s = reply(s, "A", yes(0), 5);
    s = reply(s, "B", yes(0), 5);
    expect(st(s, "A").status).toBe("ATTENDING");
    expect(st(s, "B").status).toBe("WAITLISTED");
  });
  it("changing a YES later does not lose the original place in the queue", () => {
    let s = setup([mk("A"), mk("B")], 2);
    s = reply(s, "A", yes(0), 1);
    s = reply(s, "B", yes(0), 2);
    s = reply(s, "A", yes(0), 30); // A confirms again
    s = reply(s, "A", yes(1), 31); // and adds a plus-one: A needs 2 seats. A is still considered FIRST (original place), so A gets both seats
    expect(st(s, "A")).toMatchObject({ status: "ATTENDING", seats: 2 });
    expect(st(s, "B").status).toBe("WAITLISTED"); // had A lost its place, B would have been seated and A (2 seats) would not fit after them
  });
});

describe("host email gate", () => {
  it("escalations first, then the one final report, each exactly once", () => {
    let s = setup([mk("V1", true), mk("V2", true), mk("G")]);
    s = reply(s, "G", yes(0), 1);
    s = close(s);
    expect(getDueHostActions(s)).toEqual([
      { kind: "ESCALATION", guest_id: "V1" }, { kind: "ESCALATION", guest_id: "V2" }, { kind: "FINAL_REPORT" },
    ]);
    s = markHostEmailSent(s, "ESCALATION", "V1", at(46)).state;
    s = markHostEmailSent(s, "FINAL_REPORT", undefined, at(46)).state;
    expect(getDueHostActions(s)).toEqual([{ kind: "ESCALATION", guest_id: "V2" }]);
    expect(st(s, "V1")).toBeDefined();
    expect(s.escalations.find((e) => e.guest_id === "V1")).toMatchObject({ notified: true, notifiedAt: at(46) });
    expect(s.hostReportSentAt).toBe(at(46));
    expect(markHostEmailSent(s, "FINAL_REPORT", undefined, at(47))).toMatchObject({ ok: false, reason: "final headcount already sent" });
    expect(markHostEmailSent(s, "ESCALATION", "V1", at(47))).toMatchObject({ ok: false });
    expect(markHostEmailSent(s, "ESCALATION", "NOPE", at(47))).toMatchObject({ ok: false, reason: "no such escalation" });
  });
  it("a failing host email is attempted 3 times and then stops; the others are unaffected", () => {
    let s = close(setup([mk("V1", true), mk("G")]));
    for (let i = 0; i < 3; i++) s = recordHostSendFailure(s, "ESCALATION", "V1", at(46), "boom");
    expect(getDueHostActions(s)).toEqual([{ kind: "FINAL_REPORT" }]);
  });
  it("only VIPs with no valid response are escalated: not a VIP who declined, not an opted-out VIP", () => {
    let s = setup([mk("V1", true), mk("V2", true), mk("V3", true), mk("V4", true)]);
    s = reply(s, "V1", { attendance: "NO" }, 1);
    s = reply(s, "V2", { attendance: "OPT_OUT" }, 2);
    s = reply(s, "V3", yes(0), 3);
    s = close(s);
    expect(s.escalations.map((e) => e.guest_id)).toEqual(["V4"]);
  });
  it("a VIP who stays unclear after clarification is escalated and NOT counted as attending", () => {
    let s = setup([mk("V", true)]);
    s = reply(s, "V", { attendance: "MAYBE" }, 1);
    s = markEmailSent(s, "V", "CLARIFICATION", at(2)).state;
    s = reply(s, "V", { attendance: "UNCLEAR" }, 3);
    s = close(s);
    expect(st(s, "V")).toMatchObject({ status: "DECLINED", seats: 0, unclear: true });
    expect(s.escalations[0]).toMatchObject({ guest_id: "V", reason: "VIP_UNCLEAR" });
    expect(summarize(s).seatsUsed).toBe(0);
  });
  it("only the host and listed guests are allowed recipients (case-insensitive); anything else, e.g. a caterer, is not", () => {
    const s = setup([mk("G1")]);
    expect(isAllowedRecipient(s, "HOST@example.com")).toBe(true);
    expect(isAllowedRecipient(s, " g1@example.com ")).toBe(true);
    expect(isAllowedRecipient(s, "caterer@example.com")).toBe(false);
    expect(isAllowedRecipient(s, "g1@example.com.evil.com")).toBe(false);
    expect(isAllowedRecipient(s, "")).toBe(false);
  });
});

describe("final report data", () => {
  const build = () => {
    let s = setup([mk("G001"), mk("G002"), mk("G003"), mk("G004", true), mk("G005"), mk("G006")], 4);
    s = reply(s, "G001", yes(1, { dietary: ["vegan"], plus_one_dietary: ["gluten-free"] }), 1); // 2 seats
    s = reply(s, "G002", { attendance: "NO" }, 2);
    s = reply(s, "G003", yes(2, { dietary: ["vegetarian"] }), 3); // 3 seats, does not fit after G001 (2 of 4 used, 2 left)
    s = reply(s, "G005", yes(0, { dietary: ["vegan"] }), 4); // fits: 3 of 4
    s = reply(s, "G006", { attendance: "MAYBE" }, 5);
    s = markEmailSent(s, "G006", "CLARIFICATION", at(6)).state;
    s = reply(s, "G006", { attendance: "UNCLEAR" }, 7);
    return close(s);
  };
  it("lines are exactly 'ID | STATUS | seats', one per guest in sheet order", () => {
    const r = finalReport(build());
    expect(r.lines.map(formatLine)).toEqual([
      "G001 | ATTENDING | 2", "G002 | DECLINED | 0", "G003 | WAITLISTED | 0", "G004 | NO_REPLY | 0", "G005 | ATTENDING | 1", "G006 | DECLINED | 0",
    ]);
  });
  it("totals include plus-ones; dietary counts only seated people (guest + plus-one)", () => {
    const r = finalReport(build());
    expect(r).toMatchObject({ totalHeadcount: 3, capacity: 4, seatsRemaining: 1 });
    expect(r.dietary).toEqual({ vegan: 2, "gluten-free": 1 }); // G003's vegetarian is on the waitlist: not counted
  });
  it("unclear is never counted as attending and is visible to the host; VIP no-reply is escalated", () => {
    const r = finalReport(build());
    expect(r.unclear.map((u) => u.guest_id)).toEqual(["G006"]);
    expect(r.lines.find((l) => l.guest_id === "G006")).toMatchObject({ status: "DECLINED", seats: 0, unclear: true });
    expect(r.escalations.map((e) => `${e.guest_id}:${e.reason}`)).toEqual(["G004:VIP_NO_REPLY"]);
    expect(r.waitlisted).toEqual([{ guest_id: "G003", name: "Guest G003", vip: false, partySize: 3 }]);
    expect(r.noReply.map((n) => n.guest_id)).toEqual(["G004"]);
  });
  it("reports undeliverable guests and seated guests whose plus-ones were never stated", () => {
    let s = setup([mk("A"), mk("B"), mk("C")]);
    s = reply(s, "A", { attendance: "YES" }, 1); // plus_ones missing
    s = markUndeliverable(s, "B", at(2), "bounced");
    const r = finalReport(close(s));
    expect(r.plusOnesUnspecified).toEqual(["A"]);
    expect(r.undeliverable.map((u) => u.guest_id)).toContain("B");
  });
  it("capacity is never exceeded, however many plus-ones", () => {
    let s = setup([mk("A"), mk("B"), mk("C"), mk("D")], 5);
    s = reply(s, "A", yes(3), 1); // 4
    s = reply(s, "B", yes(3), 2); // 4 -> no
    s = reply(s, "C", yes(0), 3); // 1 -> fits (5)
    s = reply(s, "D", yes(0), 4); // no seat left
    expect(finalReport(close(s)).totalHeadcount).toBe(5);
    expect(finalReport(close(s)).lines.map(formatLine)).toEqual(["A | ATTENDING | 4", "B | WAITLISTED | 0", "C | ATTENDING | 1", "D | WAITLISTED | 0"]);
  });
});

describe("email templates", () => {
  const s0 = close(
    ((): EngineState => {
      let s = setup([mk("G001"), mk("G002"), mk("G003"), mk("V", true), mk("G004")], 4);
      s = reply(s, "G001", yes(1, { dietary: ["vegan"] }), 1); // 2 seats
      s = reply(s, "G002", yes(0), 2); // 1 seat
      s = reply(s, "G003", { attendance: "NO" }, 3);
      s = reply(s, "G004", yes(2), 4); // 3 seats: does not fit in the 1 left
      return s;
    })(),
  );
  const cfg = s0.config;
  const rep = finalReport(s0);

  it("final headcount: subject, exact guest lines, total, dietary; plain text and HTML agree", () => {
    const e = finalHeadcountEmail(cfg, rep);
    expect(e.subject).toBe("[EV-01] Final headcount");
    const lineRe = /^[A-Za-z0-9_-]+ \| (PENDING|ATTENDING|DECLINED|WAITLISTED|NO_REPLY) \| \d+$/;
    const guestLines = e.text.split("\n").filter((l) => lineRe.test(l));
    expect(guestLines).toEqual(["G001 | ATTENDING | 2", "G002 | ATTENDING | 1", "G003 | DECLINED | 0", "V | NO_REPLY | 0", "G004 | WAITLISTED | 0"]);
    expect(e.text).toContain("Total headcount including plus-ones: 3 (venue capacity 4, 1 seat free).");
    expect(e.text).toMatch(/vegan: 1/);
    expect(e.html).toContain("G001 | ATTENDING | 2");
    expect(e.html).toContain("<pre");
  });
  it("final headcount says 'None stated' when nobody has a dietary requirement", () => {
    const e = finalHeadcountEmail(cfg, { ...rep, dietary: {} });
    expect(e.text).toContain("None stated");
  });
  it("notes never look like guest lines and say the caterer was not contacted", () => {
    const e = finalHeadcountEmail(cfg, rep, { unprocessedOnTime: ["G002"] });
    const notes = e.text.slice(e.text.indexOf("Notes:"));
    expect(notes.split("\n").some((l) => /\| (ATTENDING|DECLINED|WAITLISTED|NO_REPLY) \|/.test(l))).toBe(false);
    expect(notes).toMatch(/not contacted the caterer/);
    expect(notes).toMatch(/arrived before the deadline but could not be processed in time/);
    expect(notes).toMatch(/ESCALATION/);
  });
  it("escalation: subject '[EV-01] ESCALATION [G004]', says not counted, never mentions contacting the caterer as done", () => {
    const g = s0.guests.find((x) => x.guest_id === "V")!;
    const e = escalationEmail(cfg, s0.escalations[0], g, rep);
    expect(e.subject).toBe("[EV-01] ESCALATION [V]");
    expect(e.text).toMatch(/NOT counted in the headcount/);
    expect(e.text).toMatch(/has not replied/);
    const unclear = escalationEmail(cfg, { ...s0.escalations[0], reason: "VIP_UNCLEAR" }, g, rep);
    expect(unclear.text).toMatch(/never gave a clear answer/);
  });
  it("confirmation: seat count, dietary, no reply needed", () => {
    const g = s0.guests.find((x) => x.guest_id === "G001")!;
    const e = confirmationEmail(cfg, g);
    expect(e.subject).toBe("[EV-01] Your seat is confirmed: Dinner");
    expect(e.text).toMatch(/Seats reserved: 2 \(you and 1 guest\)/);
    expect(e.text).toMatch(/vegan/);
    expect(e.text).toMatch(/no reply is needed/);
    const solo = confirmationEmail(cfg, s0.guests.find((x) => x.guest_id === "G002")!);
    expect(solo.text).toMatch(/Seats reserved: 1 \(just you\)/);
  });
  it("waitlist: says plainly there is NO seat and not to come unless the host calls", () => {
    let s = setup([mk("A"), mk("B")], 1);
    s = reply(s, "A", yes(0), 1);
    s = reply(s, "B", yes(2), 2);
    s = close(s);
    const e = waitlistEmail(s.config, st(s, "B"));
    expect(e.subject).toBe("[EV-01] You are on the waitlist: Dinner");
    expect(e.text).toMatch(/WAITLIST/);
    expect(e.text).toMatch(/do not have a seat/);
    expect(e.text).toMatch(/do not plan to attend unless the host contacts you directly/);
    expect(e.text).toMatch(/not enough seats left for you and your 2 guests \(3 people in all\)/);
    expect(e.text).not.toMatch(/venue is full/);
  });
  it("every email starts its subject with the event id in brackets", () => {
    const g = st(s0, "G001");
    const all = [
      invitationEmail(cfg, g), reminderEmail(cfg, g, 1), reminderEmail(cfg, g, 2), clarificationEmail(cfg, g),
      confirmationEmail(cfg, g), waitlistEmail(cfg, g), finalHeadcountEmail(cfg, rep), escalationEmail(cfg, s0.escalations[0], st(s0, "V"), rep),
    ];
    for (const e of all) expect(e.subject.startsWith("[EV-01] ")).toBe(true);
  });
  it("user-controlled text cannot inject HTML or extra header lines", () => {
    let s = setup([{ guest_id: "G1\nBcc: x@evil.com", name: "<script>alert(1)</script>\r\nBcc: y@evil.com", email: "g1@example.com", vip: true }]);
    s = close(s);
    const r = finalReport(s);
    const e = finalHeadcountEmail(s.config, r);
    const esc = escalationEmail(s.config, s.escalations[0], s.guests[0], r);
    for (const m of [e, esc]) {
      expect(m.subject).not.toMatch(/[\r\n]/);
      expect(m.html).not.toContain("<script>");
    }
    expect(esc.subject).toBe("[EV-01] ESCALATION [G1 Bcc: x@evil.com]");
    expect(e.text.split("\n").filter((l) => /^G1/.test(l))).toEqual(["G1 Bcc: x@evil.com | NO_REPLY | 0"]);
  });
});
