import { NextResponse } from "next/server";
import { parseWorkbook } from "@/lib/parseWorkbook";
import type { ParseResult } from "@/lib/types";

export const runtime = "nodejs";
const MAX_BYTES = 4 * 1024 * 1024; // stays under Vercel's 4.5 MB request limit

function failure(message: string, fileName?: string): ParseResult {
  return { valid: false, fileName, issues: [{ severity: "error", message }], event: null, guests: [] };
}

export async function POST(req: Request) {
  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return NextResponse.json(failure("The upload could not be read. Please try again."), { status: 400 });
  }
  const file = form.get("file");
  if (!(file instanceof File))
    return NextResponse.json(failure("No file was uploaded."), { status: 400 });
  if (!file.name.toLowerCase().endsWith(".xlsx"))
    return NextResponse.json(failure("Please upload an Excel .xlsx file.", file.name), { status: 400 });
  if (file.size === 0) return NextResponse.json(failure("The uploaded file is empty.", file.name), { status: 400 });
  if (file.size > MAX_BYTES)
    return NextResponse.json(failure("The file is larger than 4 MB.", file.name), { status: 413 });

  const result = await parseWorkbook(await file.arrayBuffer(), file.name);
  return NextResponse.json(result);
}
