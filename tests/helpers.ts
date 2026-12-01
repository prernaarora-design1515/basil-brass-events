import { getConfig } from "../src/lib/live/config";
import { createEvent, processInbound, startEvent, type Deps } from "../src/lib/live/service";
import type { LlmClient } from "../src/lib/live/ai";
import type { EmailSender, OutboundEmail, SendResult } from "../src/lib/live/email";
import { MemoryStore } from "../src/lib/live/store";
import type { InboundFetcher, InboundEmail } from "../src/lib/live/webhook";

// Shared fixtures for the service-level tests. Every email goes to a FakeSender: nothing here can reach a real address.
export const MIN = 60_000;
export const T0 = 1_800_000_000_000;
export const SECRET_RAW = Buffer.from("test-signing-secret");
export const ENV = {
  RESEND_API_KEY: "re_x", EMAIL_FROM: "Basil <hi@x.com>", RESEND_INBOUND_DOMAIN: "in.example.com", RESEND_WEBHOOK_SECRET: "whsec_" + SECRET_RAW.toString("base64"),
  DATABASE_URL: "postgres://u:p@h/db", GEMINI_API_KEY: "g", ADMIN_TOKEN: "t", CRON_SECRET: "c",
};
export const EVENT = { event_id: "EV-01", event_name: "Dinner", venue_capacity: 10, host_email: "host@x.com", reminder_gap_minutes: 10, rsvp_window_minutes: 60 };
export const guests = (...specs: [string, boolean?][]) => specs.map(([id, vip], i) => ({ row: i + 2, guest_id: id, name: `Guest ${id}`, email: `${id.toLowerCase()}@guests.com`, vip: !!vip, hasError: false }));

export class FakeSender implements EmailSender {
  sent: OutboundEmail[] = [];
  script: SendResult[] = [];
  async send(e: OutboundEmail): Promise<SendResult> {
    const next = this.script.shift();
    if (next) { if (next.ok) this.sent.push(e); return next; }
    this.sent.push(e);
    return { ok: true, id: `em_${this.sent.length}` };
  }
  to = (kind: string) => this.sent.filter((e) => e.idempotencyKey.includes(`/${kind}/`));
}

/** Scripted "model": picks an answer by looking for a keyword in the reply. */
export const scriptedLlm = (): LlmClient & { calls: number; down: boolean } => {
  const o = {
    calls: 0, down: false,
    async callTool(a: { user: string }) {
      o.calls++;
      if (o.down) return { ok: false as const, error: "AI down", retryable: true };
      const t = a.user.toLowerCase();
      const base = { dietary: [] as string[], plus_one_dietary: [] as string[], confidence: 0.95 };
      if (t.includes("count me in with 2")) return { ok: true as const, input: { ...base, attendance: "YES", plus_ones_status: "stated", plus_ones: 2, evidence: "count me in with 2" } };
      if (t.includes("i'll be there")) return { ok: true as const, input: { ...base, attendance: "YES", plus_ones_status: "not_mentioned", plus_ones: null, evidence: "i'll be there" } };
      if (t.includes("yes vegan with 1")) return { ok: true as const, input: { ...base, attendance: "YES", plus_ones_status: "stated", plus_ones: 1, dietary: ["vegan"], plus_one_dietary: ["gluten-free"], evidence: "yes vegan with 1" } };
      if (t.includes("yes alone vegetarian")) return { ok: true as const, input: { ...base, attendance: "YES", plus_ones_status: "stated", plus_ones: 0, dietary: ["vegetarian"], evidence: "yes alone vegetarian" } };
      if (t.includes("count me in with 5")) return { ok: true as const, input: { ...base, attendance: "YES", plus_ones_status: "stated", plus_ones: 5, evidence: "count me in with 5" } };
      if (t.includes("count me in with 3")) return { ok: true as const, input: { ...base, attendance: "YES", plus_ones_status: "stated", plus_ones: 3, evidence: "count me in with 3" } };
      if (t.includes("please stop")) return { ok: true as const, input: { ...base, attendance: "OPT_OUT", plus_ones_status: "not_mentioned", plus_ones: null, evidence: "please stop" } };
      if (t.includes("can't make it")) return { ok: true as const, input: { ...base, attendance: "NO", plus_ones_status: "not_mentioned", plus_ones: null, evidence: "can't make it" } };
      return { ok: true as const, input: { ...base, attendance: "UNCLEAR", plus_ones_status: "unclear", plus_ones: null, evidence: "" } };
    },
  };
  return o;
};

export class FakeFetcher implements InboundFetcher {
  bodies = new Map<string, Partial<InboundEmail>>();
  fail = false;
  async fetch(id: string) {
    if (this.fail) return { ok: false as const, error: "503", retryable: true };
    const b = this.bodies.get(id);
    if (!b) return { ok: false as const, error: "404", retryable: true };
    return { ok: true as const, email: { text: null, html: null, headers: {}, authentication: null, ...b } };
  }
}

export function world(opts: { env?: Record<string, string | undefined>; guestSpecs?: [string, boolean?][]; withAi?: boolean } = {}) {
  const clock = { now: T0 };
  const store = new MemoryStore(() => clock.now);
  const sender = new FakeSender();
  const llm = scriptedLlm();
  const fetcher = new FakeFetcher();
  const deps: Deps & { store: MemoryStore } = {
    store, sender, llm: opts.withAi === false ? null : llm, inboundFetcher: fetcher, config: getConfig(opts.env ?? ENV),
    now: () => clock.now, sleep: async () => {}, sendPaceMs: 0,
  };
  const gs = guests(...(opts.guestSpecs ?? [["G001", true], ["G002"], ["G003"]]));
  return { clock, store, sender, llm, fetcher, deps, gs, advance: (m: number) => (clock.now += m * MIN) };
}
/** Close the window without sending the final emails (isolates "closing" from "sending after closing"). */
export const closeOnly = async (w: ReturnType<typeof world>) => {
  const { closeWindow } = await import("../src/lib/engine/engine");
  const row = (await w.store.getEvent("ev-01"))!;
  await w.store.saveEvent("ev-01", closeWindow(row.state, w.clock.now).state, row.version);
};
export const state = async (w: ReturnType<typeof world>) => (await w.store.getEvent("ev-01"))!.state;
export const guest = async (w: ReturnType<typeof world>, id: string) => (await state(w)).guests.find((g) => g.guest_id === id)!;
export async function started(opts?: Parameters<typeof world>[0]) {
  const w = world(opts);
  await createEvent(w.deps, { event: EVENT, guests: w.gs });
  await startEvent(w.deps, "ev-01");
  return w;
}
export const inbound = (w: ReturnType<typeof world>, id: string, from: string, text: string, extra: Partial<InboundEmail> = {}, subject = "Re: [EV-01] You're invited") => {
  w.fetcher.bodies.set(id, { text, ...extra });
  return processInbound(w.deps, { emailId: id, from, to: ["rsvp-ev-01@in.example.com"], subject });
};

