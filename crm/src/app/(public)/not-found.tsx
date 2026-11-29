// A client's link that leads nowhere: no office buttons, just the way back to their own page and how to reach us.
import Link from "next/link";
import { Mail, Phone } from "lucide-react";
import { NotFoundCard } from "@/components/not-found-card";
import { prettyPhone } from "@/components/phone";
import { tap } from "@/components/public/kit";
import { env } from "@/server/env";

export const metadata = { title: { absolute: "Page not found · etc." } };

export default function NotFound() {
  return (
    <NotFoundCard actions={<>
      <Link href="/hub" className={tap("primary", "w-full")}>Get a new link by email</Link>
      <a href={`tel:+1${env.phone.replace(/\D/g, "")}`} className={tap()}><Phone className="size-4" strokeWidth={1.75} aria-hidden />Call {prettyPhone(env.phone)}</a>
      <a href={`mailto:${env.helpEmail}`} className={tap()}><Mail className="size-4" strokeWidth={1.75} aria-hidden />Email {env.helpEmail}</a>
    </>}>
      The link may be old or cut off. We can email you a new link to your page, with your quotes, invoices and visits.
    </NotFoundCard>
  );
}
