import { neon } from "@neondatabase/serverless";
import type { EngineState } from "../engine/types";
import { StoreError, type EventRow, type InboundRow, type InboundStatus, type NewInbound, type Store } from "./store";

type Row = Record<string, unknown>;
/** The one thing the store needs from a database: run parameterised SQL, get rows back. Tests inject a fake. */
export type QueryFn = (text: string, params?: unknown[]) => Promise<Row[]>;

/** Real Neon connection over HTTPS (works on Vercel serverless). The connection string is a secret: DATABASE_URL. */
export function neonQuery(connectionString: string): QueryFn {
  const sql = neon(connectionString);
  return async (text, params = []) => (await sql.query(text, params)) as Row[];
}

const iso = (v: unknown): string => (v instanceof Date ? v.toISOString() : String(v));
const toEvent = (r: Row): EventRow => ({
  event_key: String(r.event_key),
  version: Number(r.version),
  updated_at: iso(r.updated_at),
  state: (typeof r.state === "string" ? JSON.parse(r.state) : r.state) as EngineState,
});
const toInbound = (r: Row): InboundRow => ({
  message_id: String(r.message_id),
  event_key: (r.event_key as string | null) ?? null,
  guest_id: (r.guest_id as string | null) ?? null,
  from_email: (r.from_email as string | null) ?? null,
  subject: (r.subject as string | null) ?? null,
  status: r.status as InboundStatus,
  attempts: Number(r.attempts),
  note: (r.note as string | null) ?? null,
  body: (r.body as string | null) ?? null,
  result: r.result ?? null,
  created_at: iso(r.created_at),
  updated_at: iso(r.updated_at),
});

const PATCHABLE = ["event_key", "guest_id", "status", "attempts", "note", "body", "result"] as const;

/** Postgres (Neon) implementation of Store. Schema: db/schema.sql. */
export class NeonStore implements Store {
  constructor(private query: QueryFn) {}

  /** Never put the SQL parameters or connection string in an error: they hold guest data and secrets. */
  private async run(text: string, params: unknown[] = []): Promise<Row[]> {
    try {
      return await this.query(text, params);
    } catch (e) {
      const m = e instanceof Error ? e.message : String(e);
      const hint = /password authentication|authentication failed|no pg_hba|invalid (connection|dsn)/i.test(m) ? " (check DATABASE_URL)"
        : /relation .* does not exist/i.test(m) ? " (did you run db/schema.sql in the Neon SQL editor?)" : "";
      throw new StoreError(`Database query failed${hint}: ${m.replace(/postgres(ql)?:\/\/\S+/gi, "[connection string]").slice(0, 200)}`);
    }
  }

  async createEvent(key: string, state: EngineState) {
    const r = await this.run(
      "insert into bb_events (event_key, version, state) values ($1, 1, $2::jsonb) on conflict (event_key) do nothing returning event_key",
      [key, JSON.stringify(state)],
    );
    return r.length === 1 ? ("created" as const) : ("exists" as const);
  }
  async getEvent(key: string) {
    const r = await this.run("select event_key, version, updated_at, state from bb_events where event_key = $1", [key]);
    return r[0] ? toEvent(r[0]) : null;
  }
  async listEvents() {
    return (await this.run("select event_key, version, updated_at, state from bb_events order by created_at desc")).map(toEvent);
  }
  /** Compare-and-swap: the WHERE clause on version makes a stale writer update zero rows. */
  async saveEvent(key: string, state: EngineState, expectedVersion: number) {
    const r = await this.run(
      "update bb_events set state = $2::jsonb, version = version + 1, updated_at = now() where event_key = $1 and version = $3 returning version",
      [key, JSON.stringify(state), expectedVersion],
    );
    return r.length === 1;
  }
  async deleteEvent(key: string) {
    await this.run("delete from bb_events where event_key = $1", [key]);
  }
  async claimInbound(n: NewInbound) {
    const ins = await this.run(
      "insert into bb_inbound (message_id, event_key, from_email, subject) values ($1, $2, $3, $4) on conflict (message_id) do nothing returning *",
      [n.message_id, n.event_key, n.from_email, n.subject],
    );
    if (ins.length === 1) return { row: toInbound(ins[0]), created: true };
    const r = await this.run("select * from bb_inbound where message_id = $1", [n.message_id]);
    if (!r[0]) throw new StoreError("inbound row vanished after conflict");
    return { row: toInbound(r[0]), created: false };
  }
  async updateInbound(id: string, patch: Parameters<Store["updateInbound"]>[1]) {
    const sets: string[] = [];
    const params: unknown[] = [id];
    for (const k of PATCHABLE) {
      if (!(k in patch)) continue;
      params.push(k === "result" ? JSON.stringify((patch as Record<string, unknown>)[k] ?? null) : (patch as Record<string, unknown>)[k]);
      sets.push(`${k} = $${params.length}${k === "result" ? "::jsonb" : ""}`); // column names come from the fixed list above, never from input
    }
    if (!sets.length) return;
    await this.run(`update bb_inbound set ${sets.join(", ")}, updated_at = now() where message_id = $1`, params);
  }
  async listInbound(f: { event_key?: string | null; statuses?: InboundStatus[]; limit?: number }) {
    const where: string[] = [];
    const params: unknown[] = [];
    if (f.event_key === null) where.push("event_key is null");
    else if (f.event_key !== undefined) { params.push(f.event_key); where.push(`event_key = $${params.length}`); }
    if (f.statuses?.length) { params.push(f.statuses); where.push(`status = any($${params.length}::text[])`); }
    params.push(Math.min(Math.max(Math.trunc(f.limit ?? 100), 1), 500));
    const sql = `select * from bb_inbound ${where.length ? "where " + where.join(" and ") : ""} order by created_at asc limit $${params.length}`;
    return (await this.run(sql, params)).map(toInbound);
  }
}
