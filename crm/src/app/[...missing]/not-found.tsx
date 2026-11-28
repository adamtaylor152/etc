// An address that isn't a page at all: owners and crew get their own frame and their way back, anyone else our phone and email.
import CrewLayout from "@/app/(crew)/layout";
import CrewNotFound from "@/app/(crew)/not-found";
import OwnerNotFound from "@/app/(owner)/not-found";
import PublicLayout from "@/app/(public)/layout";
import PublicNotFound from "@/app/(public)/not-found";
import { OwnerChrome } from "@/components/shell/owner-chrome";
import { currentUser } from "@/server/auth";

export const metadata = { title: { absolute: "Page not found · etc." } };

export default async function NotFound() {
  const user = await currentUser();
  if (!user) return <PublicLayout><PublicNotFound /></PublicLayout>;
  if (user.role === "OWNER") return <OwnerChrome user={user}><OwnerNotFound /></OwnerChrome>;
  return <CrewLayout params={Promise.resolve({})}><CrewNotFound /></CrewLayout>;
}
