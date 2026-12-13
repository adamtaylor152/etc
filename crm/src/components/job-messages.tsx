// Job screen: send the client one of this job's emails again, or text them a link to the same email as a web page.
import { jobMessageSend } from "@/app/(owner)/work-actions";
import { prettyDate, prettyDateTime } from "@/server/dates";
import { jobMessages } from "@/server/ops/job-messages";
import { smsEnabled, toE164 } from "@/server/sms";
import { btn, Card, Empty } from "./ui";

type Row = Awaited<ReturnType<typeof jobMessages>>[number];
const went = (what: string, m: Row["email"]) => !m ? null
  : m.status === "SENT" ? `${what} ${prettyDateTime(m.sentAt)}` : m.status === "QUEUED" || m.status === "SENDING" ? `${what}: on its way` : `${what}: didn’t go out`;

export async function JobMessages({ businessId, jobId, client, back }: {
  businessId: string; jobId: string; back: string;
  client: { firstName: string; email: string; emailBouncedAt: Date | null; phone: string | null; smsOptIn: boolean; smsOptOutAt: Date | null };
}) {
  const rows = await jobMessages(businessId, jobId);
  const noEmail = !client.email.trim() && `${client.firstName} has no email address.`;
  const noText = !smsEnabled() ? "Texting isn’t set up yet." : client.smsOptOutAt ? `${client.firstName} texted STOP, so links can’t be texted.`
    : !toE164(client.phone) ? `${client.firstName} has no mobile number.` : !client.smsOptIn && `${client.firstName} hasn’t agreed to texts.`;
  const notes = [noEmail, !noEmail && client.emailBouncedAt && `Email to ${client.email} bounced. Check the address.`, noText].filter(Boolean);
  // In view: the booking, the next visit and the last one done. The other visits are one tap away.
  const next = rows.find((r) => r.visitId && r.open)?.visitId, lastDone = rows.find((r) => !r.open)?.visitId;
  const shown = (r: Row) => !r.visitId || r.visitId === next || r.visitId === lastDone;
  const rest = rows.filter((r) => !shown(r));
  const list = (some: Row[]) => (
    <ul className="divide-y divide-line-soft">
      {some.map((r) => {
        const about = `${r.label}${r.day ? `, ${prettyDate(r.day)}` : ""}`;
        return (
          <li key={r.kind + r.ref} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 py-3 text-sm">
            <div className="min-w-0">
              <p><span className="font-semibold">{r.label}</span>{r.day && <span className="tabular-nums text-ink-soft"> · {prettyDate(r.day)}</span>}</p>
              <p className="text-xs tabular-nums text-ink-soft">{[went("Emailed", r.email), went("Link texted", r.text)].filter(Boolean).join(" · ") || "Not sent yet"}</p>
            </div>
            <form action={jobMessageSend} className="flex gap-2">
              <input type="hidden" name="jobId" value={jobId} /><input type="hidden" name="kind" value={r.kind} /><input type="hidden" name="visitId" value={r.visitId} /><input type="hidden" name="back" value={back} />
              <button name="via" value="EMAIL" disabled={!!noEmail} aria-label={`Email: ${about}`} className={btn("secondary", "sm:min-h-9! px-3!")}>{r.email ? "Email again" : "Email"}</button>
              <button name="via" value="SMS" disabled={!!noText} aria-label={`Text a link: ${about}`} className={btn("secondary", "sm:min-h-9! px-3!")}>Text link</button>
            </form>
          </li>
        );
      })}
    </ul>
  );
  return (
    <Card title="Client messages" id="messages">
      {rows.length ? (
        <>
          <p className="text-sm text-ink-soft">Send one of these again. A texted link opens the same email as a web page.</p>
          {notes.map((n) => <p key={String(n)} className="mt-1 text-sm font-medium text-amber-900">{n}</p>)}
          {list(rows.filter(shown))}
          {rest.length > 0 && (
            <details className="border-t border-line-soft pt-3">
              <summary className="flex min-h-8 items-center text-sm font-semibold text-blue hover:text-blue-deep max-sm:min-h-11">Other visits</summary>
              {list(rest)}
            </details>
          )}
        </>
      ) : <Empty>Nothing to send yet. Messages show here once a visit has a day, the crew is on the way, or the work is done.</Empty>}
    </Card>
  );
}
