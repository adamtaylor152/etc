// The last resort, when no frame's own 404 applies (see [...missing]). Nobody is known here, so it offers what works for anyone.
import PublicNotFound from "./(public)/not-found";
import { Logo } from "@/components/ui";

export const metadata = { title: "Page not found" };

export default function NotFound() {
  return (
    <main id="main" className="mx-auto flex min-h-dvh max-w-md flex-col justify-center p-6">
      <div className="rounded-2xl bg-night p-6 text-white"><Logo className="text-4xl" /></div>
      <PublicNotFound />
    </main>
  );
}
