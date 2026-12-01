"use client";

import { useCallback, useEffect, useRef, useState } from "react";

type Part = { ready: boolean; missing: string[] };
type Integrations = { database: Part; emailSending: Part; emailReceiving: Part; ai: Part; adminAuth: Part; cron: Part };
type EventListItem = { event_key: string; event_id: string; event_name: string; guests: number; started: boolean; closed: boolean; closesAt: number | null; finished?: boolean };
type GuestView = {
  guest_id: string; name: string; email: string; vip: boolean; status: string; seats: number; plusOnes: number; plusOnesSpecified: boolean;
  decision: string; unclear: boolean; optedOut: boolean; clarification: string; initialSentAt: number | null; remindersSent: number; dietary: string[];
};
type InboundView = { message_id: string; from_email: string | null; guest_id: string | null; status: string; attempts: number; note: string | null; created_at: string };
type EventDetail = {
  event_key: string;
  state: { config: { event_id: string; event_name: string; venue_capacity: number }; guests: GuestView[]; startedAt: number | null; closesAt: number | null; closed: boolean; escalations: { guest_id: string; name: string; reason: string }[]; sendFailures?: Record<string, number> };
  summary: { seatsUsed: number; seatsRemaining: number; attending: number; waitlisted: number; unclearCount: number };
  due: { guest_id: string; kind: string }[];
  final: {
    finalized: boolean; hostReportSent: boolean; hostEmailsDue: number;
    escalations: { guest_id: string; name: string; reason: string; notified: boolean }[];
    report: { lines: { guest_id: string; status: string; seats: number }[]; totalHeadcount: number; dietary: Record<string, number> };
  } | null;
  inbound: InboundView[];
};

const LABELS: Record<keyof Integrations, string> = {
  database: "Neon (storage)", emailSending: "Resend (sending)", emailReceiving: "Resend (receiving webhook)", ai: "Gemini (reply understanding)",
  adminAuth: "Admin token", cron: "Scheduler secret",
};
const BADGE: Record<string, string> = {
  ATTENDING: "bg-emerald-100 text-emerald-900", DECLINED: "bg-stone-200 text-stone-700", WAITLISTED: "bg-amber-100 text-amber-900",
  NO_REPLY: "bg-red-100 text-red-800", PENDING: "bg-sky-100 text-sky-900",
};
const INBOUND_TONE: Record<string, string> = {
  applied: "text-emerald-800", rejected: "text-amber-800", ignored: "text-stone-500", unmatched: "text-red-700", quarantined: "text-red-700", pending: "text-sky-800", failed: "text-red-700",
};
const fmt = (t: number | null) => (t ? new Date(t).toLocaleString() : "—");

export default function LiveEvents({ pendingFile, fileIsValid }: { pendingFile: File | null; fileIsValid: boolean }) {
  const [token, setTokenState] = useState("");
  // Kept in sessionStorage (cleared when the tab closes) so a page refresh does not ask again.
  useEffect(() => {
    try { const t = window.sessionStorage.getItem("bb_admin_token"); if (t) setTokenState(t); } catch { /* storage unavailable */ }
  }, []);
  const setToken = (t: string) => {
    setTokenState(t);
    try { window.sessionStorage.setItem("bb_admin_token", t); } catch { /* storage unavailable */ }
  };
  const [integrations, setIntegrations] = useState<Integrations | null>(null);
  const [events, setEvents] = useState<EventListItem[] | null>(null);
  const [detail, setDetail] = useState<EventDetail | null>(null);
  const [msg, setMsg] = useState<{ tone: "ok" | "err"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmStart, setConfirmStart] = useState(false);
  const [diag, setDiag] = useState<{ name: string; status: string; detail: string }[] | null>(null);

  const call = useCallback(async (path: string, init: RequestInit = {}) => {
    const res = await fetch(path, { ...init, headers: { ...(init.headers ?? {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) } });
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try { json = JSON.parse(text); } catch { /* keep empty */ }
    return { res, json };
  }, [token]);

  const fail = (json: Record<string, unknown>, status: number) => {
    const issues = Array.isArray(json.issues) ? ` (${(json.issues as { message: string }[]).slice(0, 3).map((i) => i.message).join("; ")})` : "";
    setMsg({ tone: "err", text: `${typeof json.error === "string" ? json.error : `Request failed (HTTP ${status}).`}${issues}` });
  };

  const load = useCallback(async () => {
    setBusy(true); setMsg(null);
    try {
      const { res, json } = await call("/api/events");
      if (!res.ok) { setEvents(null); setIntegrations((json.integrations as Integrations) ?? null); return fail(json, res.status); }
      setIntegrations(json.integrations as Integrations);
      setEvents(json.events as EventListItem[]);
      if (typeof json.storeError === "string") setMsg({ tone: "err", text: json.storeError });
    } catch { setMsg({ tone: "err", text: "Could not reach the server." }); } finally { setBusy(false); }
  }, [call]);

  // Built-in scheduler. Vercel's free plan only runs cron once a day, but reminders (e.g. every 15 min) and the final
  // report (e.g. 45 min after the first email) must go out on time. While this page is open it nudges every started,
  // unfinished event once a minute (the server decides what is due and never sends anything twice); opening the page
  // later also catches up on anything overdue.
  const eventsRef = useRef<EventListItem[] | null>(null);
  eventsRef.current = events;
  const detailKeyRef = useRef<string | null>(null);
  detailKeyRef.current = detail?.event_key ?? null;
  const tickDue = useCallback(async () => {
    const due = (eventsRef.current ?? []).filter((e) => e.started && !e.finished);
    if (!due.length) return;
    for (const e of due) {
      try { await fetch(`/api/events/${encodeURIComponent(e.event_key)}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "tick" }) }); } catch { /* try again next minute */ }
    }
    try {
      const res = await fetch("/api/events");
      if (res.ok) setEvents(((await res.json()) as { events: EventListItem[] }).events);
      const k = detailKeyRef.current;
      if (k) { const r = await fetch(`/api/events/${encodeURIComponent(k)}`); if (r.ok) setDetail((await r.json()) as EventDetail); }
    } catch { /* ignore */ }
  }, []);
  useEffect(() => {
    void (async () => { await load(); await tickDue(); })();
    const id = setInterval(() => { void tickDue(); }, 60_000);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function runChecks() {
    setBusy(true); setMsg(null);
    try {
      const { res, json } = await call("/api/diagnostics");
      if (!res.ok) return fail(json, res.status);
      setDiag(json.checks as { name: string; status: string; detail: string }[]);
    } catch { setMsg({ tone: "err", text: "Could not reach the server." }); } finally { setBusy(false); }
  }

  async function open(key: string) {
    setBusy(true); setConfirmStart(false);
    try {
      const { res, json } = await call(`/api/events/${encodeURIComponent(key)}`);
      if (!res.ok) return fail(json, res.status);
      setDetail(json as unknown as EventDetail);
    } finally { setBusy(false); }
  }

  async function createFromUpload() {
    if (!pendingFile) return;
    setBusy(true); setMsg(null);
    try {
      const fd = new FormData(); fd.append("file", pendingFile);
      const { res, json } = await call("/api/events", { method: "POST", body: fd });
      if (!res.ok) return fail(json, res.status);
      setMsg({ tone: "ok", text: `Live event "${json.event_key}" created. Nothing has been sent yet.` });
      await load();
      await open(String(json.event_key));
    } finally { setBusy(false); }
  }

  async function action(a: "start" | "run" | "tick" | "requeue") {
    if (!detail) return;
    setBusy(true); setMsg(null); setConfirmStart(false);
    try {
      const { res, json } = await call(`/api/events/${encodeURIComponent(detail.event_key)}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: a }) });
      if (!res.ok) return fail(json, res.status);
      setMsg({ tone: "ok", text: `${a}: ${JSON.stringify(json)}` });
      await open(detail.event_key);
      await load();
    } finally { setBusy(false); }
  }

  const missingAny = integrations && Object.values(integrations).some((p) => !p.ready);
  const s = detail?.state;
  const toSend = s ? s.guests.filter((g) => g.initialSentAt === null).length : 0;

  return (
    <section className="rounded-xl border border-stone-200 bg-white shadow-sm" data-testid="live-panel">
      <header className="flex items-center justify-between border-b border-stone-100 px-5 py-3">
        <h2 className="text-sm font-semibold text-stone-800">Live events (real emails)</h2>
        <span className="rounded-full bg-amber-100 px-3 py-1 text-xs font-medium text-amber-900">Sends real email once started</span>
      </header>
      <div className="space-y-5 p-5">
        <div className="flex flex-wrap items-center gap-3">
          <button data-testid="connect" onClick={load} disabled={busy} className="rounded-lg bg-emerald-900 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-800 disabled:opacity-40">
            {busy ? "Working…" : "Refresh"}
          </button>
          <details className="text-xs text-stone-500">
            <summary className="cursor-pointer">Owner tools (not needed to use the app)</summary>
            <div className="mt-2 flex flex-wrap items-end gap-3">
              <label className="text-xs font-medium text-stone-600">
                Admin token (only for the owner diagnostics)
                <input data-testid="admin-token" type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)}
                  className="mt-1 block w-64 rounded-lg border border-stone-300 px-3 py-2 text-sm" placeholder="kept for this browser tab only" />
              </label>
              <button data-testid="run-checks" onClick={runChecks} disabled={busy || !token} className="rounded-lg border border-emerald-900 px-4 py-2 text-sm font-medium text-emerald-900 hover:bg-emerald-50 disabled:opacity-40">
                Run live checks (read-only)
              </button>
            </div>
          </details>
        </div>

        {msg && (
          <div role="status" data-testid="live-msg" className={`break-words rounded-lg border px-4 py-3 text-sm ${msg.tone === "ok" ? "border-emerald-200 bg-emerald-50 text-emerald-900" : "border-red-200 bg-red-50 text-red-900"}`}>{msg.text}</div>
        )}

        {diag && (
          <div data-testid="live-checks">
            <div className="mb-2 text-xs font-semibold uppercase tracking-wide text-stone-500">Live checks</div>
            <ul className="space-y-1">
              {diag.map((d) => (
                <li key={d.name} className={`rounded-lg border px-3 py-2 text-sm ${d.status === "pass" ? "border-emerald-200 bg-emerald-50 text-emerald-900" : d.status === "warn" ? "border-amber-200 bg-amber-50 text-amber-900" : "border-red-200 bg-red-50 text-red-900"}`}>
                  <span className="font-medium">{d.status === "pass" ? "✓" : d.status === "warn" ? "!" : "✗"} {d.name}</span>: {d.detail}
                </li>
              ))}
            </ul>
          </div>
        )}

        {integrations && (
          <div data-testid="integration-status">
            <div className="mb-2 text-xs font-semibold uppercase tracking-wide text-stone-500">Integration status</div>
            <ul className="grid gap-2 sm:grid-cols-2">
              {(Object.keys(LABELS) as (keyof Integrations)[]).map((k) => (
                <li key={k} className={`rounded-lg border px-3 py-2 text-sm ${integrations[k].ready ? "border-emerald-200 bg-emerald-50 text-emerald-900" : "border-red-200 bg-red-50 text-red-900"}`}>
                  <span className="font-medium">{integrations[k].ready ? "✓" : "✗"} {LABELS[k]}</span>
                  {!integrations[k].ready && <div className="mt-0.5 font-mono text-xs">missing: {integrations[k].missing.join(", ")}</div>}
                </li>
              ))}
            </ul>
            {missingAny && <p className="mt-2 text-xs text-stone-600">Missing items are set as environment variables (see docs/SETUP.md). Nothing is sent and no reply is processed until the needed ones are present.</p>}
          </div>
        )}

        {events && (
          <div className="grid gap-5 lg:grid-cols-3">
            <div className="space-y-3">
              <div className="text-xs font-semibold uppercase tracking-wide text-stone-500">Events</div>
              {events.length === 0 && <p className="text-sm text-stone-500">No live events yet.</p>}
              <ul className="space-y-2">
                {events.map((e) => (
                  <li key={e.event_key}>
                    <button data-testid="event-item" onClick={() => open(e.event_key)} className={`w-full rounded-lg border px-3 py-2 text-left text-sm hover:bg-stone-50 ${detail?.event_key === e.event_key ? "border-emerald-700" : "border-stone-200"}`}>
                      <div className="font-medium">{e.event_name} <span className="font-mono text-xs text-stone-400">{e.event_id}</span></div>
                      <div className="text-xs text-stone-500">{e.guests} guests · {e.closed ? "closed" : e.started ? "running" : "not started"}</div>
                    </button>
                  </li>
                ))}
              </ul>
              <div className="rounded-lg border border-stone-200 bg-stone-50 p-3 text-xs text-stone-600">
                {fileIsValid && pendingFile ? (
                  <>
                    <div>Create a live event from <b>{pendingFile.name}</b> (validated again on the server). Nothing is sent until you start the campaign.</div>
                    <button data-testid="create-live" onClick={createFromUpload} disabled={busy} className="mt-2 rounded-lg border border-emerald-800 px-3 py-1.5 font-medium text-emerald-900 hover:bg-emerald-50 disabled:opacity-40">Create live event</button>
                  </>
                ) : (
                  <>Upload a <b>valid</b> Excel file above to create a live event.</>
                )}
              </div>
            </div>

            <div className="space-y-4 lg:col-span-2">
              {!s || !detail ? <p className="text-sm text-stone-500">Select an event to see its live state.</p> : (
                <>
                  <div className="flex flex-wrap items-center gap-2 text-xs" data-testid="live-summary">
                    <span className="rounded-full bg-emerald-50 px-2 py-1 text-emerald-900">{detail.summary.seatsUsed}/{s.config.venue_capacity} seats used</span>
                    <span className="rounded-full bg-emerald-50 px-2 py-1 text-emerald-900">{detail.summary.attending} attending</span>
                    <span className="rounded-full bg-amber-50 px-2 py-1 text-amber-900">{detail.summary.waitlisted} waitlisted</span>
                    {detail.summary.unclearCount > 0 && <span className="rounded-full bg-stone-100 px-2 py-1 text-stone-700">{detail.summary.unclearCount} unclear</span>}
                    <span className="text-stone-500">{s.closed ? "Window closed" : s.startedAt ? `Window closes ${fmt(s.closesAt)}` : "Not started"}</span>
                  </div>

                  {s.escalations.map((e) => {
                    const sent = detail.final?.escalations.find((x) => x.guest_id === e.guest_id)?.notified;
                    return (
                      <div key={e.guest_id} data-testid="live-escalation" className="rounded-lg border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-900">
                        <b>ESCALATION [{e.guest_id}]</b>: VIP {e.name} {e.reason === "VIP_UNCLEAR" ? "never gave a clear answer" : "did not reply"}. Not counted. {sent ? "The host has been emailed." : "The host email is queued and goes out on the next scheduler tick."}
                      </div>
                    );
                  })}

                  {detail.final && (
                    <div data-testid="live-final" className="rounded-lg border border-stone-200 bg-stone-50 px-4 py-3 text-sm">
                      <div className="mb-1 font-semibold text-stone-800">Final headcount: {detail.final.report.totalHeadcount} seats (allocation frozen)</div>
                      <div className="text-xs text-stone-600">
                        {detail.final.hostReportSent ? "Emailed to the host." : "Host email queued: it goes out on the next scheduler tick."}
                        {" "}Confirmations and waitlist notices go to guests only after the allocation is final.
                        {Object.keys(detail.final.report.dietary).length > 0 && <> Dietary: {Object.entries(detail.final.report.dietary).map(([d, n]) => `${d} ${n}`).join(", ")}.</>}
                      </div>
                    </div>
                  )}

                  <div className="flex flex-wrap items-center gap-2">
                    {!s.startedAt && !confirmStart && (
                      <button data-testid="start-live" onClick={() => setConfirmStart(true)} disabled={busy} className="rounded-lg bg-emerald-900 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-800 disabled:opacity-40">Start campaign…</button>
                    )}
                    {!s.startedAt && confirmStart && (
                      <div data-testid="start-confirm" className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900">
                        <span>This starts the RSVP window and sends <b>real invitation emails</b> to {toSend} guest{toSend === 1 ? "" : "s"}. Continue?</span>
                        <button data-testid="start-confirm-yes" onClick={() => action("start")} disabled={busy} className="rounded bg-amber-700 px-3 py-1 text-xs font-medium text-white">Yes, send</button>
                        <button onClick={() => setConfirmStart(false)} className="rounded border border-amber-400 px-3 py-1 text-xs">Cancel</button>
                      </div>
                    )}
                    {s.startedAt && !s.closed && <button data-testid="run-now" onClick={() => action("run")} disabled={busy} className="rounded-lg border border-stone-300 px-3 py-1.5 text-xs font-medium hover:bg-stone-50 disabled:opacity-40">Send due messages now ({detail.due.length})</button>}
                    {s.startedAt && <button data-testid="tick-now" onClick={() => action("tick")} disabled={busy} className="rounded-lg border border-stone-300 px-3 py-1.5 text-xs font-medium hover:bg-stone-50 disabled:opacity-40">Run scheduler tick</button>}
                    {detail.inbound.some((r) => r.status === "failed") && <button onClick={() => action("requeue")} disabled={busy} className="rounded-lg border border-stone-300 px-3 py-1.5 text-xs font-medium hover:bg-stone-50 disabled:opacity-40">Re-queue failed replies</button>}
                    <button onClick={() => open(detail.event_key)} disabled={busy} className="rounded-lg border border-stone-300 px-3 py-1.5 text-xs font-medium hover:bg-stone-50 disabled:opacity-40">Refresh</button>
                  </div>

                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-sm" data-testid="live-roster">
                      <thead>
                        <tr className="border-b border-stone-200 text-xs uppercase tracking-wide text-stone-500">
                          <th className="py-2 pr-3">ID</th><th className="py-2 pr-3">Guest</th><th className="py-2 pr-3">Status</th><th className="py-2 pr-3">Seats</th>
                          <th className="py-2 pr-3">Plus-ones</th><th className="py-2 pr-3">Dietary</th><th className="py-2">Emails / flags</th>
                        </tr>
                      </thead>
                      <tbody>
                        {s.guests.map((g) => {
                          const failed = Object.entries(s.sendFailures ?? {}).some(([k, n]) => k.startsWith(`${g.guest_id}:`) && n >= 3);
                          return (
                            <tr key={g.guest_id} className="border-b border-stone-100">
                              <td className="py-2 pr-3 font-mono text-xs">{g.guest_id}</td>
                              <td className="py-2 pr-3">{g.name} {g.vip && <span className="ml-1 rounded-full bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800">VIP</span>}</td>
                              <td className="py-2 pr-3"><span className={`rounded-full px-2 py-0.5 text-xs font-medium ${BADGE[g.status] ?? ""}`}>{g.status}</span></td>
                              <td className="py-2 pr-3">{g.seats}</td>
                              <td className="py-2 pr-3">{g.decision === "YES" ? (g.plusOnesSpecified ? g.plusOnes : <span className="text-amber-700" title="Not stated: counted as 0 and flagged">0 · not stated</span>) : "—"}</td>
                              <td className="py-2 pr-3 text-xs">{g.dietary.join(", ") || "—"}</td>
                              <td className="py-2 text-xs text-stone-600">
                                {g.initialSentAt ? `invited · ${g.remindersSent} reminder${g.remindersSent === 1 ? "" : "s"}` : "not invited"}
                                {g.clarification === "REQUESTED" && " · clarification sent"}
                                {g.unclear && <span className="ml-1 font-medium text-stone-700">· unclear</span>}
                                {g.optedOut && <span className="ml-1 font-medium text-red-700">· opted out</span>}
                                {failed && <span className="ml-1 font-medium text-red-700">· delivery failing</span>}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>

                  <div>
                    <div className="mb-2 text-xs font-semibold uppercase tracking-wide text-stone-500">Inbound replies ({detail.inbound.length})</div>
                    {detail.inbound.length === 0 ? <p className="text-xs text-stone-500">No replies yet.</p> : (
                      <ul data-testid="inbound-list" className="space-y-1 text-xs">
                        {detail.inbound.map((r) => (
                          <li key={r.message_id} className="rounded border border-stone-100 px-2 py-1">
                            <span className={`font-semibold ${INBOUND_TONE[r.status] ?? ""}`}>{r.status}</span> · {r.from_email ?? "?"}{r.guest_id ? ` (${r.guest_id})` : ""} <span className="text-stone-500">{r.note}</span>
                          </li>
                        ))}
                      </ul>
                    )}
                    <p className="mt-2 text-xs text-stone-500">Unmatched and quarantined replies were NOT applied and need the host&apos;s eyes.</p>
                  </div>
                </>
              )}
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
