/**
 * Shows ?error= from a redirected server action. One place on every page: directly under the page header.
 * It reads as a sentence whoever wrote it: a message without its full stop gets one, and apostrophes are curly like the rest.
 */
export function Flash({ error }: { error?: string | string[] }) {
  const msg = (Array.isArray(error) ? error[0] : error)?.replace(/([A-Za-z])'([A-Za-z])/g, "$1’$2");
  if (!msg) return null;
  return <p role="alert" className="col-span-full mb-4 rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-sm font-medium text-red-900">{/[.!?…][”"')]?$/.test(msg) ? msg : `${msg}.`}</p>;
}
