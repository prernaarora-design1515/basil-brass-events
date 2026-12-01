# M5: Exam requirement audit (Basil & Brass Events)

Method: each requirement of the exam case and the professor's clarification was traced to code, then attacked with tests
(`tests/m5-exam.test.ts`, `tests/m5-failures.test.ts`, plus the M1–M4 suites). All email in tests goes to a fake sender.

## Gaps found and fixed

| # | Gap | Fix | Test |
|---|-----|-----|------|
| 1 | `startEvent` sent only the first 10 invitations; with a list of 40 the rest waited for a scheduler tick (none runs on Vercel Hobby) so guests could be invited late or never. | Start now invites the whole list (500 sends / 40 s budget; any remainder goes out on the next tick). | "invites all 40 guests at start" |
| 2 | A guest whose on-time reply was queued (AI/Resend down) could still receive a reminder, i.e. be nagged after answering. | `runDue` skips reminders for guests with a queued or failed on-time inbound reply. | "no reminder to a guest whose reply is waiting" |
| 3 | The "max 5 emails per guest" cap was only structural. | Explicit backstop `MAX_EMAILS_PER_GUEST = 5` in `canContact` (invitation + 2 reminders + 1 clarification + 1 final notice), with a hostile-run test and a direct backstop test. It never blocks a flow the case requires. | "no guest ever receives more than 5 emails" |

## Verified, no change needed

Invalid workbooks (18 variants) are rejected server-side before anything is created, so zero emails; ordinary and plus-one replies, dietary
capture; ambiguity gets exactly one clarification and unresolved ambiguity is never counted; reminder limits, declines and opt-outs are
never contacted again; VIP priority, whole-party waitlisting and backfill; VIP no-reply escalation; deadline boundary and queued replies;
final headcount format, totals, dietary counts; confirmations and waitlist notices only after allocation is final; automated, duplicate and
concurrent replies handled once, no loops; recipients limited to the host and Excel-listed guests (caterer never); every subject starts with
`[EV-01] `, including escalations; failure injection for email sending, AI parsing and database saves.

The 5-email cap does not conflict with the case: the required maximum is exactly 5 and host emails are not counted against guests.

## Known limitations (documented, not code defects)

- Closing the window at the deadline needs something to call `/api/cron/tick` (external pinger) or the manual "Run scheduler tick" button; Vercel Hobby cron is daily only.
- The invitation says "reply within N minutes of receiving this"; the actual deadline is one event-wide time. If invitations go out late the wording is approximate.
- Real Resend delivery and Mihirr's live replies can only be verified with real integration runs, which were not done here by instruction.
