"use client";

import { useMemo, useState } from "react";
import type { EventDetails, Guest } from "@/lib/types";
import {
  applyReply, closeWindow, createEngine, finalReport, formatLine, getDueActions, markEmailSent,
  startCampaign, summarize,
} from "@/lib/engine/engine";
import { interpretReply } from "@/lib/engine/interpret";
import type { EngineState, RsvpStatus } from "@/lib/engine/types";
import DotDigits from "@/components/DotDigits";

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
const DOT: Record<RsvpStatus, string> = {
  PENDING: "text-stone-400", ATTENDING: "text-emerald-600", DECLINED: "text-red-700", WAITLISTED: "text-amber-700", NO_REPLY: "text-stone-500",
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

  const btn = "btn btn-sm btn-secondary";

  return (
    <section className="panel">
      <header className="flex flex-wrap items-center justify-between gap-3 px-6 pt-5 pb-1">
        <div>
          <h2 className="flex items-center gap-2.5 text-[15px] font-semibold text-stone-900">
            <span className="grid h-6 w-6 place-items-center rounded-full bg-stone-100 text-[11px] font-semibold text-stone-600">2</span>
            RSVP engine · simulation
          </h2>
          <p className="mt-1 text-xs text-stone-500">
            Typed replies on a simulated clock. <b>No emails are sent here</b>; replies are read by the rule-based parser.
          </p>
        </div>
        {started && (
          <button onClick={reset} className="btn btn-sm btn-secondary">
            Reset simulation
          </button>
        )}
      </header>

      <div className="space-y-6 p-6 pt-4">
        {!started ? (
          <div className="inset flex flex-wrap items-center justify-between gap-3 p-5">
            <p className="text-sm text-stone-600">Starts the {state.config.rsvp_window_minutes}-minute RSVP window on a simulated clock.</p>
            <button data-testid="start-sim" onClick={start} className="btn btn-primary">
              Start simulation
            </button>
          </div>
        ) : (
          <>
            <div className="inset flex flex-wrap items-center gap-3 p-3 pl-5 text-sm">
              <span data-testid="clock" className="font-semibold tabular-nums">Simulated time: T+{clock} min</span>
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

            <div className="grid gap-4 lg:grid-cols-5">
              <div className="glow-orange rounded-2xl p-5 lg:col-span-2">
                <div className="flex items-start justify-between">
                  <span className="text-sm font-medium">Seats used</span>
                  <span className="chip bg-[#fcfcfd]/85 text-[#141417] tabular-nums">{sum.seatsRemaining} left</span>
                </div>
                <div className="mt-4 flex items-end gap-3 text-[#141417]">
                  <DotDigits value={`${sum.seatsUsed}/${sum.capacity}`} size={6} />
                  <span className="sr-only" data-testid="seats-used">{sum.seatsUsed}</span>
                </div>
                <p className="mt-2 text-xs font-medium">incl. {sum.plusOnesAttending} plus-one(s) · {pct}% full</p>
                <div className="ruler mt-3" style={{ ["--pct" as string]: `${pct}%` }} aria-hidden="true" />
              </div>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:col-span-3">
                {(Object.keys(BADGE) as RsvpStatus[]).map((k) => (
                  <div key={k} className="inset flex flex-col justify-between p-4">
                    <span className="flex items-center gap-1.5 text-[11px] font-semibold tracking-[0.08em] text-stone-500 uppercase">
                      <span className={`dot ${DOT[k]}`} />{k.replace("_", " ")}
                    </span>
                    <span className="mt-2 text-2xl font-semibold tabular-nums text-stone-900" data-testid={`count-${k}`}>{sum.counts[k]}</span>
                  </div>
                ))}
                <div className="inset flex flex-col justify-between p-4">
                  <span className="text-[11px] font-semibold tracking-[0.08em] text-stone-500 uppercase">Invited</span>
                  <span className="mt-2 text-2xl font-semibold tabular-nums text-stone-900">{state.guests.length}</span>
                </div>
              </div>
            </div>
            <div>
              <div className="flex flex-wrap gap-2 text-xs">
                {Object.keys(sum.dietary).length === 0 ? (
                  <span className="text-stone-400">No dietary requirements recorded for attending guests.</span>
                ) : (
                  Object.entries(sum.dietary).map(([k, v]) => (
                    <span key={k} className="chip bg-emerald-50 text-emerald-900">{k}: {v}</span>
                  ))
                )}
                {sum.optedOut > 0 && <span className="chip bg-red-50 text-red-800">opted out: {sum.optedOut}</span>}
                {sum.clarificationPending > 0 && (
                  <span className="chip bg-amber-50 text-amber-800">awaiting clarification: {sum.clarificationPending}</span>
                )}
                {sum.plusOnesUnspecified > 0 && (
                  <span className="chip bg-stone-100 text-stone-700" title="Guests who said yes without mentioning plus-ones are counted as 0">
                    plus-ones not stated: {sum.plusOnesUnspecified}
                  </span>
                )}
                {sum.waitlistedParties > 0 && (
                  <span className="chip bg-amber-50 text-amber-800">waitlist wants {sum.waitlistedSeatsWanted} seat(s)</span>
                )}
              </div>
            </div>

            {state.closed && report && (
              <div className="space-y-3">
                {state.escalations.map((e) => (
                  <div key={e.guest_id} data-testid="escalation" className="rounded-2xl bg-red-50 px-5 py-4 text-sm text-red-900 ring-1 ring-red-200">
                    <b>ESCALATION [{e.guest_id}]</b>: VIP {e.name}{" "}
                    {e.reason === "VIP_UNCLEAR" ? "never gave a clear answer by the deadline" : "did not reply by the deadline"}. Not counted in the headcount. In a live event the host is
                    emailed straight away (subject <code>[{state.config.event_id}] ESCALATION [{e.guest_id}]</code>); this simulator sends no email.
                  </div>
                ))}
                <div className="inset p-5">
                  <div className="eyebrow mb-3">Final headcount data (not emailed)</div>
                  <pre data-testid="final-lines" className="overflow-x-auto font-mono text-xs leading-5">
                    {report.lines.map(formatLine).join("\n")}
                    {`\nTotal headcount: ${report.totalHeadcount}`}
                  </pre>
                </div>
              </div>
            )}

            {!state.closed && (
              <div className="rounded-2xl p-5 ring-1 ring-stone-200">
                <div className="mb-3 text-sm font-semibold">Simulate a guest reply</div>
                <div className="grid gap-3 md:grid-cols-3">
                  <select data-testid="guest-select" value={guestId} onChange={(e) => setGuestId(e.target.value)} className="field">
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
                    className="field md:col-span-2"
                  />
                </div>
                <div className="mt-3 flex flex-wrap gap-2">
                  {SAMPLES.map((s) => (
                    <button key={s} type="button" onClick={() => setText(s)} className="chip bg-stone-100 text-stone-600 transition hover:bg-stone-200 hover:text-stone-900">
                      {s}
                    </button>
                  ))}
                </div>
                {preview && (
                  <div data-testid="preview" className="mt-3 rounded-xl bg-amber-50 px-3 py-2 text-xs text-stone-700">
                    Read as: <b>{preview.attendance}</b> · plus-ones: <b>{preview.plus_ones ?? "not stated"}</b> · dietary:{" "}
                    <b>{preview.dietary?.length ? preview.dietary.join(", ") : "none"}</b>
                  </div>
                )}
                <button data-testid="apply-reply" onClick={submit} className="btn btn-primary mt-4">
                  Apply reply
                </button>
              </div>
            )}

            {message && (
              <div data-testid="message" className={`rounded-2xl px-5 py-3 text-sm ${message.ok ? "bg-emerald-50 text-emerald-900" : "bg-red-50 text-red-900"}`}>
                {message.text}
              </div>
            )}

            {!state.closed && (
              <div className="rounded-2xl p-5 ring-1 ring-stone-200">
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <div className="text-sm font-semibold">Messages due now ({due.length})</div>
                  <div className="flex gap-2">
                    <button data-testid="send-due" disabled={due.length === 0} onClick={sendDue} className="btn btn-sm btn-secondary">
                      Record as sent (simulation)
                    </button>
                    <button data-testid="close-window" disabled={!deadlineReached} onClick={close} className="btn btn-sm btn-primary">
                      Close RSVP window
                    </button>
                  </div>
                </div>
                {due.length === 0 ? (
                  <p className="text-xs text-stone-500">Nothing due. Advance the clock to see reminders.</p>
                ) : (
                  <ul data-testid="due-list" className="flex flex-wrap gap-2 text-xs">
                    {due.map((a, i) => (
                      <li key={i} className="chip bg-stone-100 text-stone-700">{a.kind} → {byId(a.guest_id).name}</li>
                    ))}
                  </ul>
                )}
                {!deadlineReached && <p className="mt-2 text-xs text-stone-400">The window can be closed once the clock reaches T+{state.config.rsvp_window_minutes}.</p>}
              </div>
            )}

            <div className="overflow-x-auto">
              <table className="table-clean" data-testid="roster">
                <thead>
                  <tr>
                    <th>ID</th><th>Guest</th><th>Status</th>
                    <th>Seats</th><th>Plus-ones</th><th>Dietary</th>
                    <th>Clarification</th><th>Contact</th>
                  </tr>
                </thead>
                <tbody>
                  {state.guests.map((g) => {
                    const contactable = !g.optedOut && g.status !== "DECLINED" && g.status !== "NO_REPLY";
                    const unclear = g.unclear;
                    return (
                      <tr key={g.guest_id} data-guest={g.guest_id}>
                        <td className="font-mono text-xs text-stone-500">{g.guest_id}</td>
                        <td className="font-medium">
                          {g.name}{" "}
                          {g.vip && <span className="chip ml-1 bg-amber-400 px-2 py-0.5 text-[10px] text-[#141417]">VIP</span>}
                        </td>
                        <td>
                          <span className={`chip ${BADGE[g.status]}`}><span className={`dot ${DOT[g.status]}`} />{g.status}</span>
                          {unclear && <span className="ml-1 text-[10px] text-stone-500">unclear</span>}
                        </td>
                        <td>{g.seats}</td>
                        <td>{g.decision === "YES" ? (g.plusOnesSpecified ? g.plusOnes : <span className="text-stone-400">n/s</span>) : "—"}</td>
                        <td className="text-xs">{[...g.dietary, ...g.plusOneDietary.map((d) => `${d} (+1)`)].join(", ") || "—"}</td>
                        <td className="text-xs text-stone-600">{g.clarification === "NONE" ? "—" : g.clarification.toLowerCase()}</td>
                        <td className="text-xs">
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
              <summary className="cursor-pointer font-medium text-stone-700">Activity log ({state.log.length})</summary>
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
