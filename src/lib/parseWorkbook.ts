import ExcelJS from "exceljs";
import type { EventDetails, Guest, Issue, ParseResult } from "./types";

const GUEST_COLS = ["guest_id", "name", "email", "vip"] as const;
const EVENT_COLS = [
  "event_id",
  "event_name",
  "venue_capacity",
  "host_email",
  "reminder_gap_minutes",
  "rsvp_window_minutes",
] as const;

// Pragmatic email check: one @, no spaces, dot in domain, no empty labels.
export function isValidEmail(s: string): boolean {
  if (s.length > 254 || /\s/.test(s)) return false;
  return /^[^@\s,;<>()]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/.test(
    s,
  );
}

/** Convert any ExcelJS cell value (text, number, hyperlink, formula, rich text) to a trimmed string. */
function cellText(v: ExcelJS.CellValue): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "string") return v.trim();
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (v instanceof Date) return v.toISOString();
  if (typeof v === "object") {
    const o = v as unknown as Record<string, unknown>;
    if ("result" in o) return cellText(o.result as ExcelJS.CellValue); // formula
    if ("richText" in o && Array.isArray(o.richText))
      return (o.richText as { text: string }[]).map((t) => t.text).join("").trim();
    if ("text" in o) return cellText(o.text as ExcelJS.CellValue); // hyperlink (e.g. mailto:)
    if ("error" in o) return String(o.error);
  }
  return String(v).trim();
}

function findSheet(wb: ExcelJS.Workbook, name: string): ExcelJS.Worksheet | undefined {
  return wb.worksheets.find((w) => w.name.trim().toLowerCase() === name.toLowerCase());
}

function readTable(ws: ExcelJS.Worksheet) {
  const headerRow = ws.getRow(1);
  const headers = new Map<string, number>(); // normalised header -> column index
  headerRow.eachCell({ includeEmpty: false }, (cell, col) => {
    const h = cellText(cell.value).toLowerCase();
    if (h && !headers.has(h)) headers.set(h, col);
  });
  const rows: { row: number; get: (h: string) => string }[] = [];
  for (let r = 2; r <= ws.rowCount; r++) {
    const row = ws.getRow(r);
    const get = (h: string) => {
      const col = headers.get(h);
      return col ? cellText(row.getCell(col).value) : "";
    };
    let any = false;
    row.eachCell({ includeEmpty: false }, (c) => {
      if (cellText(c.value) !== "") any = true;
    });
    if (any) rows.push({ row: r, get });
  }
  return { headers, rows };
}

function parsePositiveInt(raw: string): number | null {
  if (!/^\d+(\.0+)?$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

export async function parseWorkbook(data: ArrayBuffer | Buffer, fileName?: string): Promise<ParseResult> {
  const issues: Issue[] = [];
  const err = (i: Omit<Issue, "severity">) => issues.push({ severity: "error", ...i });
  const warn = (i: Omit<Issue, "severity">) => issues.push({ severity: "warning", ...i });
  const result = (event: EventDetails | null, guests: Guest[]): ParseResult => ({
    valid: !issues.some((i) => i.severity === "error"),
    fileName,
    issues,
    event,
    guests,
  });

  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(data as ArrayBuffer);
  } catch {
    err({ message: "The file could not be read as an Excel .xlsx workbook. Upload the provided template (.xlsx)." });
    return result(null, []);
  }

  const guestWs = findSheet(wb, "Guests");
  const eventWs = findSheet(wb, "Event");
  if (!guestWs) err({ sheet: "Guests", message: 'Required sheet "Guests" is missing.' });
  if (!eventWs) err({ sheet: "Event", message: 'Required sheet "Event" is missing.' });

  // ---------- Event sheet ----------
  let event: EventDetails | null = null;
  if (eventWs) {
    const { headers, rows } = readTable(eventWs);
    const missing = EVENT_COLS.filter((c) => !headers.has(c));
    if (missing.length) {
      err({ sheet: "Event", message: `Missing column(s): ${missing.join(", ")}.` });
    } else if (rows.length === 0) {
      err({ sheet: "Event", message: "The Event sheet has no event row." });
    } else {
      if (rows.length > 1)
        err({
          sheet: "Event",
          message: `The Event sheet must contain exactly one event row, found ${rows.length}.`,
        });
      const { row, get } = rows[0];
      const e: EventDetails = {
        event_id: get("event_id"),
        event_name: get("event_name"),
        venue_capacity: parsePositiveInt(get("venue_capacity")),
        host_email: get("host_email"),
        reminder_gap_minutes: parsePositiveInt(get("reminder_gap_minutes")),
        rsvp_window_minutes: parsePositiveInt(get("rsvp_window_minutes")),
      };
      event = e;
      const S = "Event";
      if (!e.event_id) err({ sheet: S, row, field: "event_id", message: "event_id is empty." });
      if (!e.event_name) err({ sheet: S, row, field: "event_name", message: "event_name is empty." });
      if (e.venue_capacity === null)
        err({
          sheet: S, row, field: "venue_capacity",
          message: `venue_capacity must be a whole number greater than 0 (got "${get("venue_capacity")}").`,
        });
      if (!e.host_email) err({ sheet: S, row, field: "host_email", message: "host_email is empty — the host cannot be reported to." });
      else if (!isValidEmail(e.host_email))
        err({ sheet: S, row, field: "host_email", message: `host_email "${e.host_email}" is not a valid email address.` });
      if (e.reminder_gap_minutes === null)
        err({
          sheet: S, row, field: "reminder_gap_minutes",
          message: `reminder_gap_minutes must be a whole number greater than 0 (got "${get("reminder_gap_minutes")}").`,
        });
      if (e.rsvp_window_minutes === null)
        err({
          sheet: S, row, field: "rsvp_window_minutes",
          message: `rsvp_window_minutes must be a whole number greater than 0 (got "${get("rsvp_window_minutes")}").`,
        });
      if (
        e.reminder_gap_minutes !== null &&
        e.rsvp_window_minutes !== null &&
        e.reminder_gap_minutes >= e.rsvp_window_minutes
      )
        warn({
          sheet: S, row, field: "reminder_gap_minutes",
          message: `Reminder gap (${e.reminder_gap_minutes} min) is not shorter than the RSVP window (${e.rsvp_window_minutes} min), so no reminder could be sent before the window closes.`,
        });
    }
  }

  // ---------- Guests sheet ----------
  const guests: Guest[] = [];
  if (guestWs) {
    const { headers, rows } = readTable(guestWs);
    const missing = GUEST_COLS.filter((c) => !headers.has(c));
    if (missing.length) {
      err({ sheet: "Guests", message: `Missing column(s): ${missing.join(", ")}.` });
    } else if (rows.length === 0) {
      err({ sheet: "Guests", message: "The guest list is empty. Add at least one guest." });
    } else {
      const seenIds = new Map<string, number>();
      const seenEmails = new Map<string, number>();
      for (const { row, get } of rows) {
        const S = "Guests";
        const g: Guest = {
          row,
          guest_id: get("guest_id"),
          name: get("name"),
          email: get("email"),
          vip: false,
          hasError: false,
        };
        const bad = (field: string, message: string) => {
          g.hasError = true;
          err({ sheet: S, row, field, message });
        };
        if (!g.guest_id) bad("guest_id", "guest_id is empty.");
        else if (seenIds.has(g.guest_id.toLowerCase()))
          bad("guest_id", `Duplicate guest_id "${g.guest_id}" (also on row ${seenIds.get(g.guest_id.toLowerCase())}).`);
        else seenIds.set(g.guest_id.toLowerCase(), row);

        if (!g.name) bad("name", `Guest ${g.guest_id || `on row ${row}`} has no name.`);

        const who = g.guest_id || `row ${row}`;
        if (!g.email) bad("email", `Guest ${who} has no email address (guests are reachable by email only).`);
        else if (!isValidEmail(g.email)) bad("email", `Guest ${who}: "${g.email}" is not a valid email address.`);
        else {
          const key = g.email.toLowerCase();
          if (seenEmails.has(key))
            warn({
              sheet: S, row, field: "email",
              message: `Guest ${who}: email ${g.email} is also used on row ${seenEmails.get(key)}; this person would receive duplicate emails.`,
            });
          else seenEmails.set(key, row);
        }

        const vipRaw = get("vip").toLowerCase();
        if (["yes", "y", "true", "1"].includes(vipRaw)) g.vip = true;
        else if (["no", "n", "false", "0", ""].includes(vipRaw)) g.vip = false;
        else bad("vip", `Guest ${who}: vip must be Yes or No (got "${get("vip")}").`);
        if (vipRaw === "")
          warn({ sheet: S, row, field: "vip", message: `Guest ${who}: vip is blank; treated as No.` });

        guests.push(g);
      }
    }
  }

  if (event?.venue_capacity && guests.length > event.venue_capacity)
    warn({
      sheet: "Event",
      message: `${guests.length} guests are invited but venue capacity is ${event.venue_capacity}. A waitlist may be needed.`,
    });

  return result(event, guests);
}
