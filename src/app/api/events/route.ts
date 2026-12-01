import { NextResponse } from "next/server";
import { parseWorkbook } from "@/lib/parseWorkbook";
import { checkAccess } from "@/lib/live/auth";
import { integrationStatus } from "@/lib/live/config";
import { authResponse, buildDeps, errorResponse, notConfigured } from "@/lib/live/runtime";
import { createEvent, listEventsView } from "@/lib/live/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_BYTES = 4 * 1024 * 1024;

export async function GET(req: Request) {
  const { deps, config } = buildDeps();
  const denied = checkAccess(req, config);
  if (denied) return authResponse(denied);
  const integrations = integrationStatus(config);
  if (!deps) return NextResponse.json({ integrations, events: [], storeError: "The database is not configured (DATABASE_URL)." });
  try {
    return NextResponse.json({ integrations, events: await listEventsView(deps) });
  } catch (e) {
    return errorResponse(e);
  }
}

/** Create a live event from an uploaded Excel file. Re-validates server-side; never trusts the browser's parse. */
export async function POST(req: Request) {
  const { deps, config } = buildDeps();
  const denied = checkAccess(req, config);
  if (denied) return authResponse(denied);
  if (!deps) return notConfigured();
  let form: FormData;
  try { form = await req.formData(); } catch { return NextResponse.json({ error: "Could not read the upload." }, { status: 400 }); }
  const file = form.get("file");
  if (!(file instanceof File) || !file.name.toLowerCase().endsWith(".xlsx")) return NextResponse.json({ error: "Upload an .xlsx file." }, { status: 400 });
  if (file.size === 0 || file.size > MAX_BYTES) return NextResponse.json({ error: "File is empty or larger than 4 MB." }, { status: 400 });
  const parsed = await parseWorkbook(await file.arrayBuffer(), file.name);
  if (!parsed.valid || !parsed.event) return NextResponse.json({ error: "The file is not valid; nothing was created.", issues: parsed.issues }, { status: 422 });
  try {
    const key = await createEvent(deps, { event: parsed.event, guests: parsed.guests });
    return NextResponse.json({ event_key: key }, { status: 201 });
  } catch (e) {
    return errorResponse(e);
  }
}
