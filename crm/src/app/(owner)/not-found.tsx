// A record that isn't there, inside the owner's frame (which already has the logo, the menu and the search).
import { NotFoundCard } from "@/components/not-found-card";
import { ButtonLink } from "@/components/ui";

export const metadata = { title: "Page not found" };

export default function NotFound() {
  return (
    <NotFoundCard actions={<><ButtonLink href="/" variant="primary">Go to today</ButtonLink><ButtonLink href="/clients">Find a client</ButtonLink></>}>
      The link may be old, or the record was removed. Nothing is wrong with your account.
    </NotFoundCard>
  );
}
