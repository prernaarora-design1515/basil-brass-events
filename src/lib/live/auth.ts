import { createHash, timingSafeEqual } from "node:crypto";
import { integrationStatus, type AppConfig } from "./config";

/** Constant-time string comparison (hashes first so lengths never leak). */
export function safeEqual(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb);
}

const bearer = (req: Request) => {
  const h = req.headers.get("authorization") ?? "";
  return h.toLowerCase().startsWith("bearer ") ? h.slice(7).trim() : "";
};

export type AuthFailure = { status: number; body: Record<string, unknown> } | null;

/** Admin API is OFF unless ADMIN_TOKEN is set: secure by default. */
export function checkAdmin(req: Request, config: AppConfig): AuthFailure {
  if (!config.adminToken)
    return { status: 503, body: { error: "The admin API is disabled because ADMIN_TOKEN is not set.", integrations: integrationStatus(config) } };
  const got = bearer(req);
  if (!got || !safeEqual(got, config.adminToken)) return { status: 401, body: { error: "Invalid or missing admin token." } };
  return null;
}

/**
 * Access to the event API. Open by default so the app can be assessed without a secret; abuse is limited by the
 * recipient rules (only the sheet's addresses), the guest and campaign caps in service.ts, and per-guest email limits.
 * Set REQUIRE_ADMIN_TOKEN=true to lock it behind ADMIN_TOKEN again.
 */
export function checkAccess(req: Request, config: AppConfig): AuthFailure {
  return config.requireAdminToken ? checkAdmin(req, config) : null;
}

/** Vercel Cron (and pg_cron) send `Authorization: Bearer <CRON_SECRET>`. */
export function checkCron(req: Request, config: AppConfig): AuthFailure {
  if (!config.cronSecret) return { status: 503, body: { error: "CRON_SECRET is not set; the scheduler endpoint is disabled." } };
  const got = bearer(req);
  if (!got || !safeEqual(got, config.cronSecret)) return { status: 401, body: { error: "Invalid cron secret." } };
  return null;
}
