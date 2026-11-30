import { NextResponse } from "next/server";
import { AnthropicClient } from "./ai";
import { getConfig, type Env } from "./config";
import { ResendSender } from "./email";
import { ConflictError, NotFoundError, StoreError, SupabaseStore } from "./store";
import { ServiceError, type Deps } from "./service";
import { ResendInboundFetcher } from "./webhook";
import type { AuthFailure } from "./auth";

/** Builds the real integrations from environment variables. Missing credentials => that integration is null. */
export function buildDeps(env: Env = process.env): { deps: Deps | null; config: ReturnType<typeof getConfig> } {
  const config = getConfig(env);
  if (!config.supabaseUrl || !config.supabaseServiceKey) return { deps: null, config };
  return {
    config,
    deps: {
      config,
      store: new SupabaseStore({ url: config.supabaseUrl, serviceKey: config.supabaseServiceKey }),
      sender: config.resendApiKey && config.emailFrom ? new ResendSender({ apiKey: config.resendApiKey, from: config.emailFrom }) : null,
      inboundFetcher: config.resendApiKey ? new ResendInboundFetcher({ apiKey: config.resendApiKey }) : null,
      llm: config.anthropicApiKey ? new AnthropicClient({ apiKey: config.anthropicApiKey, model: config.anthropicModel }) : null,
    },
  };
}

export const authResponse = (f: NonNullable<AuthFailure>) => NextResponse.json(f.body, { status: f.status });

export const notConfigured = () =>
  NextResponse.json(
    { error: "Supabase is not configured (SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY). Nothing can be stored, so nothing was done." },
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
