import { NextResponse } from "next/server";
import { buildDeps, notConfigured } from "@/lib/live/runtime";
import { handleResendWebhook } from "@/lib/live/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** Resend webhook (Svix-signed). The signature is verified against the RAW body before anything else happens. */
export async function POST(req: Request) {
  const { deps } = buildDeps();
  if (!deps) return notConfigured();
  const rawBody = await req.text();
  const r = await handleResendWebhook(deps, {
    rawBody,
    headers: { id: req.headers.get("svix-id"), timestamp: req.headers.get("svix-timestamp"), signature: req.headers.get("svix-signature") },
  });
  return NextResponse.json(r.body, { status: r.status });
}
