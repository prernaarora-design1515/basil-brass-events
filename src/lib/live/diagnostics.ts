import { RSVP_SCHEMA, RSVP_TOOL, SYSTEM_PROMPT, parseAiOutput, toGeminiSchema } from "./ai";
import { isBareDomain, type AppConfig } from "./config";
import type { QueryFn } from "./neonStore";

// Read-only live checks of the real integrations. Reports pass/fail and NON-secret facts only:
// never a key, token, connection string or signing secret, and nothing is written, sent or deleted.

export type CheckStatus = "pass" | "fail" | "warn" | "skipped";
export type Check = { name: string; status: CheckStatus; detail: string };
export type Diagnostics = { checks: Check[]; ok: boolean };

const c = (name: string, status: CheckStatus, detail: string): Check => ({ name, status, detail });
const scrub = (s: string) => s.replace(/postgres(ql)?:\/\/\S+/gi, "[connection string]").replace(/(re_|whsec_|AIza)[A-Za-z0-9_\-+/=]+/g, "[redacted]").slice(0, 200);
const errText = (e: unknown, secrets: (string | undefined)[] = []) =>
  secrets.reduce<string>((t, x) => (x && x.length >= 4 ? t.split(x).join("[redacted]") : t), scrub(e instanceof Error ? e.message : String(e)));

export async function checkDatabase(query: QueryFn | null): Promise<Check[]> {
  if (!query) return [c("database", "skipped", "DATABASE_URL is not set")];
  try {
    await query("select 1 as ok", []);
    const t = await query("select table_name from information_schema.tables where table_schema = 'public' and table_name in ('bb_events','bb_inbound')", []);
    const have = t.map((r) => String(r.table_name));
    const missing = ["bb_events", "bb_inbound"].filter((n) => !have.includes(n));
    if (missing.length) return [c("database", "fail", `connected, but tables missing: ${missing.join(", ")} (run db/schema.sql in the Neon SQL editor)`)];
    const ev = await query("select count(*)::int as n from bb_events", []);
    const ib = await query("select count(*)::int as n from bb_inbound", []);
    return [c("database", "pass", `connected (read-only); tables bb_events (${Number(ev[0]?.n ?? 0)} events) and bb_inbound (${Number(ib[0]?.n ?? 0)} messages) exist`)];
  } catch (e) {
    return [c("database", "fail", `connection failed: ${errText(e)}`)];
  }
}

export async function checkGemini(cfg: AppConfig, f: typeof fetch = fetch): Promise<Check[]> {
  if (!cfg.geminiApiKey) return [c("gemini", "skipped", "GEMINI_API_KEY is not set")];
  const out: Check[] = [];
  try {
    const r = await f(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cfg.geminiModel)}`, { headers: { "x-goog-api-key": cfg.geminiApiKey } });
    if (!r.ok) return [c("gemini", "fail", `model "${cfg.geminiModel}": HTTP ${r.status}${r.status === 404 ? " (model not found: set GEMINI_MODEL)" : r.status === 400 || r.status === 403 ? " (check GEMINI_API_KEY)" : ""}`)];
    const j = (await r.json()) as { supportedGenerationMethods?: string[] };
    const ok = !j.supportedGenerationMethods || j.supportedGenerationMethods.includes("generateContent");
    out.push(c("gemini model", ok ? "pass" : "fail", `${cfg.geminiModel} exists${ok ? " and supports generateContent" : " but does not support generateContent"}`));
  } catch (e) {
    return [c("gemini", "fail", `network error: ${errText(e)}`)];
  }
  // One tiny real extraction on a fixed synthetic sentence (no guest data) to prove function-calling works end to end.
  try {
    const r = await f(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cfg.geminiModel)}:generateContent`, {
      method: "POST",
      headers: { "x-goog-api-key": cfg.geminiApiKey, "content-type": "application/json" },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
        contents: [{ role: "user", parts: [{ text: "<guest_reply>\nYes, I'll be there, just me.\n</guest_reply>" }] }],
        tools: [{ functionDeclarations: [{ name: RSVP_TOOL, description: "Record the guest's RSVP as structured data.", parameters: toGeminiSchema(RSVP_SCHEMA) }] }],
        toolConfig: { functionCallingConfig: { mode: "ANY", allowedFunctionNames: [RSVP_TOOL] } },
        generationConfig: { temperature: 0, maxOutputTokens: 600 },
      }),
    });
    if (!r.ok) return [...out, c("gemini extraction", "fail", `HTTP ${r.status}`)];
    const j = (await r.json()) as { candidates?: { content?: { parts?: { functionCall?: { args?: unknown } }[] } }[] };
    const args = j.candidates?.[0]?.content?.parts?.find((p) => p.functionCall)?.functionCall?.args;
    const parsed = parseAiOutput(args);
    out.push(parsed ? c("gemini extraction", parsed.attendance === "YES" ? "pass" : "warn", `function call returned valid schema (attendance=${parsed.attendance}, confidence=${parsed.confidence})`) : c("gemini extraction", "fail", "model answered but not in the expected schema"));
  } catch (e) {
    out.push(c("gemini extraction", "fail", errText(e)));
  }
  return out;
}

type Json = Record<string, unknown>;
async function resendGet(path: string, key: string, f: typeof fetch): Promise<{ status: number; json: Json }> {
  const r = await f(`https://api.resend.com${path}`, { headers: { Authorization: `Bearer ${key}`, "User-Agent": "basil-brass-events/0.6" } });
  let json: Json = {};
  try { json = (await r.json()) as Json; } catch { /* keep empty */ }
  return { status: r.status, json };
}

/** Logs in to Gmail SMTP and logs out again (no message is sent). `verify` is injected so tests never touch the network. */
export async function checkGmail(cfg: AppConfig, verify: () => Promise<unknown>): Promise<Check[]> {
  if (cfg.emailProvider !== "gmail") return [];
  if (!cfg.gmailUser || !cfg.gmailAppPassword) return [c("gmail smtp", "fail", "EMAIL_PROVIDER=gmail but GMAIL_USER / GMAIL_APP_PASSWORD is not set")];
  try {
    await verify();
    return [c("gmail smtp", "pass", `logged in to smtp.gmail.com as ${cfg.gmailUser} (no email sent); sending uses Gmail, not Resend`)];
  } catch (e) {
    return [c("gmail smtp", "fail", `login failed: ${errText(e, [cfg.gmailAppPassword])}. Check GMAIL_USER and that GMAIL_APP_PASSWORD is a 16-character app password (2-Step Verification must be on).`)];
  }
}

export async function checkResend(cfg: AppConfig, origin: string | null, f: typeof fetch = fetch): Promise<Check[]> {
  if (!cfg.resendApiKey) return [c("resend", "skipped", "RESEND_API_KEY is not set")];
  const out: Check[] = [];
  const gmail = cfg.emailProvider === "gmail";
  const from = cfg.emailFrom ?? "";
  const fromDomain = (from.match(/@([^>\s]+)/)?.[1] ?? "").toLowerCase();
  try {
    const d = await resendGet("/domains", cfg.resendApiKey, f);
    if (d.status === 401 || d.status === 403) {
      out.push(c("resend api key", "warn", `key works for sending only, or is restricted (HTTP ${d.status}); cannot list domains/webhooks, so check them in the dashboard`));
    } else if (d.status !== 200) {
      out.push(c("resend api key", "fail", `HTTP ${d.status}`));
    } else {
      out.push(c("resend api key", "pass", "key accepted by the Resend API"));
      const list = ((d.json.data as Json[]) ?? []).map((x) => ({ name: String(x.name).toLowerCase(), status: String(x.status) }));
      const mine = list.find((x) => x.name === fromDomain || fromDomain.endsWith(`.${x.name}`));
      if (gmail) out.push(c("sender domain", "pass", "not needed: emails are sent through Gmail SMTP; Resend is used only to receive replies"));
      else if (fromDomain === "resend.dev") out.push(c("sender domain", "warn", "EMAIL_FROM uses resend.dev: Resend only delivers to your own account address, so real guests will not receive invitations"));
      else if (!fromDomain) out.push(c("sender domain", "fail", "EMAIL_FROM has no address"));
      else if (!mine) out.push(c("sender domain", "fail", `${fromDomain} is not a domain in this Resend account`));
      else out.push(c("sender domain", mine.status === "verified" ? "pass" : "fail", `${mine.name} is ${mine.status}`));
    }
  } catch (e) {
    out.push(c("resend api key", "fail", `network error: ${errText(e)}`));
  }
  out.push(
    !cfg.inboundDomain ? c("inbound domain", "fail", "RESEND_INBOUND_DOMAIN is not set")
    : !isBareDomain(cfg.inboundDomain) ? c("inbound domain", "fail", `RESEND_INBOUND_DOMAIN is not a bare domain (got "${scrub(cfg.inboundDomain)}"); use only the domain, e.g. abc123.resend.app, with no "@", no placeholder text and no scheme`)
    : c("inbound domain", "pass", `replies go to rsvp-<event>@${cfg.inboundDomain}`),
  );
  try {
    const w = await resendGet("/webhooks", cfg.resendApiKey, f);
    if (w.status !== 200) out.push(c("webhook", "warn", `could not list webhooks (HTTP ${w.status}); confirm in the dashboard`));
    else {
      const hooks = ((w.json.data as Json[]) ?? []).map((x) => ({ endpoint: String(x.endpoint ?? ""), events: (x.events as string[]) ?? [], status: String(x.status ?? "") }));
      const want = origin ? `${origin}/api/webhooks/resend` : null;
      const mine = hooks.find((h) => (want ? h.endpoint === want : h.endpoint.endsWith("/api/webhooks/resend")));
      if (!mine) out.push(c("webhook", "fail", `no webhook for ${want ?? "/api/webhooks/resend"}; found ${hooks.length} other endpoint(s)`));
      else {
        const missing = ["email.received"].filter((e) => !mine.events.includes(e));
        out.push(c("webhook", missing.length || mine.status === "disabled" ? "fail" : "pass", missing.length ? `endpoint exists but is missing event(s): ${missing.join(", ")}` : `endpoint registered (${mine.status || "enabled"}); events: ${mine.events.join(", ")}`));
      }
    }
  } catch (e) {
    out.push(c("webhook", "warn", errText(e)));
  }
  out.push(c("webhook signing secret", cfg.resendWebhookSecret ? (cfg.resendWebhookSecret.startsWith("whsec_") ? "pass" : "warn") : "fail", cfg.resendWebhookSecret ? (cfg.resendWebhookSecret.startsWith("whsec_") ? "RESEND_WEBHOOK_SECRET is set (format whsec_…); value not shown" : "RESEND_WEBHOOK_SECRET is set but does not start with whsec_") : "RESEND_WEBHOOK_SECRET is not set"));
  return out;
}

export async function runDiagnostics(a: { cfg: AppConfig; query: QueryFn | null; origin: string | null; fetchImpl?: typeof fetch; gmailVerify?: () => Promise<unknown> }): Promise<Diagnostics> {
  const f = a.fetchImpl ?? fetch;
  const checks = [
    ...(await checkDatabase(a.query)), ...(await checkGemini(a.cfg, f)),
    ...(a.gmailVerify ? await checkGmail(a.cfg, a.gmailVerify) : []),
    ...(await checkResend(a.cfg, a.origin, f)),
  ];
  return { checks, ok: checks.every((x) => x.status === "pass") };
}
