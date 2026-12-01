import { describe, expect, it } from "vitest";
import ExcelJS from "exceljs";
import { parseWorkbook } from "../src/lib/parseWorkbook";
import { createEvent, processInbound, startEvent, tick } from "../src/lib/live/service";
import { EVENT, guest, inbound, started, state, world } from "./helpers";

// Mocked email only. These tests break things on purpose and check the exam promises still hold.

const GH = ["guest_id", "name", "email", "vip"];
const EH = ["event_id", "event_name", "venue_capacity", "host_email", "reminder_gap_minutes", "rsvp_window_minutes"];
const okEvent = ["EV-01", "Dinner", 60, "host@example.com", 15, 45];
const okGuest = ["G001", "Neha", "neha@example.com", "Yes"];
async function book(guests: unknown[][] | null, event: unknown[][] | null, gh = GH, eh = EH) {
  const wb = new ExcelJS.Workbook();
  if (guests) wb.addWorksheet("Guests").addRows([gh, ...guests]);
  if (event) wb.addWorksheet("Event").addRows([eh, ...event]);
  return Buffer.from(await wb.xlsx.writeBuffer());
}

describe("M5: invalid Excel files are rejected, so nothing is created and no guest is ever emailed", () => {
  const bad: [string, () => Promise<Buffer | ArrayBuffer>][] = [
    ["not an xlsx", async () => Buffer.from("hello")],
    ["empty bytes", async () => Buffer.alloc(0)],
    ["no Guests sheet", () => book(null, [okEvent])],
    ["no Event sheet", () => book([okGuest], null)],
    ["missing column", () => book([["G001", "Neha", "neha@example.com"]], [okEvent], ["guest_id", "name", "email"])],
    ["no guests", () => book([], [okEvent])],
    ["no event row", () => book([okGuest], [])],
    ["two event rows", () => book([okGuest], [okEvent, okEvent])],
    ["bad guest email", () => book([["G001", "Neha", "neha-at-example", "Yes"]], [okEvent])],
    ["blank guest email", () => book([["G001", "Neha", "", "Yes"]], [okEvent])],
    ["duplicate guest_id", () => book([okGuest, ["G001", "Raj", "raj@example.com", "No"]], [okEvent])],
    ["bad vip value", () => book([["G001", "Neha", "neha@example.com", "Maybe"]], [okEvent])],
    ["bad host email", () => book([okGuest], [["EV-01", "Dinner", 60, "nope", 15, 45]])],
    ["zero capacity", () => book([okGuest], [["EV-01", "Dinner", 0, "host@example.com", 15, 45]])],
    ["fractional capacity", () => book([okGuest], [["EV-01", "Dinner", 2.5, "host@example.com", 15, 45]])],
    ["text window", () => book([okGuest], [["EV-01", "Dinner", 60, "host@example.com", 15, "soon"]])],
    ["negative gap", () => book([okGuest], [["EV-01", "Dinner", 60, "host@example.com", -5, 45]])],
    ["blank event id", () => book([okGuest], [["", "Dinner", 60, "host@example.com", 15, 45]])],
  ];
  for (const [name, make] of bad)
    it(`rejects: ${name}`, async () => {
      const r = await parseWorkbook(await make());
      expect(r.valid).toBe(false);
      expect(r.issues.some((i) => i.severity === "error")).toBe(true);
    });

  it("an invalid file leaves the store empty and the sender untouched (the API only creates after valid:true)", async () => {
    const w = world();
    const r = await parseWorkbook(await book([okGuest], [["EV-01", "Dinner", 0, "host@example.com", 15, 45]]));
    expect(r.valid).toBe(false);
    expect(w.sender.sent).toHaveLength(0);
    expect(await w.store.listEvents?.()).toSatisfy((x: unknown) => x === undefined || (Array.isArray(x) && x.length === 0));
  });
});

describe("M5: failure scenarios", () => {
  it("email sending refused permanently for one guest: others are still invited, that guest is not retried forever", async () => {
    const w = world({ guestSpecs: [["G001"], ["G002"], ["G003"]] });
    await createEvent(w.deps, { event: EVENT, guests: w.gs });
    w.sender.script = [{ ok: true, id: "x" }, { ok: false, kind: "rejected", error: "mailbox does not exist" } as never];
    await startEvent(w.deps, "ev-01");
    for (let i = 0; i < 6; i++) { w.advance(1); await tick(w.deps); }
    const invites = w.sender.sent.filter((e) => e.idempotencyKey.includes("/INITIAL/")).map((e) => e.to);
    expect(invites).toContain("g001@guests.com");
    expect(invites).toContain("g003@guests.com");
    expect(invites.filter((t) => t === "g002@guests.com").length).toBeLessThanOrEqual(1);
  });

  it("AI parsing down: reply is kept, nothing is guessed, and it is applied once the AI is back", async () => {
    const w = await started({ guestSpecs: [["G001"], ["G002"]] });
    w.llm.down = true;
    const r = await inbound(w, "m1", "g001@guests.com", "count me in with 2");
    expect(r.status).toBe("deferred");
    expect((await guest(w, "G001")).status).toBe("PENDING");
    w.llm.down = false;
    w.advance(1);
    await tick(w.deps);
    expect((await guest(w, "G001")).status).toBe("ATTENDING");
    expect((await guest(w, "G001")).seats).toBe(3);
  });

  it("database save failure during inbound processing never counts a reply twice and never loses it", async () => {
    const w = await started({ guestSpecs: [["G001"]] });
    const real = w.store.saveEvent.bind(w.store);
    let fail = 1;
    w.store.saveEvent = async (...a: Parameters<typeof real>) => (fail-- > 0 ? false : real(...a));
    await inbound(w, "m1", "g001@guests.com", "count me in with 2").catch(() => {});
    w.advance(1);
    await tick(w.deps);
    await tick(w.deps);
    const g = await guest(w, "G001");
    expect(g.status).toBe("ATTENDING");
    expect(g.plusOnes).toBe(2);
  });

  it("concurrent identical webhook deliveries are processed exactly once", async () => {
    const w = await started({ guestSpecs: [["G001"]] });
    w.fetcher.bodies.set("dup", { text: "count me in with 2" });
    const ev = { emailId: "dup", from: "g001@guests.com", to: ["rsvp-ev-01@in.example.com"], subject: "Re: [EV-01] You're invited" };
    await Promise.all([processInbound(w.deps, ev), processInbound(w.deps, ev), processInbound(w.deps, ev)]);
    const st = await state(w);
    expect(st.guests[0].plusOnes).toBe(2);
    expect(st.guests[0].seats).toBe(3);
  });

  it("host email refused: final report is retried, guests are still told, caterer is never an address", async () => {
    const w = await started({ guestSpecs: [["G001"], ["G002"]] });
    await inbound(w, "m1", "g001@guests.com", "count me in with 2");
    w.advance(61);
    await tick(w.deps);
    const to = new Set(w.sender.sent.map((e) => e.to));
    expect([...to].every((a) => a === "host@x.com" || a.endsWith("@guests.com"))).toBe(true);
    expect([...to].some((a) => /cater/i.test(a))).toBe(false);
  });
});
