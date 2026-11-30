import { describe, it, expect } from "vitest";
import ExcelJS from "exceljs";
import fs from "node:fs";
import { parseWorkbook, isValidEmail } from "../src/lib/parseWorkbook";

type Opts = { guests?: unknown[][] | null; event?: unknown[][] | null; guestHeader?: string[]; eventHeader?: string[] };
const GH = ["guest_id", "name", "email", "vip"];
const EH = ["event_id", "event_name", "venue_capacity", "host_email", "reminder_gap_minutes", "rsvp_window_minutes"];
const goodEvent = [["EV-01", "Dinner", 60, "host@example.com", 15, 45]];
const goodGuests = [["G001", "Neha", "neha@example.com", "Yes"], ["G002", "Raj", "raj@example.com", "No"]];

async function build(o: Opts) {
  const wb = new ExcelJS.Workbook();
  if (o.guests !== null) wb.addWorksheet("Guests").addRows([o.guestHeader ?? GH, ...(o.guests ?? goodGuests)]);
  if (o.event !== null) wb.addWorksheet("Event").addRows([o.eventHeader ?? EH, ...(o.event ?? goodEvent)]);
  return Buffer.from(await wb.xlsx.writeBuffer());
}
const errs = (r: Awaited<ReturnType<typeof parseWorkbook>>) => r.issues.filter((i) => i.severity === "error").map((i) => i.message);

describe("provided template", () => {
  it("parses and validates", async () => {
    const r = await parseWorkbook(fs.readFileSync("public/samples/BasilBrass_Input_Template.xlsx"));
    expect(r.valid).toBe(true);
    expect(r.guests).toHaveLength(1);
    expect(r.guests[0]).toMatchObject({ guest_id: "G001", vip: true });
    expect(r.event).toMatchObject({ event_id: "EV-01", venue_capacity: 60, host_email: "host@example.com" });
  });
});

describe("validation", () => {
  it("accepts a good file", async () => {
    const r = await parseWorkbook(await build({}));
    expect(r.valid).toBe(true);
    expect(r.guests.filter((g) => g.vip)).toHaveLength(1);
  });
  it("rejects non-xlsx bytes", async () => {
    const r = await parseWorkbook(Buffer.from("not an excel file"));
    expect(r.valid).toBe(false);
  });
  it("flags missing Guests sheet", async () => {
    const r = await parseWorkbook(await build({ guests: null }));
    expect(r.valid).toBe(false);
    expect(errs(r).join()).toMatch(/"Guests" is missing/);
  });
  it("flags missing Event sheet", async () => {
    const r = await parseWorkbook(await build({ event: null }));
    expect(errs(r).join()).toMatch(/"Event" is missing/);
  });
  it("flags empty guest list", async () => {
    const r = await parseWorkbook(await build({ guests: [] }));
    expect(errs(r).join()).toMatch(/guest list is empty/);
  });
  it("flags missing guest columns", async () => {
    const r = await parseWorkbook(await build({ guestHeader: ["guest_id", "name", "vip"] }));
    expect(errs(r).join()).toMatch(/Missing column\(s\): email/);
  });
  it("flags guest with no email and invalid email", async () => {
    const r = await parseWorkbook(await build({ guests: [["G001", "A", "", "No"], ["G002", "B", "bad@", "No"], ["G003", "C", "c@x.com", "No"]] }));
    expect(errs(r)).toHaveLength(2);
    expect(r.guests.map((g) => g.hasError)).toEqual([true, true, false]);
  });
  it("flags duplicate guest_id, bad vip, missing name", async () => {
    const r = await parseWorkbook(await build({ guests: [["G001", "A", "a@x.com", "Maybe"], ["G001", "", "b@x.com", "No"]] }));
    const e = errs(r).join("|");
    expect(e).toMatch(/Duplicate guest_id/);
    expect(e).toMatch(/vip must be Yes or No/);
    expect(e).toMatch(/has no name/);
  });
  it("warns (not errors) on duplicate email", async () => {
    const r = await parseWorkbook(await build({ guests: [["G001", "A", "a@x.com", "No"], ["G002", "B", "A@x.com", "No"]] }));
    expect(r.valid).toBe(true);
    expect(r.issues.some((i) => i.severity === "warning" && /also used/.test(i.message))).toBe(true);
  });
  it("flags missing host email and invalid host email", async () => {
    let r = await parseWorkbook(await build({ event: [["EV-01", "D", 60, "", 15, 45]] }));
    expect(errs(r).join()).toMatch(/host_email is empty/);
    r = await parseWorkbook(await build({ event: [["EV-01", "D", 60, "nope", 15, 45]] }));
    expect(errs(r).join()).toMatch(/not a valid email/);
  });
  it("flags empty event sheet and multiple event rows", async () => {
    let r = await parseWorkbook(await build({ event: [] }));
    expect(errs(r).join()).toMatch(/no event row/);
    r = await parseWorkbook(await build({ event: [...goodEvent, ...goodEvent] }));
    expect(errs(r).join()).toMatch(/exactly one event row/);
  });
  it("flags non-numeric / non-positive numbers", async () => {
    const r = await parseWorkbook(await build({ event: [["EV-01", "D", "sixty", "h@x.com", 0, -5]] }));
    expect(errs(r)).toHaveLength(3);
  });
  it("warns when capacity < guests and when gap >= window", async () => {
    const r = await parseWorkbook(await build({ event: [["EV-01", "D", 1, "h@x.com", 45, 45]] }));
    expect(r.valid).toBe(true);
    expect(r.issues.filter((i) => i.severity === "warning")).toHaveLength(2);
  });
  it("reads mailto hyperlink cells", async () => {
    const wb = new ExcelJS.Workbook();
    const g = wb.addWorksheet("Guests");
    g.addRow(GH);
    g.addRow(["G001", "A", { text: "a@x.com", hyperlink: "mailto:a@x.com" }, "Yes"]);
    wb.addWorksheet("Event").addRows([EH, ...goodEvent]);
    const r = await parseWorkbook(Buffer.from(await wb.xlsx.writeBuffer()));
    expect(r.valid).toBe(true);
    expect(r.guests[0].email).toBe("a@x.com");
  });
});

describe("isValidEmail", () => {
  it.each(["a@b.co", "first.last+tag@sub.example.com"])("accepts %s", (e) => expect(isValidEmail(e)).toBe(true));
  it.each(["a@b", "a b@c.com", "@x.com", "a@@x.com", "a@x..com", "a@x.com,b@y.com"])("rejects %s", (e) => expect(isValidEmail(e)).toBe(false));
});
