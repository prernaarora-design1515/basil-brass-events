import { NextResponse } from "next/server";
import nodemailer from "nodemailer";
import { checkAdmin } from "@/lib/live/auth";
import { runDiagnostics } from "@/lib/live/diagnostics";
import { neonQuery } from "@/lib/live/neonStore";
import { authResponse, buildDeps } from "@/lib/live/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** Admin-only, read-only live checks of Neon, Gemini and Resend. Returns pass/fail and non-secret facts, never a credential. */
export async function GET(req: Request) {
  const { config } = buildDeps();
  const denied = checkAdmin(req, config);
  if (denied) return authResponse(denied);
  const origin = new URL(req.url).origin;
  const gmailVerify = config.emailProvider === "gmail" && config.gmailUser && config.gmailAppPassword
    ? () => nodemailer.createTransport({ host: "smtp.gmail.com", port: 465, secure: true, auth: { user: config.gmailUser, pass: config.gmailAppPassword }, connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 15_000 }).verify()
    : undefined;
  const d = await runDiagnostics({ cfg: config, query: config.databaseUrl ? neonQuery(config.databaseUrl) : null, origin, gmailVerify });
  return NextResponse.json(d);
}
