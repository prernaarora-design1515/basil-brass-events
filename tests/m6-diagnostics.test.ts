import { describe, expect, it } from "vitest";
import { getConfig } from "../src/lib/live/config";
import { checkDatabase, checkGemini, checkResend, runDiagnostics } from "../src/lib/live/diagnostics";
import { ENV as BASE } from "./helpers";

// unique, long fake secrets so the "never leaks" assertions cannot match by accident
const ENV = { ...BASE, GEMINI_API_KEY: "AIzaFAKEKEY123456", ADMIN_TOKEN: "admin-token-9f8e7d6c", CRON_SECRET: "cron-secret-1a2b3c4d" };

const cfg = getConfig(ENV);
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
const SECRETS = [ENV.RESEND_API_KEY, ENV.GEMINI_API_KEY, ENV.DATABASE_URL, ENV.RESEND_WEBHOOK_SECRET, ENV.ADMIN_TOKEN, ENV.CRON_SECRET];

describe("M6 diagnostics: read-only, honest, secret-free", () => {
  it("database: pass with counts; fail on missing tables; fail on connection error (scrubbed); skipped without URL", async () => {
    const seen: string[] = [];
    const q = async (t: string) => { seen.push(t); return t.includes("information_schema") ? [{ table_name: "bb_events" }, { table_name: "bb_inbound" }] : [{ n: 2 }]; };
    expect((await checkDatabase(q))[0]).toMatchObject({ status: "pass" });
    expect(seen.every((t) => /^\s*select\b/i.test(t))).toBe(true); // never writes
    expect((await checkDatabase(async () => [{ table_name: "bb_events" }]))[0]).toMatchObject({ status: "fail" });
    const bad = await checkDatabase(async () => { throw new Error(`could not connect ${ENV.DATABASE_URL}`); });
    expect(bad[0].status).toBe("fail");
    expect(JSON.stringify(bad)).not.toContain("p@h");
    expect((await checkDatabase(null))[0].status).toBe("skipped");
  });

  it("gemini: model + function-call extraction pass; 404 model fails with a hint; key never in output", async () => {
    const good = (async (url: string) => String(url).endsWith(":generateContent")
      ? json({ candidates: [{ content: { parts: [{ functionCall: { name: "record_rsvp", args: { attendance: "YES", plus_ones_status: "stated", plus_ones: 0, dietary: [], plus_one_dietary: [], confidence: 0.9, evidence: "just me" } } }] } }] })
      : json({ supportedGenerationMethods: ["generateContent"] })) as unknown as typeof fetch;
    const r = await checkGemini(cfg, good);
    expect(r.map((x) => x.status)).toEqual(["pass", "pass"]);
    const nf = await checkGemini(cfg, (async () => json({}, 404)) as unknown as typeof fetch);
    expect(nf[0]).toMatchObject({ status: "fail" });
    expect(nf[0].detail).toContain("GEMINI_MODEL");
    expect(JSON.stringify([r, nf])).not.toContain(ENV.GEMINI_API_KEY);
  });

  it("resend: verified domain + registered webhook pass; unverified/missing/resend.dev flagged; restricted key warns", async () => {
    const mk = (domains: unknown[], hooks: unknown[], dStatus = 200) => (async (url: string) =>
      String(url).endsWith("/domains") ? json({ data: domains }, dStatus) : json({ data: hooks })) as unknown as typeof fetch;
    const hook = { endpoint: "https://app.example.com/api/webhooks/resend", events: ["email.received"], status: "enabled" };
    const ok = await checkResend({ ...cfg, emailFrom: "B <rsvp@mail.x.com>" }, "https://app.example.com", mk([{ name: "mail.x.com", status: "verified" }], [hook]));
    expect(ok.map((c) => c.status)).toEqual(["pass", "pass", "pass", "pass", "pass"]);
    const unv = await checkResend({ ...cfg, emailFrom: "B <rsvp@mail.x.com>" }, "https://app.example.com", mk([{ name: "mail.x.com", status: "pending" }], []));
    expect(unv.find((c) => c.name === "sender domain")!.status).toBe("fail");
    expect(unv.find((c) => c.name === "webhook")!.status).toBe("fail");
    const dev = await checkResend({ ...cfg, emailFrom: "B <onboarding@resend.dev>" }, null, mk([], [hook]));
    expect(dev.find((c) => c.name === "sender domain")!.status).toBe("warn");
    const restricted = await checkResend(cfg, null, mk([], [], 401));
    expect(restricted[0].status).toBe("warn");
    const noSecret = await checkResend({ ...cfg, resendWebhookSecret: undefined }, null, mk([], []));
    expect(noSecret.at(-1)!.status).toBe("fail");
    expect(JSON.stringify([ok, unv, dev, restricted])).not.toContain(ENV.RESEND_API_KEY);
    expect(JSON.stringify(ok)).not.toContain(ENV.RESEND_WEBHOOK_SECRET);
  });

  it("runDiagnostics never contains any configured secret", async () => {
    const f = (async () => json({ data: [] })) as unknown as typeof fetch;
    const d = await runDiagnostics({ cfg, query: async () => [], origin: "https://app.example.com", fetchImpl: f });
    for (const s of SECRETS) expect(JSON.stringify(d)).not.toContain(s);
    expect(d.ok).toBe(false);
  });
});

import { integrationStatus, isBareDomain } from "../src/lib/live/config";
describe("M6: a malformed RESEND_INBOUND_DOMAIN can never be used as a reply-to domain", () => {
  it("accepts bare domains only", () => {
    for (const ok of ["abc123.resend.app", "einaraanar.resend.app", "mail.example.com"]) expect(isBareDomain(ok), ok).toBe(true);
    for (const bad of ["<anything>@einaraanar.resend.app", "rsvp@x.com", "https://x.resend.app", "x.resend.app/", "a b.com", "localhost", ""]) expect(isBareDomain(bad), bad).toBe(false);
  });
  it("marks sending as not ready (so Start campaign is refused) and the diagnostics fail", async () => {
    const bad = getConfig({ ...ENV, RESEND_INBOUND_DOMAIN: "<anything>@einaraanar.resend.app" });
    expect(integrationStatus(bad).emailSending.ready).toBe(false);
    const f = (async () => json({ data: [] })) as unknown as typeof fetch;
    const r = await checkResend(bad, null, f);
    expect(r.find((x) => x.name === "inbound domain")!.status).toBe("fail");
  });
});
