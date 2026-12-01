// All credentials come from environment variables. Nothing is hardcoded and nothing here ever logs a value.
export type Env = Record<string, string | undefined>;

export type AppConfig = {
  resendApiKey?: string;
  emailFrom?: string;
  inboundDomain?: string; // e.g. abc123.resend.app (or your verified receiving domain)
  resendWebhookSecret?: string;
  databaseUrl?: string; // Neon Postgres connection string
  geminiApiKey?: string;
  geminiModel: string;
  /** Which service SENDS email. Default "resend". "gmail" is an optional fallback for when no domain can be verified in Resend. */
  emailProvider: "resend" | "gmail";
  gmailUser?: string;
  gmailAppPassword?: string;
  adminToken?: string;
  /** When true the event API needs ADMIN_TOKEN. Default false: open for assessors, protected by caps instead. */
  requireAdminToken: boolean;
  cronSecret?: string;
};

/** Overridable with GEMINI_MODEL: Google retires and renames models often. */
export const DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite";

const clean = (v: string | undefined) => (v && v.trim() ? v.trim() : undefined);

export function getConfig(env: Env = process.env): AppConfig {
  return {
    resendApiKey: clean(env.RESEND_API_KEY),
    emailFrom: clean(env.EMAIL_FROM),
    inboundDomain: clean(env.RESEND_INBOUND_DOMAIN),
    resendWebhookSecret: clean(env.RESEND_WEBHOOK_SECRET),
    databaseUrl: clean(env.DATABASE_URL),
    geminiApiKey: clean(env.GEMINI_API_KEY),
    geminiModel: clean(env.GEMINI_MODEL) ?? DEFAULT_GEMINI_MODEL,
    emailProvider: clean(env.EMAIL_PROVIDER)?.toLowerCase() === "gmail" ? "gmail" : "resend",
    gmailUser: clean(env.GMAIL_USER)?.toLowerCase(),
    // Google shows app passwords in groups of four letters; spaces are not part of the password.
    gmailAppPassword: clean(env.GMAIL_APP_PASSWORD)?.replace(/\s+/g, ""),
    adminToken: clean(env.ADMIN_TOKEN),
    requireAdminToken: clean(env.REQUIRE_ADMIN_TOKEN)?.toLowerCase() === "true",
    cronSecret: clean(env.CRON_SECRET),
  };
}

export type IntegrationStatus = {
  database: { ready: boolean; missing: string[] };
  emailSending: { ready: boolean; missing: string[] };
  emailReceiving: { ready: boolean; missing: string[] };
  ai: { ready: boolean; missing: string[] };
  adminAuth: { ready: boolean; missing: string[] };
  cron: { ready: boolean; missing: string[] };
};

/** A receiving domain is a bare hostname such as abc123.resend.app: no "@", no scheme, no spaces, no placeholder text. */
export const isBareDomain = (d: string) => /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/i.test(d);

const need = (pairs: [string, unknown][]) => pairs.filter(([, v]) => !v).map(([k]) => k);

/** Booleans + names of missing variables only. Never values. */
export function integrationStatus(c: AppConfig): IntegrationStatus {
  const mk = (missing: string[]) => ({ ready: missing.length === 0, missing });
  return {
    database: mk(need([["DATABASE_URL", c.databaseUrl]])),
    emailSending: mk(need([
      ...(c.emailProvider === "gmail"
        ? ([["GMAIL_USER", c.gmailUser && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(c.gmailUser) ? c.gmailUser : undefined], ["GMAIL_APP_PASSWORD", c.gmailAppPassword]] as [string, unknown][])
        : ([["RESEND_API_KEY", c.resendApiKey], ["EMAIL_FROM", c.emailFrom]] as [string, unknown][])),
      ["RESEND_INBOUND_DOMAIN", c.inboundDomain && isBareDomain(c.inboundDomain) ? c.inboundDomain : undefined],
    ])),
    emailReceiving: mk(need([["RESEND_API_KEY", c.resendApiKey], ["RESEND_WEBHOOK_SECRET", c.resendWebhookSecret]])),
    ai: mk(need([["GEMINI_API_KEY", c.geminiApiKey]])),
    adminAuth: mk(c.requireAdminToken ? need([["ADMIN_TOKEN", c.adminToken]]) : []),
    cron: mk(need([["CRON_SECRET", c.cronSecret]])),
  };
}

/** An event id becomes part of the reply-to address, so keep it to safe characters. */
export const EVENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
export const eventKeyOf = (event_id: string) => event_id.trim().toLowerCase();
export const replyAddressFor = (event_id: string, inboundDomain: string) => `rsvp-${eventKeyOf(event_id)}@${inboundDomain}`;
/** Inverse of replyAddressFor: pull the event key out of a recipient address. */
export function eventKeyFromAddress(addr: string): string | null {
  const m = addr.trim().toLowerCase().match(/(?:^|<)rsvp-([a-z0-9][a-z0-9._-]{0,39})@/);
  return m ? m[1] : null;
}
