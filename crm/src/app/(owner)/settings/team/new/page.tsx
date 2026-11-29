// Settings › People › Add someone.
import { requireOwner } from "@/server/auth";
import { DetailHeader } from "@/components/detail-header";
import { KeepForm } from "@/components/keep-form";
import { Swatches } from "@/components/settings/person-fields";
import { Button, Card, Field, FormActions, Input, inputCls } from "@/components/ui";
import { businessId, db } from "@/server/db";
import { TEAM_COLORS } from "@/server/ops/team";
import { personAdd } from "../actions";

export const metadata = { title: "Add someone" };

export default async function NewPerson() {
  await requireOwner();
  const users = await db.user.findMany({ where: { businessId: await businessId() }, select: { color: true } });
  return (
    <>
      <DetailHeader back={{ href: "/settings/team", label: "People" }} title="Add someone" sub="They sign in with a link sent to their email. Hours, phone and route come next, on their own page." />
      <Card className="max-w-3xl">
        <KeepForm action={personAdd} className="grid scroll-mt-24 gap-3 sm:grid-cols-2">
          <Field label="Name"><Input name="name" required maxLength={80} /></Field>
          <Field label="Email (sign-in)"><Input name="email" type="email" required /></Field>
          <Field label="Phone"><Input name="phone" type="tel" /></Field>
          <Field label="Access" hint="Crew only see their own route: no prices, billing, clients or settings."><select name="role" defaultValue="CREW" className={inputCls}><option value="CREW">Crew</option><option value="OWNER">Owner</option></select></Field>
          <div className="sm:col-span-2"><Swatches current={TEAM_COLORS.find((c) => !users.some((x) => x.color === c)) ?? TEAM_COLORS[users.length % TEAM_COLORS.length]} /></div>
          <FormActions className="sm:col-span-2"><Button>Add to the team</Button></FormActions>
        </KeepForm>
      </Card>
    </>
  );
}
