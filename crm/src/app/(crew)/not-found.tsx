// A stop or page that isn't there, inside the crew's frame: crew can open their route and their time, nothing else.
import { NotFoundCard } from "@/components/not-found-card";
import { ButtonLink } from "@/components/ui";

export const metadata = { title: "Page not found" };

export default function NotFound() {
  return (
    <NotFoundCard actions={<><ButtonLink href="/run" variant="primary">Back to my route</ButtonLink><ButtonLink href="/time">My time</ButtonLink></>}>
      The link may be old, or the stop was taken off the route.
    </NotFoundCard>
  );
}
