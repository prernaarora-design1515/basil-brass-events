import { NextResponse } from "next/server";
import { checkAccess } from "@/lib/live/auth";
import { eventKeyOf } from "@/lib/live/config";
import { authResponse, buildDeps, errorResponse, notConfigured } from "@/lib/live/runtime";
import { deleteEvent, eventView, requeueFailed, runDue, startEvent, tickEvent } from "@/lib/live/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

type Ctx = { params: Promise<{ id: string }> };

export async function GET(req: Request, ctx: Ctx) {
  const { deps, config } = buildDeps();
  const denied = checkAccess(req, config);
  if (denied) return authResponse(denied);
  if (!deps) return notConfigured();
  try {
    return NextResponse.json(await eventView(deps, eventKeyOf((await ctx.params).id)));
  } catch (e) {
    return errorResponse(e);
  }
}

/** POST { action: "start" | "run" | "tick" | "requeue" } */
export async function POST(req: Request, ctx: Ctx) {
  const { deps, config } = buildDeps();
  const denied = checkAccess(req, config);
  if (denied) return authResponse(denied);
  if (!deps) return notConfigured();
  const key = eventKeyOf((await ctx.params).id);
  let action = "";
  try { action = String(((await req.json()) as { action?: unknown }).action ?? ""); } catch { /* fall through */ }
  try {
    switch (action) {
      case "start": return NextResponse.json(await startEvent(deps, key));
      case "run": return NextResponse.json(await runDue(deps, key));
      case "tick": return NextResponse.json(await tickEvent(deps, key));
      case "requeue": return NextResponse.json({ requeued: await requeueFailed(deps, key) });
      default: return NextResponse.json({ error: 'Unknown action. Use "start", "run", "tick" or "requeue".' }, { status: 400 });
    }
  } catch (e) {
    return errorResponse(e);
  }
}

export async function DELETE(req: Request, ctx: Ctx) {
  const { deps, config } = buildDeps();
  const denied = checkAccess(req, config);
  if (denied) return authResponse(denied);
  if (!deps) return notConfigured();
  try {
    await deleteEvent(deps, eventKeyOf((await ctx.params).id));
    return NextResponse.json({ deleted: true });
  } catch (e) {
    return errorResponse(e);
  }
}
