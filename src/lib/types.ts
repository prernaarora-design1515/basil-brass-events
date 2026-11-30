export type Issue = {
  severity: "error" | "warning";
  sheet?: string;
  row?: number; // Excel row number (1-based, header = row 1)
  field?: string;
  message: string;
};

export type Guest = {
  row: number;
  guest_id: string;
  name: string;
  email: string;
  vip: boolean;
  hasError: boolean;
};

export type EventDetails = {
  event_id: string;
  event_name: string;
  venue_capacity: number | null;
  host_email: string;
  reminder_gap_minutes: number | null;
  rsvp_window_minutes: number | null;
};

export type ParseResult = {
  valid: boolean; // true only when there are zero errors
  fileName?: string;
  issues: Issue[];
  event: EventDetails | null;
  guests: Guest[];
};
