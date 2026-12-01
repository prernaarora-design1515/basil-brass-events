"use client";

import { useRef, useState } from "react";
import type { Guest, Issue, ParseResult } from "@/lib/types";
import RsvpSimulator from "@/components/RsvpSimulator";
import ThemeToggle from "@/components/ThemeToggle";
import LiveEvents from "@/components/LiveEvents";
import DotDigits from "@/components/DotDigits";

const NAV = [
  { href: "#upload", label: "Upload" },
  { href: "#simulate", label: "Simulator" },
  { href: "#live", label: "Live events" },
];

function Stat({ label, value, tone = "default" }: { label: string; value: React.ReactNode; tone?: "default" | "gold" }) {
  const isNumber = typeof value === "number";
  return (
    <div className="panel p-5">
      <div className="eyebrow">{label}</div>
      <div className={`mt-4 ${tone === "gold" ? "text-amber-700" : "text-stone-900"}`}>
        {isNumber ? <DotDigits value={value} size={5} /> : <span className="text-2xl font-semibold tracking-tight">{value}</span>}
      </div>
    </div>
  );
}

function Card({ title, children, right, step }: { title: string; children: React.ReactNode; right?: React.ReactNode; step?: string }) {
  return (
    <section className="panel">
      <header className="flex items-center justify-between gap-3 px-6 pt-5 pb-1">
        <h2 className="flex items-center gap-2.5 text-[15px] font-semibold text-stone-900">
          {step && <span className="grid h-6 w-6 place-items-center rounded-full bg-stone-100 text-[11px] font-semibold text-stone-600">{step}</span>}
          {title}
        </h2>
        {right}
      </header>
      <div className="p-6 pt-4">{children}</div>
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
          className={`flex items-start gap-3 rounded-2xl px-4 py-3 text-sm ${
            tone === "error" ? "bg-red-50 text-red-900" : "bg-amber-50 text-amber-900"
          }`}
        >
          {loc(i) && <span className="chip shrink-0 bg-white/70 text-stone-700">{loc(i)}</span>}
          <span className="pt-0.5">{i.message}</span>
        </li>
      ))}
    </ul>
  );
  return (
    <div className="space-y-5">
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
    <div className="max-h-[28rem] overflow-auto">
      <table className="table-clean">
        <thead className="sticky top-0 bg-white">
          <tr>
            <th>Row</th><th>ID</th><th>Name</th><th>Email</th><th>VIP</th><th />
          </tr>
        </thead>
        <tbody>
          {guests.map((g) => (
            <tr key={g.row} className={g.hasError ? "bg-red-50" : ""}>
              <td className="text-stone-400 tabular-nums">{g.row}</td>
              <td className="font-mono text-xs text-stone-500">{g.guest_id || "—"}</td>
              <td className="font-medium">{g.name || "—"}</td>
              <td className="text-stone-600">{g.email || <span className="text-red-700">missing</span>}</td>
              <td>
                {g.vip ? <span className="chip bg-amber-400 text-[#141417]">VIP</span> : <span className="text-stone-400">—</span>}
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


  const stepDone = [!!result?.valid, false, false];

  return (
    <div className="min-h-screen">
      {/* top bar */}
      <div className="sticky top-0 z-30 px-4 pt-4 sm:px-6">
        <header className="mx-auto flex max-w-6xl items-center justify-between gap-4 rounded-full bg-white/80 py-2 pr-2 pl-5 shadow-sm ring-1 ring-stone-200/60 backdrop-blur-xl">
          <div className="flex items-baseline gap-3">
            <span className="text-[15px] font-extrabold tracking-tight text-stone-900 uppercase">
              Basil <span className="rounded-md bg-amber-400 px-1.5 text-[#141417]">&amp;</span> Brass
            </span>
            <span className="hidden text-sm text-stone-500 md:inline">RSVP Manager</span>
          </div>
          <nav className="hidden items-center gap-1 sm:flex" aria-label="Sections">
            {NAV.map((n, i) => (
              <a key={n.href} href={n.href} className="inline-flex items-center gap-2 rounded-full px-3.5 py-1.5 text-sm text-stone-600 transition hover:bg-stone-100 hover:text-stone-900">
                <span className={`grid h-5 w-5 place-items-center rounded-full text-[10px] font-semibold ${stepDone[i] ? "bg-amber-400 text-[#141417]" : "bg-stone-100 text-stone-500"}`}>
                  {stepDone[i] ? "✓" : i + 1}
                </span>
                {n.label}
              </a>
            ))}
          </nav>
          <ThemeToggle />
        </header>
      </div>

      <main className="mx-auto max-w-6xl space-y-6 px-4 pt-10 pb-8 sm:px-6">
        {/* title row */}
        <div className="flex flex-wrap items-end justify-between gap-4 px-1">
          <div>
            <p className="eyebrow">{e?.event_id ? `Event ${e.event_id}` : "No event loaded"}</p>
            <h1 className="mt-1 text-3xl font-semibold text-stone-900 sm:text-4xl">{e?.event_name || "RSVP Manager"}</h1>
          </div>
          <span className="chip bg-white text-stone-600 shadow-sm ring-1 ring-stone-200/70">
            <span className="dot text-emerald-600" /> Simulator is a sandbox · Live events send real email
          </span>
        </div>

        <div id="upload" className="grid gap-6 lg:grid-cols-3">
          <div className="lg:col-span-2">
            <Card
              step="1"
              title="Upload event file"
              right={<a className="btn btn-sm btn-secondary" href="/samples/BasilBrass_Input_Template.xlsx" download>Download template</a>}
            >
              <div
                onDragOver={(ev) => { ev.preventDefault(); setDragging(true); }}
                onDragLeave={() => setDragging(false)}
                onDrop={(ev) => { ev.preventDefault(); setDragging(false); const f = ev.dataTransfer.files?.[0]; if (f) upload(f); }}
                className={`flex flex-col items-center justify-center rounded-2xl border-2 border-dashed px-6 py-10 text-center transition ${dragging ? "border-stone-900 bg-amber-50" : "border-stone-300 bg-stone-100"}`}
              >
                <div className="mb-3 grid h-11 w-11 place-items-center rounded-full bg-white text-stone-700 shadow-sm">
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 16V4M6 10l6-6 6 6M4 20h16" /></svg>
                </div>
                <p className="text-sm text-stone-600">Drag &amp; drop the Excel file here, or</p>
                <button type="button" onClick={() => inputRef.current?.click()} disabled={loading} className="btn btn-primary mt-3">
                  {loading ? "Validating…" : "Choose .xlsx file"}
                </button>
                <input ref={inputRef} data-testid="file-input" type="file" accept=".xlsx" className="hidden"
                  onChange={(ev) => { const f = ev.target.files?.[0]; if (f) upload(f); }} />
                <p className="mt-4 text-xs text-stone-500">Needs a <b>Guests</b> sheet (guest_id, name, email, vip) and an <b>Event</b> sheet (one row).</p>
              </div>
            </Card>
          </div>
          <section className="glow-pink panel flex min-h-[16rem] flex-col justify-between p-6">
            <div>
              <span className="chip bg-[#fcfcfd]/85 text-[#141417]">Demo</span>
              <p className="mt-3 max-w-[12rem] text-sm font-medium">12 guests, capacity 10. Opens the simulator; nothing is emailed.</p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                data-testid="load-demo"
                onClick={loadDemo}
                disabled={loading}
                className="btn bg-[#141417] text-[#fcfcfd] hover:bg-[#2e2e35]"
              >
                {loading ? "Loading…" : "Load demo event"}
              </button>
              <a className="btn btn-sm bg-[#fcfcfd]/85 text-[#141417] hover:bg-[#fcfcfd]" href="/samples/BasilBrass_Demo_Capacity.xlsx" download>Download file</a>
            </div>
          </section>
        </div>

        {result && (
          <>
            <div
              role="status"
              data-testid="status-banner"
              className={`flex items-center gap-3 rounded-2xl px-5 py-4 text-sm font-medium ${
                result.valid ? "bg-emerald-50 text-emerald-900" : "bg-red-50 text-red-900"
              }`}
            >
              <span className={`grid h-6 w-6 shrink-0 place-items-center rounded-full text-xs text-white ${result.valid ? "bg-emerald-600" : "bg-red-700"}`}>{result.valid ? "✓" : "!"}</span>
              {result.valid
                ? `${result.fileName ?? "File"} is valid and ready. ${result.issues.length ? "See warnings below." : ""}`
                : `${result.fileName ?? "File"} has problems. Nothing will go out to guests until these are fixed — correct the file and upload it again.`}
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
                  <dl className="grid grid-cols-1 gap-x-10 gap-y-1 text-sm sm:grid-cols-2">
                    {[
                      ["Event name", e.event_name],
                      ["Event ID", e.event_id],
                      ["Venue capacity", e.venue_capacity],
                      ["Host email", e.host_email],
                      ["Reminder gap", e.reminder_gap_minutes != null ? `${e.reminder_gap_minutes} minutes` : null],
                      ["RSVP window", e.rsvp_window_minutes != null ? `${e.rsvp_window_minutes} minutes after first email` : null],
                    ].map(([k, v]) => (
                      <div key={String(k)} className="flex justify-between gap-4 border-b border-stone-100 py-2.5">
                        <dt className="text-stone-500">{k}</dt>
                        <dd className="text-right font-medium">{v === null || v === "" ? <span className="text-red-700">invalid / missing</span> : v}</dd>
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
                    <ul className="space-y-2">
                      {vips.map((g) => (
                        <li key={g.row} className="inset flex items-center gap-3 p-3 text-sm">
                          <span className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-amber-400 text-xs font-bold text-[#141417]">
                            {(g.name || "?").split(" ").map((w) => w[0]).slice(0, 2).join("")}
                          </span>
                          <div className="min-w-0">
                            <div className="truncate font-medium">{g.name || "—"} <span className="font-mono text-xs text-stone-400">{g.guest_id}</span></div>
                            <div className="truncate text-xs text-stone-500">{g.email}</div>
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </Card>
              </div>
            )}

            <div id="simulate">
              {result.valid && result.event ? (
                <RsvpSimulator key={uploadId} event={result.event} guests={result.guests} />
              ) : (
                <div className="inset px-5 py-4 text-sm text-stone-600">
                  The RSVP engine stays locked until the file is valid. Fix the errors above and upload again.
                </div>
              )}
            </div>
          </>
        )}

        <div id="live">
          <LiveEvents pendingFile={pendingFile} fileIsValid={!!result?.valid} />
        </div>
      </main>

      <footer className="mx-auto max-w-6xl px-4 pt-4 pb-10 sm:px-6">
        <div className="flex flex-col gap-3 border-t border-stone-200 pt-6 text-xs text-stone-500 sm:flex-row sm:items-center sm:justify-between">
          <div className="space-y-1">
            <p className="font-medium text-stone-700">Submitted by Prerna Arora · Mesa School of Business (PG27)</p>
            <p>AI with Mihirr Sose · Term 2 Mid-term Build: Basil &amp; Brass Events · December 2026</p>
          </div>
          <a className="btn btn-sm btn-secondary" href="https://github.com/prernaarora-design1515/basil-brass-events" target="_blank" rel="noopener noreferrer">
            GitHub repository
          </a>
        </div>
      </footer>
    </div>
  );
}
