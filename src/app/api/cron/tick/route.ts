import { NextResponse } from "next/server";
import { checkCron } from "@/lib/live/auth";
import { authResponse, buildDeps, errorResponse, notConfigured } from "@/lib/live/runtime";
import { tick } from "@/lib/live/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

async function handle(req: Request) {
  const { deps, config } = buildDeps();
  const denied = checkCron(req, config);
  if (denied) return authResponse(denied);
  if (!deps) return notConfigured();
  try {
    return NextResponse.json(await tick(deps));
  } catch (e) {
    return errorResponse(e);
  }
}

// Vercel Cron issues GET; an external scheduler (cron-job.org, GitHub Actions, ...) can use POST.
export const GET = handle;
export const POST = handle;
