// A client's link that leads nowhere: no office buttons, just how to reach us.
import { Mail, Phone } from "lucide-react";
import { NotFoundCard } from "@/components/not-found-card";
import { prettyPhone } from "@/components/phone";
import { tap } from "@/components/public/kit";
import { env } from "@/server/env";

export const metadata = { title: { absolute: "Page not found · etc." } };

export default function NotFound() {
  return (
    <NotFoundCard actions={<>
      <a href={`tel:+1${env.phone.replace(/\D/g, "")}`} className={tap("primary")}><Phone className="size-4" strokeWidth={1.75} aria-hidden />Call {prettyPhone(env.phone)}</a>
      <a href={`mailto:${env.helpEmail}`} className={tap()}><Mail className="size-4" strokeWidth={1.75} aria-hidden />Email {env.helpEmail}</a>
    </>}>
      The link may be old or cut off. Call or email us and we&apos;ll send you the right one.
    </NotFoundCard>
  );
}
