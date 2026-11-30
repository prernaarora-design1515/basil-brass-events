import { describe, expect, it } from "vitest";
import { createEngine } from "../src/lib/engine/engine";
import { ConflictError, MemoryStore, NotFoundError, StoreError, withEvent, type Store } from "../src/lib/live/store";
import { NeonStore } from "../src/lib/live/neonStore";

const state = () =>
  createEngine({
    event: { event_id: "EV-01", event_name: "D", venue_capacity: 5, host_email: "h@x.com", reminder_gap_minutes: 5, rsvp_window_minutes: 30 },
    guests: [{ guest_id: "G1", name: "A", email: "a@x.com", vip: false }],
  });

type Row = Record<string, unknown>;
/** A tiny in-memory stand-in for Postgres that understands exactly the statements NeonStore issues. */
function fakeSql(log: { text: string; params: unknown[] }[] = []) {
  const events = new Map<string, Row>();
  const inbound = new Map<string, Row>();
  let clock = 0;
  const ts = () => new Date(Date.UTC(2026, 0, 1) + ++clock * 1000);
  const q = async (text: string, params: unknown[] = []): Promise<Row[]> => {
    log.push({ text, params });
    const t = text.replace(/\s+/g, " ").trim();
    if (t.startsWith("insert into bb_events")) {
      if (events.has(params[0] as string)) return [];
      const row = { event_key: params[0], version: 1, state: JSON.parse(params[1] as string), created_at: ts(), updated_at: ts() };
      events.set(params[0] as string, row);
      return [{ event_key: params[0] }];
    }
    if (t.startsWith("select event_key, version, updated_at, state from bb_events where"))
      return events.has(params[0] as string) ? [{ ...events.get(params[0] as string)! }] : [];
    if (t.startsWith("select event_key, version, updated_at, state from bb_events order")) return [...events.values()].map((r) => ({ ...r }));
    if (t.startsWith("update bb_events")) {
      const r = events.get(params[0] as string);
      if (!r || r.version !== params[2]) return [];
      events.set(params[0] as string, { ...r, state: JSON.parse(params[1] as string), version: (r.version as number) + 1, updated_at: ts() });
      return [{ version: (r.version as number) + 1 }];
    }
    if (t.startsWith("delete from bb_events")) { events.delete(params[0] as string); return []; }
    if (t.startsWith("insert into bb_inbound")) {
      if (inbound.has(params[0] as string)) return [];
      const row = { message_id: params[0], event_key: params[1], from_email: params[2], subject: params[3], guest_id: null, status: "pending", attempts: 0, note: null, body: null, result: null, created_at: ts(), updated_at: ts() };
      inbound.set(params[0] as string, row);
      return [{ ...row }];
    }
    if (t.startsWith("select * from bb_inbound where message_id")) return inbound.has(params[0] as string) ? [{ ...inbound.get(params[0] as string)! }] : [];
    if (t.startsWith("update bb_inbound set")) {
      const r = inbound.get(params[0] as string);
      if (!r) return [];
      const patch: Row = {};
      for (const m of t.matchAll(/(\w+) = \$(\d+)(::jsonb)?/g)) if (m[1] !== "message_id") patch[m[1]] = m[3] ? JSON.parse(params[Number(m[2]) - 1] as string) : params[Number(m[2]) - 1];
      inbound.set(params[0] as string, { ...r, ...patch, updated_at: ts() });
      return [];
    }
    if (t.startsWith("select * from bb_inbound")) {
      let rows = [...inbound.values()];
      let n = 0;
      if (t.includes("event_key is null")) rows = rows.filter((r) => r.event_key == null);
      if (/event_key = \$/.test(t)) rows = rows.filter((r) => r.event_key === params[n++]);
      if (t.includes("status = any(")) rows = rows.filter((r) => (params[n] as string[]).includes(r.status as string));
      return rows.map((r) => ({ ...r }));
    }
    throw new Error("fake SQL does not understand: " + t.slice(0, 80));
  };
  return { q, log };
}

const stores: [string, () => Store][] = [
  ["MemoryStore", () => new MemoryStore()],
  ["NeonStore (fake SQL)", () => new NeonStore(fakeSql().q)],
];

describe.each(stores)("Store contract: %s", (_n, make) => {
  it("creates once, never overwrites", async () => {
    const s = make();
    expect(await s.createEvent("ev-01", state())).toBe("created");
    expect(await s.createEvent("ev-01", state())).toBe("exists");
    expect((await s.listEvents()).length).toBe(1);
  });
  it("compare-and-swap rejects a stale writer", async () => {
    const s = make();
    await s.createEvent("ev-01", state());
    const row = (await s.getEvent("ev-01"))!;
    expect(row.version).toBe(1);
    expect(await s.saveEvent("ev-01", { ...row.state, closed: true }, 1)).toBe(true);
    expect(await s.saveEvent("ev-01", { ...row.state, closed: false }, 1)).toBe(false); // stale
    const after = (await s.getEvent("ev-01"))!;
    expect(after.version).toBe(2);
    expect(after.state.closed).toBe(true);
  });
  it("withEvent retries after a conflict and surfaces NotFound", async () => {
    const s = make();
    await s.createEvent("ev-01", state());
    let calls = 0;
    const r = await withEvent(s, "ev-01", async (st) => {
      calls++;
      if (calls === 1) { const cur = (await s.getEvent("ev-01"))!; await s.saveEvent("ev-01", { ...cur.state, closed: true }, cur.version); } // concurrent writer
      return { state: { ...st, closesAt: 123 }, result: "ok" };
    });
    expect(r).toBe("ok");
    expect(calls).toBe(2);
    expect((await s.getEvent("ev-01"))!.state.closesAt).toBe(123);
    await expect(withEvent(s, "nope", (st) => ({ state: st, result: 1 }))).rejects.toBeInstanceOf(NotFoundError);
  });
  it("withEvent gives up with ConflictError instead of looping forever", async () => {
    const s = make();
    await s.createEvent("ev-01", state());
    await expect(
      withEvent(s, "ev-01", async (st) => {
        const cur = (await s.getEvent("ev-01"))!;
        await s.saveEvent("ev-01", cur.state, cur.version); // always interferes
        return { state: { ...st, closed: true }, result: 1 };
      }, 3),
    ).rejects.toBeInstanceOf(ConflictError);
  });
  it("inbound claims are idempotent", async () => {
    const s = make();
    const a = await s.claimInbound({ message_id: "m1", event_key: "ev-01", from_email: "a@x.com", subject: "s" });
    const b = await s.claimInbound({ message_id: "m1", event_key: "ev-01", from_email: "a@x.com", subject: "s" });
    expect(a.created).toBe(true);
    expect(b.created).toBe(false);
    await s.updateInbound("m1", { status: "applied", note: "n" });
    expect((await s.claimInbound({ message_id: "m1", event_key: "ev-01", from_email: "a@x.com", subject: "s" })).row.status).toBe("applied");
  });
  it("lists inbound by status and event (including events that are unknown)", async () => {
    const s = make();
    await s.claimInbound({ message_id: "m1", event_key: "ev-01", from_email: "a@x.com", subject: "" });
    await s.claimInbound({ message_id: "m2", event_key: null, from_email: "z@x.com", subject: "" });
    await s.updateInbound("m1", { status: "applied" });
    expect((await s.listInbound({ statuses: ["pending"] })).map((r) => r.message_id)).toEqual(["m2"]);
    expect((await s.listInbound({ event_key: "ev-01" })).map((r) => r.message_id)).toEqual(["m1"]);
    expect((await s.listInbound({ event_key: null })).map((r) => r.message_id)).toEqual(["m2"]);
  });
  it("delete removes the event", async () => {
    const s = make();
    await s.createEvent("ev-01", state());
    await s.deleteEvent("ev-01");
    expect(await s.getEvent("ev-01")).toBeNull();
  });
});

describe("NeonStore specifics", () => {
  it("passes state as JSON text and uses a version-guarded UPDATE for the compare-and-swap", async () => {
    const f = fakeSql();
    const s = new NeonStore(f.q);
    await s.createEvent("ev-01", state());
    await s.saveEvent("ev-01", state(), 1);
    const upd = f.log.find((l) => l.text.includes("update bb_events"))!;
    expect(upd.text).toMatch(/where event_key = \$1 and version = \$3/);
    expect(upd.params[2]).toBe(1);
    expect(typeof upd.params[1]).toBe("string");
  });
  it("only ever patches whitelisted columns, with values as parameters (no SQL injection via a patch)", async () => {
    const f = fakeSql();
    const s = new NeonStore(f.q);
    await s.claimInbound({ message_id: "m1", event_key: null, from_email: "a@x.com", subject: "s" });
    await s.updateInbound("m1", { status: "applied", note: "x'; drop table bb_events; --", evil: 1 } as never);
    const u = f.log.find((l) => l.text.startsWith("update bb_inbound"))!;
    expect(u.text).not.toContain("drop table");
    expect(u.text).not.toContain("evil");
    expect(u.params).toContain("x'; drop table bb_events; --");
  });
  it("wraps database failures without leaking the connection string or the SQL parameters", async () => {
    const boom = new NeonStore(async () => { throw new Error("password authentication failed for postgres://user:s3cret@ep-x.neon.tech/db"); });
    const e = await boom.listEvents().catch((x) => x);
    expect(e).toBeInstanceOf(StoreError);
    expect(e.message).toMatch(/DATABASE_URL/);
    expect(e.message).not.toContain("s3cret");
    const missing = new NeonStore(async () => { throw new Error('relation "bb_events" does not exist'); });
    expect(String(await missing.listEvents().catch((x) => x.message))).toMatch(/schema\.sql/);
    const withParams = new NeonStore(async () => { throw new Error("boom"); });
    expect(String(await withParams.createEvent("k", state()).catch((x) => x.message))).not.toContain("Guest");
  });
  it("limits are clamped", async () => {
    const f = fakeSql();
    await new NeonStore(f.q).listInbound({ limit: 99999 });
    expect(f.log[0].params.at(-1)).toBe(500);
  });
});

// Optional: the SAME contract against a real Postgres, if TEST_DATABASE_URL is set (see docs/SETUP.md). Skipped otherwise.
const realUrl = process.env.TEST_DATABASE_URL;
describe.skipIf(!realUrl)("Store contract: NeonStore on a real Postgres", () => {
  const make = async () => {
    const { Client } = await import("pg");
    const c = new Client({ connectionString: realUrl });
    await c.connect();
    await c.query("truncate bb_events, bb_inbound");
    return { store: new NeonStore(async (t, p) => (await c.query(t, p as unknown[])).rows), close: () => c.end() };
  };
  it("create/CAS/claim/list behave like the in-memory store", async () => {
    const { store, close } = await make();
    try {
      expect(await store.createEvent("ev-01", state())).toBe("created");
      expect(await store.createEvent("ev-01", state())).toBe("exists");
      const row = (await store.getEvent("ev-01"))!;
      expect(row.version).toBe(1);
      expect(await store.saveEvent("ev-01", { ...row.state, closed: true }, 1)).toBe(true);
      expect(await store.saveEvent("ev-01", { ...row.state, closed: false }, 1)).toBe(false);
      expect((await store.getEvent("ev-01"))!.state.closed).toBe(true);
      const a = await store.claimInbound({ message_id: "m1", event_key: "ev-01", from_email: "a@x.com", subject: "s" });
      const b = await store.claimInbound({ message_id: "m1", event_key: "ev-01", from_email: "a@x.com", subject: "s" });
      expect([a.created, b.created]).toEqual([true, false]);
      await store.updateInbound("m1", { status: "applied", note: "it's fine", result: { ok: true } });
      await store.claimInbound({ message_id: "m2", event_key: null, from_email: "z@x.com", subject: "" });
      expect((await store.listInbound({ statuses: ["pending"] })).map((r) => r.message_id)).toEqual(["m2"]);
      expect((await store.listInbound({ event_key: "ev-01" }))[0]).toMatchObject({ status: "applied", note: "it's fine", result: { ok: true } });
      expect((await store.listInbound({ event_key: null })).map((r) => r.message_id)).toEqual(["m2"]);
      await store.deleteEvent("ev-01");
      expect(await store.getEvent("ev-01")).toBeNull();
    } finally { await close(); }
  });
});
