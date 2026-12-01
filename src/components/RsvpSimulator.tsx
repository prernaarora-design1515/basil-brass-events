"use client";

import { useMemo, useState } from "react";
import type { EventDetails, Guest } from "@/lib/types";
import {
  applyReply, closeWindow, createEngine, finalReport, formatLine, getDueActions, markEmailSent,
  startCampaign, summarize,
} from "@/lib/engine/engine";
import { interpretReply } from "@/lib/engine/interpret";
import type { EngineState, RsvpStatus } from "@/lib/engine/types";

const MIN = 60_000;
const SAMPLES = [
  "Yes, will bring my wife. I'm vegetarian",
  "Yes, just me",
  "maybe, let me check",
  "Sorry, can't make it",
  "Please stop emailing me",
  "Yes +2, gluten free",
  "Yes, bringing my kids",
];

const BADGE: Record<RsvpStatus, string> = {
  PENDING: "bg-stone-100 text-stone-700",
  ATTENDING: "bg-emerald-100 text-emerald-800",
  DECLINED: "bg-red-100 text-red-800",
  WAITLISTED: "bg-amber-100 text-amber-800",
  NO_REPLY: "bg-stone-200 text-stone-600",
};

function build(event: EventDetails, guests: Guest[]): { state: EngineState | null; error: string | null } {
  try {
    return { state: createEngine({ event, guests }), error: null };
  } catch (e) {
    return { state: null, error: e instanceof Error ? e.message : String(e) };
  }
}

export default function RsvpSimulator({ event, guests }: { event: EventDetails; guests: Guest[] }) {
  const initial = useMemo(() => build(event, guests), [event, guests]);
  const [state, setState] = useState<EngineState | null>(initial.state);
  const [base, setBase] = useState(() => Date.now());
  const [clock, setClock] = useState(0); // simulated minutes since the first email
  const [guestId, setGuestId] = useState(guests[0]?.guest_id ?? "");
  const [text, setText] = useState("");
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  if (!state)
    return (
      <div className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-900">
        RSVP engine could not start: {initial.error}
      </div>
    );

  const now = base + clock * MIN;
  const started = state.startedAt !== null;
  const sum = summarize(state);
  const due = started ? getDueActions(state, now) : [];
  const byId = (id: string) => state.guests.find((g) => g.guest_id === id)!;
  const preview = text.trim() ? interpretReply(text) : null;
  const pct = Math.min(100, Math.round((sum.seatsUsed / sum.capacity) * 100));
  const deadlineReached = state.closesAt !== null && now >= state.closesAt;
  const report = state.closed ? finalReport(state) : null;

  function start() {
    const t0 = Date.now();
    let s = startCampaign(state!, t0);
    for (const g of s.guests) s = markEmailSent(s, g.guest_id, "INITIAL", t0).state;
    setBase(t0);
    setClock(0);
    setState(s);
    setMessage({ ok: true, text: "Simulation started. Initial invitations are recorded as sent in the simulation only; no email was sent." });
  }
  function reset() {
    setState(initial.state);
    setClock(0);
    setText("");
    setMessage(null);
  }
  function submit() {
    if (!text.trim()) return setMessage({ ok: false, text: "Type a reply first." });
    const r = applyReply(state!, { guest_id: guestId }, interpretReply(text), now);
    setState(r.state);
    setMessage({ ok: r.outcome.ok, text: r.outcome.message });
    setText("");
  }
  function sendDue() {
    let s = state!;
    let ok = 0;
    const blocked: string[] = [];
    for (const a of due) {
      const r = markEmailSent(s, a.guest_id, a.kind, now);
      s = r.state;
      if (r.ok) ok++;
      else blocked.push(`${a.guest_id} ${a.kind}: ${r.reason}`);
    }
    setState(s);
    setMessage({
      ok: blocked.length === 0,
      text: `Recorded ${ok} message(s) as sent (simulation only).${blocked.length ? ` Blocked: ${blocked.join("; ")}` : ""}`,
    });
  }
  function close() {
    const r = closeWindow(state!, now);
    setState(r.state);
    setMessage({ ok: r.ok, text: r.message });
  }

  const btn = "rounded border border-stone-300 px-2 py-1 text-xs hover:bg-white";

  return (
    <section className="rounded-xl border border-stone-200 bg-white shadow-sm">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-stone-100 px-5 py-3">
        <div>
          <h2 className="text-sm font-semibold text-stone-800">2. RSVP engine (simulation)</h2>
          <p className="text-xs text-stone-500">
            Exercises the engine with typed replies. <b>No emails are sent</b>; sending is not built yet. Replies are read by a simple
            rule-based parser for now.
          </p>
        </div>
        {started && (
          <button onClick={reset} className="rounded-lg border border-stone-300 px-3 py-1 text-xs font-medium hover:bg-stone-50">
            Reset simulation
          </button>
        )}
      </header>

      <div className="space-y-6 p-5">
        {!started ? (
          <div className="flex items-center justify-between rounded-lg bg-stone-50 p-4">
            <p className="text-sm text-stone-600">Starts the {state.config.rsvp_window_minutes}-minute RSVP window on a simulated clock.</p>
            <button data-testid="start-sim" onClick={start} className="rounded-lg bg-emerald-900 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-800">
              Start simulation
            </button>
          </div>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-3 rounded-lg bg-stone-50 p-3 text-sm">
              <span data-testid="clock" className="font-medium">Simulated time: T+{clock} min</span>
              <span className="text-stone-500">
                · window closes at T+{state.config.rsvp_window_minutes} · reminders every {state.config.reminder_gap_minutes} min (max 2)
              </span>
              {!state.closed && (
                <span className="ml-auto flex gap-2">
                  <button data-testid="plus5" onClick={() => setClock(clock + 5)} className={btn}>+5 min</button>
                  <button data-testid="plusgap" onClick={() => setClock(clock + state.config.reminder_gap_minutes)} className={btn}>
                    +{state.config.reminder_gap_minutes} min
                  </button>
                  <button data-testid="jump" onClick={() => setClock(state.config.rsvp_window_minutes)} className={btn}>Jump to deadline</button>
                </span>
              )}
            </div>

            <div>
              <div className="mb-1 flex justify-between text-sm">
                <span className="font-medium">
                  Seats used <span data-testid="seats-used">{sum.seatsUsed}</span> / {sum.capacity}
                </span>
                <span className="text-stone-500">{sum.seatsRemaining} left · incl. {sum.plusOnesAttending} plus-one(s)</span>
              </div>
              <div className="h-3 overflow-hidden rounded-full bg-stone-100">
                <div className="h-full bg-emerald-700 transition-all" style={{ width: `${pct}%` }} />
              </div>
              <div className="mt-3 grid grid-cols-2 gap-2 text-center text-xs sm:grid-cols-5">
                {(Object.keys(BADGE) as RsvpStatus[]).map((k) => (
                  <div key={k} className={`rounded-lg p-2 ${BADGE[k]}`}>
                    <div className="text-lg font-semibold" data-testid={`count-${k}`}>{sum.counts[k]}</div>
                    {k.replace("_", " ")}
                  </div>
                ))}
              </div>
              <div className="mt-3 flex flex-wrap gap-2 text-xs">
                {Object.keys(sum.dietary).length === 0 ? (
                  <span className="text-stone-400">No dietary requirements recorded for attending guests.</span>
                ) : (
                  Object.entries(sum.dietary).map(([k, v]) => (
                    <span key={k} className="rounded-full bg-emerald-50 px-2 py-1 text-emerald-900">{k}: {v}</span>
                  ))
                )}
                {sum.optedOut > 0 && <span className="rounded-full bg-red-50 px-2 py-1 text-red-800">opted out: {sum.optedOut}</span>}
                {sum.clarificationPending > 0 && (
                  <span className="rounded-full bg-amber-50 px-2 py-1 text-amber-800">awaiting clarification: {sum.clarificationPending}</span>
                )}
                {sum.plusOnesUnspecified > 0 && (
                  <span className="rounded-full bg-stone-100 px-2 py-1 text-stone-700" title="Guests who said yes without mentioning plus-ones are counted as 0">
                    plus-ones not stated: {sum.plusOnesUnspecified}
                  </span>
                )}
                {sum.waitlistedParties > 0 && (
                  <span className="rounded-full bg-amber-50 px-2 py-1 text-amber-800">waitlist wants {sum.waitlistedSeatsWanted} seat(s)</span>
                )}
              </div>
            </div>

            {state.closed && report && (
              <div className="space-y-3">
                {state.escalations.map((e) => (
                  <div key={e.guest_id} data-testid="escalation" className="rounded-lg border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-900">
                    <b>ESCALATION [{e.guest_id}]</b>: VIP {e.name}{" "}
                    {e.reason === "VIP_UNCLEAR" ? "never gave a clear answer by the deadline" : "did not reply by the deadline"}. Not counted in the headcount. In a live event the host is
                    emailed straight away (subject <code>[{state.config.event_id}] ESCALATION [{e.guest_id}]</code>); this simulator sends no email.
                  </div>
                ))}
                <div className="rounded-lg border border-stone-200 bg-stone-50 p-4">
                  <div className="mb-2 text-xs font-semibold uppercase tracking-wide text-stone-500">Final headcount data (not emailed)</div>
                  <pre data-testid="final-lines" className="overflow-x-auto font-mono text-xs leading-5">
                    {report.lines.map(formatLine).join("\n")}
                    {`\nTotal headcount: ${report.totalHeadcount}`}
                  </pre>
                </div>
              </div>
            )}

            {!state.closed && (
              <div className="rounded-lg border border-stone-200 p-4">
                <div className="mb-2 text-sm font-semibold">Simulate a guest reply</div>
                <div className="grid gap-3 md:grid-cols-3">
                  <select data-testid="guest-select" value={guestId} onChange={(e) => setGuestId(e.target.value)} className="rounded-lg border border-stone-300 px-2 py-2 text-sm">
                    {state.guests.map((g) => (
                      <option key={g.guest_id} value={g.guest_id}>
                        {g.guest_id} · {g.name}{g.vip ? " (VIP)" : ""} · {g.status}
                      </option>
                    ))}
                  </select>
                  <input
                    data-testid="reply-text"
                    value={text}
                    onChange={(e) => setText(e.target.value)}
                    onKeyDown={(e) => e.key === "Enter" && submit()}
                    placeholder="Type the guest's reply in their own words"
                    className="rounded-lg border border-stone-300 px-3 py-2 text-sm md:col-span-2"
                  />
                </div>
                <div className="mt-2 flex flex-wrap gap-2">
                  {SAMPLES.map((s) => (
                    <button key={s} type="button" onClick={() => setText(s)} className="rounded-full border border-stone-200 px-2 py-1 text-xs text-stone-600 hover:bg-stone-50">
                      {s}
                    </button>
                  ))}
                </div>
                {preview && (
                  <div data-testid="preview" className="mt-3 rounded-lg bg-stone-50 px-3 py-2 text-xs text-stone-700">
                    Read as: <b>{preview.attendance}</b> · plus-ones: <b>{preview.plus_ones ?? "not stated"}</b> · dietary:{" "}
                    <b>{preview.dietary?.length ? preview.dietary.join(", ") : "none"}</b>
                  </div>
                )}
                <button data-testid="apply-reply" onClick={submit} className="mt-3 rounded-lg bg-emerald-900 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-800">
                  Apply reply
                </button>
              </div>
            )}

            {message && (
              <div data-testid="message" className={`rounded-lg px-4 py-2 text-sm ${message.ok ? "bg-emerald-50 text-emerald-900" : "bg-red-50 text-red-900"}`}>
                {message.text}
              </div>
            )}

            {!state.closed && (
              <div className="rounded-lg border border-stone-200 p-4">
                <div className="mb-2 flex items-center justify-between">
                  <div className="text-sm font-semibold">Messages due now ({due.length})</div>
                  <div className="flex gap-2">
                    <button data-testid="send-due" disabled={due.length === 0} onClick={sendDue} className="rounded-lg border border-stone-300 px-3 py-1 text-xs font-medium hover:bg-stone-50 disabled:opacity-40">
                      Record as sent (simulation)
                    </button>
                    <button data-testid="close-window" disabled={!deadlineReached} onClick={close} className="rounded-lg bg-stone-900 px-3 py-1 text-xs font-medium text-white disabled:opacity-40">
                      Close RSVP window
                    </button>
                  </div>
                </div>
                {due.length === 0 ? (
                  <p className="text-xs text-stone-500">Nothing due. Advance the clock to see reminders.</p>
                ) : (
                  <ul data-testid="due-list" className="flex flex-wrap gap-2 text-xs">
                    {due.map((a, i) => (
                      <li key={i} className="rounded-full bg-stone-100 px-2 py-1">{a.kind} → {byId(a.guest_id).name}</li>
                    ))}
                  </ul>
                )}
                {!deadlineReached && <p className="mt-2 text-xs text-stone-400">The window can be closed once the clock reaches T+{state.config.rsvp_window_minutes}.</p>}
              </div>
            )}

            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm" data-testid="roster">
                <thead>
                  <tr className="border-b border-stone-200 text-xs uppercase tracking-wide text-stone-500">
                    <th className="py-2 pr-3">ID</th><th className="py-2 pr-3">Guest</th><th className="py-2 pr-3">Status</th>
                    <th className="py-2 pr-3">Seats</th><th className="py-2 pr-3">Plus-ones</th><th className="py-2 pr-3">Dietary</th>
                    <th className="py-2 pr-3">Clarification</th><th className="py-2">Contact</th>
                  </tr>
                </thead>
                <tbody>
                  {state.guests.map((g) => {
                    const contactable = !g.optedOut && g.status !== "DECLINED" && g.status !== "NO_REPLY";
                    const unclear = g.unclear;
                    return (
                      <tr key={g.guest_id} className="border-b border-stone-100" data-guest={g.guest_id}>
                        <td className="py-2 pr-3 font-mono text-xs">{g.guest_id}</td>
                        <td className="py-2 pr-3">
                          {g.name}{" "}
                          {g.vip && <span className="ml-1 rounded-full bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800">VIP</span>}
                        </td>
                        <td className="py-2 pr-3">
                          <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${BADGE[g.status]}`}>{g.status}</span>
                          {unclear && <span className="ml-1 text-[10px] text-stone-500">unclear</span>}
                        </td>
                        <td className="py-2 pr-3">{g.seats}</td>
                        <td className="py-2 pr-3">{g.decision === "YES" ? (g.plusOnesSpecified ? g.plusOnes : <span className="text-stone-400">n/s</span>) : "—"}</td>
                        <td className="py-2 pr-3 text-xs">{[...g.dietary, ...g.plusOneDietary.map((d) => `${d} (+1)`)].join(", ") || "—"}</td>
                        <td className="py-2 pr-3 text-xs text-stone-600">{g.clarification === "NONE" ? "—" : g.clarification.toLowerCase()}</td>
                        <td className="py-2 text-xs">
                          {g.optedOut ? <span className="font-medium text-red-700">opted out — blocked</span>
                            : contactable ? <span className="text-emerald-800">allowed</span>
                            : <span className="text-stone-500">blocked</span>}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <details className="text-xs text-stone-600">
              <summary className="cursor-pointer font-medium">Activity log ({state.log.length})</summary>
              <ul className="mt-2 max-h-48 space-y-1 overflow-y-auto font-mono">
                {[...state.log].reverse().map((l, i) => (
                  <li key={i}><span className="text-stone-400">T+{Math.round((l.at - base) / MIN)}</span> {l.type}: {l.detail}</li>
                ))}
              </ul>
            </details>
          </>
        )}
      </div>
    </section>
  );
}
