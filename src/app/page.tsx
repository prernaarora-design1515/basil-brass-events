"use client";

import { useRef, useState } from "react";
import type { Guest, Issue, ParseResult } from "@/lib/types";
import RsvpSimulator from "@/components/RsvpSimulator";
import ThemeToggle from "@/components/ThemeToggle";
import LiveEvents from "@/components/LiveEvents";

function Stat({ label, value, tone = "default" }: { label: string; value: React.ReactNode; tone?: "default" | "gold" }) {
  return (
    <div className="rounded-xl bg-white p-5 shadow-sm">
      <div className="text-xs font-medium uppercase tracking-wide text-stone-500">{label}</div>
      <div className={`mt-2 text-3xl font-light tabular-nums ${tone === "gold" ? "text-amber-700" : "text-emerald-900"}`}>{value}</div>
    </div>
  );
}

function Card({ title, children, right }: { title: string; children: React.ReactNode; right?: React.ReactNode }) {
  return (
    <section className="rounded-xl bg-white shadow-sm">
      <header className="flex items-center justify-between border-b border-stone-100 px-6 py-4">
        <h2 className="text-sm font-semibold text-stone-800">{title}</h2>
        {right}
      </header>
      <div className="p-6">{children}</div>
    </section>
  );
}

function IssueList({ issues }: { issues: Issue[] }) {
  const errors = issues.filter((i) => i.severity === "error");
  const warnings = issues.filter((i) => i.severity === "warning");
  const loc = (i: Issue) => [i.sheet, i.row ? `row ${i.row}` : null, i.field].filter(Boolean).join(" · ");
  const render = (list: Issue[], tone: "error" | "warning") => (
    <ul className="space-y-2">
      {list.map((i, idx) => (
        <li
          key={idx}
          className={`rounded-lg border px-3 py-2 text-sm ${
            tone === "error" ? "border-red-200 bg-red-50 text-red-900" : "border-amber-200 bg-amber-50 text-amber-900"
          }`}
        >
          {loc(i) && <span className="mr-2 rounded bg-white/70 px-1.5 py-0.5 text-xs font-medium">{loc(i)}</span>}
          {i.message}
        </li>
      ))}
    </ul>
  );
  return (
    <div className="space-y-4">
      {errors.length > 0 && (
        <div>
          <h3 className="mb-2 text-sm font-semibold text-red-800">Errors ({errors.length}) — must be fixed before anything can be sent</h3>
          {render(errors, "error")}
        </div>
      )}
      {warnings.length > 0 && (
        <div>
          <h3 className="mb-2 text-sm font-semibold text-amber-800">Warnings ({warnings.length})</h3>
          {render(warnings, "warning")}
        </div>
      )}
    </div>
  );
}

function GuestTable({ guests }: { guests: Guest[] }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-left text-sm">
        <thead>
          <tr className="border-b border-stone-200 text-xs uppercase tracking-wide text-stone-500">
            <th className="py-2 pr-4">Row</th><th className="py-2 pr-4">ID</th><th className="py-2 pr-4">Name</th>
            <th className="py-2 pr-4">Email</th><th className="py-2">VIP</th>
          </tr>
        </thead>
        <tbody>
          {guests.map((g) => (
            <tr key={g.row} className={`border-b border-stone-100 ${g.hasError ? "bg-red-50" : ""}`}>
              <td className="py-2 pr-4 text-stone-400">{g.row}</td>
              <td className="py-2 pr-4 font-mono text-xs">{g.guest_id || "—"}</td>
              <td className="py-2 pr-4">{g.name || "—"}</td>
              <td className="py-2 pr-4">{g.email || <span className="text-red-700">missing</span>}</td>
              <td className="py-2">
                {g.vip ? <span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs font-semibold text-amber-800">VIP</span> : <span className="text-stone-400">—</span>}
              </td>
              <td>{g.hasError && <span className="text-xs font-medium text-red-700">invalid</span>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default function Home() {
  const [result, setResult] = useState<ParseResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [uploadId, setUploadId] = useState(0);
  const [pendingFile, setPendingFile] = useState<File | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  async function upload(file: File) {
    setLoading(true);
    setResult(null);
    setPendingFile(file);
    try {
      const fd = new FormData();
      fd.append("file", file);
      const res = await fetch("/api/parse", { method: "POST", body: fd });
      const text = await res.text();
      let data: ParseResult;
      try {
        data = JSON.parse(text);
      } catch {
        data = {
          valid: false, fileName: file.name, event: null, guests: [],
          issues: [{ severity: "error", message: `The server returned an unexpected response (HTTP ${res.status}). The file may be too large.` }],
        };
      }
      setResult(data);
      setUploadId((n) => n + 1);
    } catch {
      setResult({
        valid: false, fileName: file.name, event: null, guests: [],
        issues: [{ severity: "error", message: "Could not reach the server. Check your connection and try again." }],
      });
    } finally {
      setLoading(false);
      if (inputRef.current) inputRef.current.value = "";
    }
  }

  async function loadDemo() {
    try {
      const r = await fetch("/samples/BasilBrass_Demo_Capacity.xlsx");
      if (!r.ok) throw new Error(String(r.status));
      const blob = await r.blob();
      await upload(new File([blob], "BasilBrass_Demo_Capacity.xlsx", { type: blob.type }));
    } catch {
      setResult({ valid: false, fileName: "BasilBrass_Demo_Capacity.xlsx", event: null, guests: [], issues: [{ severity: "error", message: "Could not load the demo file. Check your connection and try again." }] });
    }
  }

  const vips = result?.guests.filter((g) => g.vip) ?? [];
  const e = result?.event;

  return (
    <div className="min-h-screen">
      <div className="mx-auto max-w-6xl px-6 pt-6">
        <header className="flex items-center justify-between rounded-xl bg-white px-6 py-3 shadow-sm">
          <div className="flex items-baseline gap-3">
            <h1 className="text-lg font-extrabold uppercase tracking-tight text-stone-900">
              Basil <span className="rounded-sm bg-amber-400 px-1.5 text-[#1f1d1b]">&amp;</span> Brass
            </h1>
            <span className="text-sm text-stone-500">RSVP Manager</span>
          </div>
          <div className="flex items-center gap-3">
            <span className="hidden rounded-full border border-stone-200 px-3 py-1 text-xs text-stone-600 sm:inline">Simulator is a sandbox · Live events send real email</span>
            <ThemeToggle />
          </div>
        </header>
      </div>

      <main className="mx-auto max-w-6xl space-y-6 px-6 py-8">
        <div className="grid gap-6 lg:grid-cols-3">
          <div className="lg:col-span-2">
          <Card
            title="1. Upload event file"
            right={<a className="text-xs font-medium text-emerald-800 underline" href="/samples/BasilBrass_Input_Template.xlsx" download>Download template</a>}
          >
            <div
              onDragOver={(ev) => { ev.preventDefault(); setDragging(true); }}
              onDragLeave={() => setDragging(false)}
              onDrop={(ev) => { ev.preventDefault(); setDragging(false); const f = ev.dataTransfer.files?.[0]; if (f) upload(f); }}
              className={`flex flex-col items-center justify-center rounded-xl border-2 border-dashed px-6 py-10 text-center transition ${dragging ? "border-emerald-600 bg-emerald-50" : "border-stone-300 bg-stone-50"}`}
            >
              <p className="text-sm text-stone-600">Drag &amp; drop the Excel file here, or</p>
              <button
                type="button"
                onClick={() => inputRef.current?.click()}
                disabled={loading}
                className="mt-3 rounded-lg bg-emerald-900 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-800 disabled:opacity-50"
              >
                {loading ? "Validating…" : "Choose .xlsx file"}
              </button>
              <input ref={inputRef} data-testid="file-input" type="file" accept=".xlsx" className="hidden"
                onChange={(ev) => { const f = ev.target.files?.[0]; if (f) upload(f); }} />
              <p className="mt-3 text-xs text-stone-500">Want a tight venue to test capacity and the waitlist? <a className="underline" href="/samples/BasilBrass_Demo_Capacity.xlsx" download>Download the demo file</a> (12 test guests, capacity 10).</p>
              <p className="mt-1 text-xs text-stone-500">Needs a <b>Guests</b> sheet (guest_id, name, email, vip) and an <b>Event</b> sheet (one row).</p>
            </div>
          </Card>
          </div>
          <section className="demo-card flex min-h-[15rem] flex-col justify-between rounded-xl p-6 shadow-sm">
            <div>
              <h2 className="text-sm font-semibold">Demo</h2>
              <p className="mt-1 max-w-[12rem] text-sm font-medium">12 guests, capacity 10. Opens the simulator; nothing is emailed.</p>
            </div>
            <button
              type="button"
              data-testid="load-demo"
              onClick={loadDemo}
              disabled={loading}
              className="self-start rounded-full bg-[#fbfbfc] px-5 py-2 text-sm font-medium text-[#17171a] shadow-sm hover:bg-[#ffffff] disabled:opacity-50"
            >
              {loading ? "Loading…" : "Load demo event"}
            </button>
          </section>
        </div>


        {result && (
          <>
            <div
              role="status"
              data-testid="status-banner"
              className={`rounded-xl border px-5 py-4 text-sm font-medium ${
                result.valid ? "border-emerald-200 bg-emerald-50 text-emerald-900" : "border-red-200 bg-red-50 text-red-900"
              }`}
            >
              {result.valid
                ? `✓ ${result.fileName ?? "File"} is valid and ready. ${result.issues.length ? "See warnings below." : ""}`
                : `✗ ${result.fileName ?? "File"} has problems. Nothing will go out to guests until these are fixed — correct the file and upload it again.`}
            </div>

            {result.issues.length > 0 && (
              <Card title="Validation results"><IssueList issues={result.issues} /></Card>
            )}

            {e && (
              <>
                <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
                  <Stat label="Guests" value={result.guests.length} />
                  <Stat label="VIPs" value={vips.length} tone="gold" />
                  <Stat label="Venue capacity" value={e.venue_capacity ?? "—"} />
                  <Stat label="Event ID" value={e.event_id || "—"} />
                </div>

                <Card title="Event details">
                  <dl className="grid grid-cols-1 gap-x-8 gap-y-3 text-sm sm:grid-cols-2">
                    {[
                      ["Event name", e.event_name],
                      ["Event ID", e.event_id],
                      ["Venue capacity", e.venue_capacity],
                      ["Host email", e.host_email],
                      ["Reminder gap", e.reminder_gap_minutes != null ? `${e.reminder_gap_minutes} minutes` : null],
                      ["RSVP window", e.rsvp_window_minutes != null ? `${e.rsvp_window_minutes} minutes after first email` : null],
                    ].map(([k, v]) => (
                      <div key={String(k)} className="flex justify-between border-b border-stone-100 pb-2">
                        <dt className="text-stone-500">{k}</dt>
                        <dd className="font-medium">{v === null || v === "" ? <span className="text-red-700">invalid / missing</span> : v}</dd>
                      </div>
                    ))}
                  </dl>
                </Card>
              </>
            )}

            {result.guests.length > 0 && (
              <div className="grid gap-6 lg:grid-cols-3">
                <div className="lg:col-span-2">
                  <Card title={`Guest list (${result.guests.length})`}><GuestTable guests={result.guests} /></Card>
                </div>
                <Card title={`VIPs (${vips.length})`}>
                  {vips.length === 0 ? (
                    <p className="text-sm text-stone-500">No VIPs in this list.</p>
                  ) : (
                    <ul className="space-y-3">
                      {vips.map((g) => (
                        <li key={g.row} className="text-sm">
                          <div className="font-medium">{g.name || "—"} <span className="font-mono text-xs text-stone-400">{g.guest_id}</span></div>
                          <div className="text-stone-500">{g.email}</div>
                        </li>
                      ))}
                    </ul>
                  )}
                </Card>
              </div>
            )}

            {result.valid && result.event ? (
              <RsvpSimulator key={uploadId} event={result.event} guests={result.guests} />
            ) : (
              <div className="rounded-xl border border-stone-200 bg-stone-100 px-5 py-4 text-sm text-stone-600">
                The RSVP engine stays locked until the file is valid. Fix the errors above and upload again.
              </div>
            )}
          </>
        )}

        <LiveEvents pendingFile={pendingFile} fileIsValid={!!result?.valid} />
      </main>

      <footer className="mx-auto max-w-6xl px-6 pb-10 pt-4">
        <div className="flex flex-col gap-2 border-t border-stone-200 pt-6 text-xs text-stone-500 sm:flex-row sm:items-center sm:justify-between">
          <div className="space-y-1">
            <p className="font-medium text-stone-700">Submitted by Prerna Arora · Mesa School of Business (PG27)</p>
            <p>AI with Mihirr Sose · Term 2 Mid-term Build: Basil &amp; Brass Events · December 2026</p>
          </div>
          <a className="underline hover:text-stone-900" href="https://github.com/prernaarora-design1515/basil-brass-events" target="_blank" rel="noopener noreferrer">
            GitHub repository
          </a>
        </div>
      </footer>
    </div>
  );
}
