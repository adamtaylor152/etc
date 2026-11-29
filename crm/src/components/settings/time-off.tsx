// Time off: the list and the add form, for one person (their page) or everyone (Settings › Time off).
import { timeOffAdd, timeOffDelete } from "@/app/(owner)/settings/team/availability-actions";
import { ConfirmButton } from "@/components/confirm-button";
import { KeepForm } from "@/components/keep-form";
import { Button, Empty, Field, Input, inputCls } from "@/components/ui";
import type { TimeOff } from "@/generated/prisma/client";
import { dateOnly, prettyDate } from "@/server/dates";
import { personName } from "@/server/schedule";

type Person = { id: string; name: string | null; email: string; active: boolean };
export function TimeOffTable({ offs, users, back }: { offs: TimeOff[]; users: Person[]; back: string }) {
  return (
    <>
            {offs.length > 0 ? (
              <ul className="-my-1 divide-y divide-line-soft text-sm">
                {offs.map((t) => {
                  const who = t.userId ? personName(users.find((u) => u.id === t.userId) ?? { name: "Someone", email: "" }) : "Everyone (closed)";
                  const from = dateOnly(t.startDate)!, to = dateOnly(t.endDate)!;
                  return (
                    <li key={t.id} className="flex items-center justify-between gap-3 py-2.5">
                      <span className="min-w-0"><span className="block font-semibold">{who}</span><span className="block tabular-nums">{prettyDate(from)}{to !== from && ` to ${prettyDate(to)}`}</span>{t.reason && <span className="block text-ink-soft">{t.reason}</span>}</span>
                      <form action={timeOffDelete}><input type="hidden" name="id" value={t.id} /><input type="hidden" name="back" value={back} />
                        <ConfirmButton message={`Remove this time off for ${who}?`} className="min-h-9 rounded-lg px-2 text-sm font-medium text-red-700 hover:bg-red-50 max-sm:min-h-11">Remove</ConfirmButton>
                      </form>
                    </li>
                  );
                })}
              </ul>
            ) : <Empty>Nothing coming up. Add it below and it shows on the schedule and in Find a time.</Empty>}

    </>
  );
}

export function TimeOffForm({ back, users, userId }: { back: string; users?: Person[]; userId?: string }) {
  return (
    <KeepForm action={timeOffAdd} className="mt-4 grid scroll-mt-24 items-end gap-3 rounded-lg bg-tint p-3 sm:grid-cols-2">
      <input type="hidden" name="back" value={back} />
      {users ? <Field label="Who"><select name="userId" className={inputCls}><option value="">Everyone (closed)</option>{users.filter((u) => u.active).map((u) => <option key={u.id} value={u.id}>{personName(u)}</option>)}</select></Field> : <input type="hidden" name="userId" value={userId} />}
      <Field label="First day"><Input type="date" name="start" required className="tabular-nums" /></Field>
      <Field label="Last day"><Input type="date" name="end" className="tabular-nums" /></Field>
      <Field label="Reason (optional)"><Input name="reason" maxLength={80} /></Field>
      <div><Button variant="secondary">Add time off</Button></div>
    </KeepForm>
  );
}
