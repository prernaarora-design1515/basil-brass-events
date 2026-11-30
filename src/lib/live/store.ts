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
  private ts = () => new Date(Date.UTC(2026, 0, 1) + ++this.tick * 1000).toISOString();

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

// --------------------------------------------------------------- supabase ---
/** Supabase (PostgREST) over fetch. Server-side only: uses the service-role key. See supabase/schema.sql. */
export class SupabaseStore implements Store {
  private base: string;
  constructor(private opts: { url: string; serviceKey: string; fetchImpl?: typeof fetch }) {
    this.base = `${opts.url.replace(/\/+$/, "")}/rest/v1`;
  }

  private async req(method: string, path: string, body?: unknown, prefer?: string): Promise<{ status: number; json: unknown }> {
    const f = this.opts.fetchImpl ?? fetch;
    const res = await f(`${this.base}${path}`, {
      method,
      headers: {
        apikey: this.opts.serviceKey,
        Authorization: `Bearer ${this.opts.serviceKey}`,
        "Content-Type": "application/json",
        ...(prefer ? { Prefer: prefer } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json: unknown = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = text; }
    if (!res.ok) {
      const hint = res.status === 401 || res.status === 403 ? " (check SUPABASE_SERVICE_ROLE_KEY)" : res.status === 404 ? " (did you run supabase/schema.sql?)" : "";
      throw new StoreError(`Supabase ${method} ${path.split("?")[0]} failed: HTTP ${res.status}${hint} ${typeof json === "string" ? json.slice(0, 160) : JSON.stringify(json).slice(0, 160)}`);
    }
    return { status: res.status, json };
  }

  async createEvent(key: string, state: EngineState) {
    const r = await this.req("POST", "/bb_events?on_conflict=event_key", { event_key: key, version: 1, state }, "return=representation,resolution=ignore-duplicates");
    return Array.isArray(r.json) && r.json.length === 1 ? ("created" as const) : ("exists" as const);
  }
  async getEvent(key: string) {
    const r = await this.req("GET", `/bb_events?event_key=eq.${encodeURIComponent(key)}&select=event_key,version,updated_at,state`);
    return Array.isArray(r.json) && r.json[0] ? (r.json[0] as EventRow) : null;
  }
  async listEvents() {
    const r = await this.req("GET", `/bb_events?select=event_key,version,updated_at,state&order=created_at.desc`);
    return (r.json ?? []) as EventRow[];
  }
  async saveEvent(key: string, state: EngineState, expectedVersion: number) {
    const r = await this.req(
      "PATCH",
      `/bb_events?event_key=eq.${encodeURIComponent(key)}&version=eq.${expectedVersion}`,
      { state, version: expectedVersion + 1, updated_at: new Date().toISOString() },
      "return=representation",
    );
    return Array.isArray(r.json) && r.json.length === 1;
  }
  async deleteEvent(key: string) {
    await this.req("DELETE", `/bb_events?event_key=eq.${encodeURIComponent(key)}`);
  }
  async claimInbound(n: NewInbound) {
    const ins = await this.req("POST", "/bb_inbound?on_conflict=message_id", { ...n }, "return=representation,resolution=ignore-duplicates");
    if (Array.isArray(ins.json) && ins.json.length === 1) return { row: ins.json[0] as InboundRow, created: true };
    const r = await this.req("GET", `/bb_inbound?message_id=eq.${encodeURIComponent(n.message_id)}&select=*`);
    if (!Array.isArray(r.json) || !r.json[0]) throw new StoreError("inbound row vanished after conflict");
    return { row: r.json[0] as InboundRow, created: false };
  }
  async updateInbound(id: string, patch: Parameters<Store["updateInbound"]>[1]) {
    await this.req("PATCH", `/bb_inbound?message_id=eq.${encodeURIComponent(id)}`, { ...patch, updated_at: new Date().toISOString() });
  }
  async listInbound(f: { event_key?: string | null; statuses?: InboundStatus[]; limit?: number }) {
    const q: string[] = ["select=*", "order=created_at.asc", `limit=${f.limit ?? 100}`];
    if (f.event_key === null) q.push("event_key=is.null");
    else if (f.event_key !== undefined) q.push(`event_key=eq.${encodeURIComponent(f.event_key)}`);
    if (f.statuses?.length) q.push(`status=in.(${f.statuses.join(",")})`);
    const r = await this.req("GET", `/bb_inbound?${q.join("&")}`);
    return (r.json ?? []) as InboundRow[];
  }
}
