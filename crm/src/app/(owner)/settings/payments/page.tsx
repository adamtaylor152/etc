// Settings › Invoices & payments: GST, due dates, and everything that happens to an invoice by itself.
import { requireOwner } from "@/server/auth";
import Link from "next/link";
import { KeepForm } from "@/components/keep-form";
import { AutomationForm } from "@/components/settings/automation-form";
import { SwitchRow } from "@/components/settings/fields";
import { SettingsBody } from "@/components/settings/page";
import { Badge, Button, Card, Field, FormActions, Input, inputCls } from "@/components/ui";
import { business } from "@/server/db";
import { parseSettings } from "@/server/settings";
import { stripeEnabled } from "@/server/stripe";
import { saveTax } from "../actions";

export const metadata = { title: "Invoices & payments" };

export default async function PaymentSettings({ searchParams }: PageProps<"/settings/payments">) {
  await requireOwner();
  const sp = await searchParams;
  const biz = await business();
  const settings = parseSettings(biz.settings), cards = stripeEnabled();
  return (
    <SettingsBody title="Invoices & payments" sub="GST and due dates, how clients can pay, and what happens to an invoice by itself." sp={sp}>
      <Card title="GST and due dates">
              <KeepForm action={saveTax} className="space-y-3">
                <SwitchRow name="taxRegistered" defaultChecked={biz.taxRegistered} label="GST registered" description="Leave off while under the $30,000 small-supplier threshold: no GST is charged or shown." />
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field label="GST number"><Input name="taxNumber" defaultValue={biz.taxNumber ?? ""} placeholder="123456789 RT0001" /></Field>
                  <Field label="Rate (%)"><Input name="taxRate" type="number" step="0.01" defaultValue={biz.taxRateBps / 100} className="tabular-nums" /></Field>
                </div>
                <SwitchRow name="pricesIncludeTax" defaultChecked={biz.pricesIncludeTax} label="Prices include GST" description="The prices you enter already have GST in them." />
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field label="Invoice due">
                    <select name="terms" defaultValue={biz.defaultPaymentTerms} className={inputCls}>
                      <option value="DUE_ON_RECEIPT">On receipt</option><option value="NET_7">7 days</option><option value="NET_15">15 days</option><option value="NET_30">30 days</option>
                    </select>
                  </Field>
                  <div>
                    <span className="mb-1 block text-sm font-semibold">Card payments</span>
                    <div className="flex min-h-10 flex-wrap items-center gap-2 text-sm"><Badge tone={cards ? "green" : "gray"}>{cards ? "On" : "Off"}</Badge>{!cards && <span className="text-xs text-ink-soft">Card payments aren’t set up. Ask whoever runs your hosting to turn them on.</span>}{cards && <Link href="/settings/tap" className="text-xs font-semibold underline">Tap to Pay in person</Link>}</div>
                  </div>
                </div>
                <FormActions><Button>Save GST &amp; payments</Button></FormActions>
              </KeepForm>
      </Card>
      <AutomationForm title="Payment options" keys={["autoSendVisitInvoices", "allowPartialPayments", "tipsEnabled", "autoPay", "lateFee"]} settings={settings} back="/settings/payments" />
    </SettingsBody>
  );
}
