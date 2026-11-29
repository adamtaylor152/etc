// Settings › Business details.
import { requireOwner } from "@/server/auth";
import { KeepForm } from "@/components/keep-form";
import { prettyPhone } from "@/components/phone";
import { SettingsBody } from "@/components/settings/page";
import { Button, Card, Field, FormActions, Input } from "@/components/ui";
import { business } from "@/server/db";
import { saveBusiness } from "../actions";

export const metadata = { title: "Business details" };

export default async function BusinessSettings({ searchParams }: PageProps<"/settings/business">) {
  await requireOwner();
  const sp = await searchParams;
  const biz = await business();
  return (
    <SettingsBody title="Business details" sub="Your name and contact details, as clients see them on emails, quotes and invoices." sp={sp}>
      <Card>
              <KeepForm action={saveBusiness} className="grid gap-3 sm:grid-cols-2">
                <Field label="Name"><Input name="name" defaultValue={biz.name} required /></Field>
                <Field label="Legal name" hint="On invoices and the card payments account (an adult)"><Input name="legalName" defaultValue={biz.legalName ?? ""} /></Field>
                <Field label="Phone"><Input name="phone" type="tel" defaultValue={prettyPhone(biz.phone)} placeholder="(403) 555-0101" /></Field>
                <Field label="Help email"><Input name="helpEmail" type="email" defaultValue={biz.helpEmail ?? ""} /></Field>
                <Field label="Website"><Input name="website" defaultValue={biz.website ?? ""} /></Field>
                <Field label="e-Transfer email" hint="Turn on Autodeposit at your bank"><Input name="etransferEmail" type="email" defaultValue={biz.etransferEmail ?? ""} /></Field>
                <div className="sm:col-span-2"><Field label="Google review link" hint="For review requests"><Input name="googleReviewUrl" defaultValue={biz.googleReviewUrl ?? ""} /></Field></div>
                <div className="sm:col-span-2"><Field label="Mailing address" hint="Shown in marketing emails (Canada’s anti-spam law requires it)"><Input name="mailingAddress" defaultValue={biz.mailingAddress ?? ""} placeholder="Street, Calgary AB T2Y ..." /></Field></div>
                <h2 className="mt-2 border-t border-line-soft pt-4 font-display text-[0.95rem] font-semibold sm:col-span-2">Where routes start</h2>
                <Field label="Route start (home)" hint="Routes and ETAs run from here unless a person has their own start"><Input name="depotAddress" defaultValue={biz.depotAddress ?? ""} /></Field>
                <div className="grid grid-cols-2 gap-3">
                  <Field label="Latitude"><Input name="depotLat" defaultValue={biz.depotLat ?? ""} inputMode="decimal" className="tabular-nums" /></Field>
                  <Field label="Longitude"><Input name="depotLng" defaultValue={biz.depotLng ?? ""} inputMode="decimal" className="tabular-nums" /></Field>
                </div>
                <FormActions className="sm:col-span-2"><Button>Save business</Button></FormActions>
              </KeepForm>
      </Card>
    </SettingsBody>
  );
}
