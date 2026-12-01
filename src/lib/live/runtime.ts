import { NextResponse } from "next/server";
import { GeminiClient } from "./ai";
import { getConfig, type Env } from "./config";
import nodemailer from "nodemailer";
import { GmailSender, ResendSender, type EmailSender } from "./email";
import { ConflictError, NotFoundError, StoreError } from "./store";
import { NeonStore, neonQuery } from "./neonStore";
import { ServiceError, type Deps } from "./service";
import { ResendInboundFetcher } from "./webhook";
import type { AuthFailure } from "./auth";

/** Builds the real integrations from environment variables. Missing credentials => that integration is null. */
/** Resend by default; Gmail SMTP only when EMAIL_PROVIDER=gmail and its credentials exist. */
export function buildSender(config: ReturnType<typeof getConfig>): EmailSender | null {
  if (config.emailProvider === "gmail") {
    if (!config.gmailUser || !config.gmailAppPassword) return null;
    const transport = nodemailer.createTransport({
      host: "smtp.gmail.com", port: 465, secure: true,
      auth: { user: config.gmailUser, pass: config.gmailAppPassword },
      connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 20_000,
    });
    return new GmailSender({ user: config.gmailUser, transport, secrets: [config.gmailAppPassword] });
  }
  return config.resendApiKey && config.emailFrom ? new ResendSender({ apiKey: config.resendApiKey, from: config.emailFrom }) : null;
}

export function buildDeps(env: Env = process.env): { deps: Deps | null; config: ReturnType<typeof getConfig> } {
  const config = getConfig(env);
  if (!config.databaseUrl) return { deps: null, config };
  return {
    config,
    deps: {
      config,
      store: new NeonStore(neonQuery(config.databaseUrl)),
      sender: buildSender(config),
      inboundFetcher: config.resendApiKey ? new ResendInboundFetcher({ apiKey: config.resendApiKey }) : null,
      llm: config.geminiApiKey ? new GeminiClient({ apiKey: config.geminiApiKey, model: config.geminiModel }) : null,
    },
  };
}

export const authResponse = (f: NonNullable<AuthFailure>) => NextResponse.json(f.body, { status: f.status });

export const notConfigured = () =>
  NextResponse.json(
    { error: "The database is not configured (DATABASE_URL). Nothing can be stored, so nothing was done." },
    { status: 503 },
  );

/** Map known errors to HTTP responses; never leak internals for unknown ones. */
export function errorResponse(e: unknown) {
  if (e instanceof ServiceError) return NextResponse.json({ error: e.message, code: e.code, detail: e.detail }, { status: e.status });
  if (e instanceof NotFoundError) return NextResponse.json({ error: e.message }, { status: 404 });
  if (e instanceof ConflictError) return NextResponse.json({ error: e.message }, { status: 409 });
  if (e instanceof StoreError) return NextResponse.json({ error: e.message }, { status: 502 });
  console.error("unexpected error", e instanceof Error ? e.message : e);
  return NextResponse.json({ error: "Unexpected server error." }, { status: 500 });
}
