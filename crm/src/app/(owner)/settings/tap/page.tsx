// Tap to Pay: connect the phone app (../tap) that takes tapped credit and Interac debit cards in person.
import { requireOwner } from "@/server/auth";
import { DetailHeader } from "@/components/detail-header";
import { TapPair } from "@/components/tap-pair";
import { Badge, Card } from "@/components/ui";
import { tapEnabled } from "@/server/stripe";
import { makeTapLink } from "./actions";

export const metadata = { title: "Tap to Pay" };

export default async function TapSettings() {
  await requireOwner();
  const on = tapEnabled();
  return (
    <>
      <DetailHeader back={{ href: "/settings", label: "Settings" }} title="Tap to Pay" sub="Take a tapped credit card or Interac debit card on your phone, right at the client's door. The invoice is marked paid and the receipt is emailed straight away." />
      <Card title="This phone">
        <div className={`flex flex-wrap items-center gap-2 text-sm ${on ? "mb-3" : ""}`}><Badge tone={on ? "green" : "gray"}>{on ? "On" : "Off"}</Badge>{!on && <span className="text-xs text-ink-soft">Tap to Pay isn&apos;t set up. Ask whoever runs your hosting to turn it on.</span>}</div>
        {on && (
          <>
            <p className="mb-3 max-w-[70ch] text-sm text-ink-soft">Sign in here on the phone that has the etc. Tap to Pay app, then connect it. The app stays signed in while you use it at least once a month.</p>
            <TapPair action={makeTapLink} />
          </>
        )}
      </Card>
    </>
  );
}
