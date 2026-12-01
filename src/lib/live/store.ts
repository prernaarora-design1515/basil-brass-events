import type { EngineState } from "../engine/types";

export type EventRow = { event_key: string; version: number; updated_at: string; state: EngineState };

export type InboundStatus =
  | "pending" // received, not yet processed (e.g. AI or Resend fetch unavailable): retried by the tick
  | "applied" // changed the RSVP state
  | "rejected" // understood, but the engine refused it (e.g. after the deadline)
  | "ignored" // auto-reply / empty
  | "unmatched" // no such event or sender is not on the guest list: needs the host
  | "quarantined" // sender authentication failed
  | "failed"; // gave up after repeated technical failures

export type InboundRow = {
  message_id: string; // Resend email id
  event_key: string | null;
  guest_id: string | null;
  from_email: string | null;
  subject: string | null;
  status: InboundStatus;
  attempts: number;
  note: string | null;
  body: string | null; // the cleaned reply text, for the host's audit
  result: unknown;
  created_at: string;
  updated_at: string;
};

export type NewInbound = Pick<InboundRow, "message_id" | "event_key" | "from_email" | "subject">;

export interface Store {
  /** 'exists' when an event with this key is already stored: never overwrites. */
  createEvent(event_key: string, state: EngineState): Promise<"created" | "exists">;
  getEvent(event_key: string): Promise<EventRow | null>;
  listEvents(): Promise<EventRow[]>;
  /** Compare-and-swap: only saves if the stored version is still `expectedVersion`. */
  saveEvent(event_key: string, state: EngineState, expectedVersion: number): Promise<boolean>;
  deleteEvent(event_key: string): Promise<void>;
  /** Inserts if new. Returns the stored row and whether this call created it. */
  claimInbound(row: NewInbound): Promise<{ row: InboundRow; created: boolean }>;
  updateInbound(message_id: string, patch: Partial<Pick<InboundRow, "event_key" | "guest_id" | "status" | "attempts" | "note" | "body" | "result">>): Promise<void>;
  listInbound(filter: { event_key?: string | null; statuses?: InboundStatus[]; limit?: number }): Promise<InboundRow[]>;
}

export class StoreError extends Error {}
export class ConflictError extends Error {}
export class NotFoundError extends Error {}

/**
 * Read-modify-write with optimistic concurrency. `fn` may run more than once if another writer got in first,
 * so side effects inside it must be idempotent (emails use Resend idempotency keys).
 */
export async function withEvent<T>(
  store: Store, event_key: string,
  fn: (state: EngineState) => Promise<{ state: EngineState; result: T }> | { state: EngineState; result: T },
  retries = 6,
): Promise<T> {
  for (let i = 0; i < retries; i++) {
    const row = await store.getEvent(event_key);
    if (!row) throw new NotFoundError(`Event "${event_key}" not found.`);
    const { state, result } = await fn(row.state);
    if (state === row.state) return result; // nothing changed
    if (await store.saveEvent(event_key, state, row.version)) return result;
  }
  throw new ConflictError(`Event "${event_key}" is being updated by something else; please retry.`);
}

// ----------------------------------------------------------------- memory ---
/** For tests and local experiments only: nothing survives a restart. Never used by the deployed app. */
export class MemoryStore implements Store {
  events = new Map<string, EventRow>();
  inbound = new Map<string, InboundRow>();
  private tick = 0;
  /** Tests pass the same clock they give the service, so "created_at" (= when a message arrived) lines up with it. */
  constructor(private clock?: () => number) {}
  private ts = () => (this.clock ? new Date(this.clock()).toISOString() : new Date(Date.UTC(2026, 0, 1) + ++this.tick * 1000).toISOString());

  async createEvent(key: string, state: EngineState) {
    if (this.events.has(key)) return "exists" as const;
    this.events.set(key, { event_key: key, version: 1, updated_at: this.ts(), state: structuredClone(state) });
    return "created" as const;
  }
  async getEvent(key: string) {
    const r = this.events.get(key);
    return r ? structuredClone(r) : null;
  }
  async listEvents() {
    return [...this.events.values()].map((r) => structuredClone(r));
  }
  async saveEvent(key: string, state: EngineState, expectedVersion: number) {
    const r = this.events.get(key);
    if (!r || r.version !== expectedVersion) return false;
    this.events.set(key, { event_key: key, version: r.version + 1, updated_at: this.ts(), state: structuredClone(state) });
    return true;
  }
  async deleteEvent(key: string) {
    this.events.delete(key);
  }
  async claimInbound(n: NewInbound) {
    const ex = this.inbound.get(n.message_id);
    if (ex) return { row: structuredClone(ex), created: false };
    const row: InboundRow = { ...n, guest_id: null, status: "pending", attempts: 0, note: null, body: null, result: null, created_at: this.ts(), updated_at: this.ts() };
    this.inbound.set(n.message_id, row);
    return { row: structuredClone(row), created: true };
  }
  async updateInbound(id: string, patch: Parameters<Store["updateInbound"]>[1]) {
    const r = this.inbound.get(id);
    if (r) this.inbound.set(id, { ...r, ...patch, updated_at: this.ts() });
  }
  async listInbound(f: { event_key?: string | null; statuses?: InboundStatus[]; limit?: number }) {
    return [...this.inbound.values()]
      .filter((r) => (f.event_key === undefined ? true : r.event_key === f.event_key) && (!f.statuses || f.statuses.includes(r.status)))
      .sort((a, b) => a.created_at.localeCompare(b.created_at))
      .slice(0, f.limit ?? 100)
      .map((r) => structuredClone(r));
  }
}
