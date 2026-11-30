import { describe, expect, it } from "vitest";
import { createEngine } from "../src/lib/engine/engine";
import { ConflictError, MemoryStore, NotFoundError, StoreError, SupabaseStore, withEvent, type Store } from "../src/lib/live/store";

const state = () =>
  createEngine({
    event: { event_id: "EV-01", event_name: "D", venue_capacity: 5, host_email: "h@x.com", reminder_gap_minutes: 5, rsvp_window_minutes: 30 },
    guests: [{ guest_id: "G1", name: "A", email: "a@x.com", vip: false }],
  });

/** A tiny in-memory PostgREST that understands exactly the requests SupabaseStore makes. */
function fakePostgrest(log: { url: string; init: RequestInit }[] = []) {
  const events = new Map<string, { event_key: string; version: number; updated_at: string; state: unknown }>();
  const inbound = new Map<string, Record<string, unknown>>();
  const f = async (url: string, init: RequestInit = {}) => {
    log.push({ url, init });
    const u = new URL(url);
    const table = u.pathname.split("/").pop()!;
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    const eq = (k: string) => u.searchParams.get(k)?.replace(/^eq\./, "");
    const json = (status: number, v: unknown) => (status === 204 ? new Response(null, { status }) : new Response(JSON.stringify(v), { status }));
    const auth = (init.headers as Record<string, string>).Authorization;
    if (auth !== "Bearer svc-key") return json(401, { message: "bad key" });
    if (table === "bb_events") {
      if (method === "POST") {
        if (events.has(body.event_key)) return json(201, []);
        const row = { ...body, updated_at: "t" };
        events.set(body.event_key, row);
        return json(201, [row]);
      }
      if (method === "GET") {
        const k = eq("event_key");
        return json(200, [...events.values()].filter((r) => !k || r.event_key === k));
      }
      if (method === "PATCH") {
        const r = events.get(eq("event_key")!);
        if (!r || r.version !== Number(eq("version"))) return json(200, []);
        const n = { ...r, state: body.state, version: body.version };
        events.set(r.event_key, n);
        return json(200, [n]);
      }
      if (method === "DELETE") { events.delete(eq("event_key")!); return json(204, null); }
    }
    if (table === "bb_inbound") {
      if (method === "POST") {
        if (inbound.has(body.message_id)) return json(201, []);
        const row = { guest_id: null, status: "pending", attempts: 0, note: null, body: null, result: null, created_at: "c", updated_at: "u", ...body };
        inbound.set(body.message_id, row);
        return json(201, [row]);
      }
      if (method === "GET") {
        const id = eq("message_id");
        let rows = [...inbound.values()];
        if (id) rows = rows.filter((r) => r.message_id === id);
        const st = u.searchParams.get("status");
        if (st?.startsWith("in.(")) rows = rows.filter((r) => st.slice(4, -1).split(",").includes(r.status as string));
        const ek = u.searchParams.get("event_key");
        if (ek === "is.null") rows = rows.filter((r) => r.event_key == null);
        else if (ek) rows = rows.filter((r) => r.event_key === ek.replace(/^eq\./, ""));
        return json(200, rows);
      }
      if (method === "PATCH") {
        const r = inbound.get(eq("message_id")!);
        if (r) inbound.set(r.message_id as string, { ...r, ...body });
        return json(204, null);
      }
    }
    return json(404, { message: "unknown" });
  };
  return { f, events, inbound, log };
}

const stores: [string, () => Store][] = [
  ["MemoryStore", () => new MemoryStore()],
  ["SupabaseStore (fake PostgREST)", () => new SupabaseStore({ url: "https://x.supabase.co/", serviceKey: "svc-key", fetchImpl: fakePostgrest().f as never })],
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

describe("SupabaseStore specifics", () => {
  it("sends the service key as apikey + bearer and normalises the URL", async () => {
    const log: { url: string; init: RequestInit }[] = [];
    const s = new SupabaseStore({ url: "https://x.supabase.co//", serviceKey: "svc-key", fetchImpl: fakePostgrest(log).f as never });
    await s.listEvents();
    expect(log[0].url.startsWith("https://x.supabase.co/rest/v1/bb_events")).toBe(true);
    const h = log[0].init.headers as Record<string, string>;
    expect(h.apikey).toBe("svc-key");
    expect(h.Authorization).toBe("Bearer svc-key");
  });
  it("reports a clear error for a bad key or missing schema, without echoing the key", async () => {
    const bad = new SupabaseStore({ url: "https://x.supabase.co", serviceKey: "WRONG-KEY", fetchImpl: fakePostgrest().f as never });
    const e = await bad.listEvents().catch((x) => x);
    expect(e).toBeInstanceOf(StoreError);
    expect(String(e.message)).toMatch(/SUPABASE_SERVICE_ROLE_KEY/);
    expect(String(e.message)).not.toContain("WRONG-KEY");
    const missing = new SupabaseStore({ url: "https://x.supabase.co", serviceKey: "k", fetchImpl: (async () => new Response("{}", { status: 404 })) as never });
    expect(String(await missing.listEvents().catch((x) => x.message))).toMatch(/schema\.sql/);
  });
  it("the CAS uses a version-guarded PATCH", async () => {
    const log: { url: string; init: RequestInit }[] = [];
    const s = new SupabaseStore({ url: "https://x.supabase.co", serviceKey: "svc-key", fetchImpl: fakePostgrest(log).f as never });
    await s.createEvent("ev-01", state());
    await s.saveEvent("ev-01", state(), 1);
    const patch = log.find((l) => l.init.method === "PATCH")!;
    expect(patch.url).toContain("version=eq.1");
  });
});
