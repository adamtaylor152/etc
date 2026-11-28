// Owner photo grid: thumbnails, tap for full size, share-with-client toggle and delete. A drawn signature shows as one,
// with no controls: it is the record of an approval, and the record it belongs to lists it under Signatures.
import type { Attachment } from "@/generated/prisma/client";
import { Eye, EyeOff, Film, Paperclip, Star } from "lucide-react";
import { photoDelete, photoShare, photoShowcase } from "@/app/(owner)/photo-actions";
import { prettyDateTime } from "@/server/dates";
import { db } from "@/server/db";
import { ConfirmButton } from "./confirm-button";

const KIND: Record<string, string> = { BEFORE: "Before", AFTER: "After", REQUEST_PHOTO: "From client", PROOF: "Proof", OTHER: "Photo", DOCUMENT: "File", TEXT_PHOTO: "Texted" };
const ctl = "inline-flex min-h-8 items-center gap-1 rounded-md px-1 font-semibold hover:bg-tint";

export async function Gallery({ photos, back, controls = true }: { photos: Attachment[]; back: string; controls?: boolean }) {
  if (!photos.length) return null;
  const docs = photos.filter((p) => p.kind === "DOCUMENT" && p.mediaType === "IMAGE").map((p) => p.id);
  const signed = new Map(docs.length ? (await db.signature.findMany({ where: { attachmentId: { in: docs } }, select: { attachmentId: true, signerName: true } })).map((s) => [s.attachmentId, s.signerName]) : []);
  const label = (p: Attachment) => (signed.has(p.id) ? "Signature" : KIND[p.kind]);
  return (
    <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3">
      {photos.map((p) => (
        <li key={p.id} className="overflow-hidden rounded-lg border border-line bg-white">
          {p.mediaType === "IMAGE" ? (
            <a href={`/api/media/${p.id}/lg`} target="_blank" rel="noreferrer" className={`block aspect-[4/3] ${signed.has(p.id) ? "bg-white" : "bg-tint"}`}>
              {/* eslint-disable-next-line @next/next/no-img-element -- private media, our own variants */}
              <img src={`/api/media/${p.id}/sm`} alt={signed.has(p.id) ? `Signature of ${signed.get(p.id)}` : KIND[p.kind]} loading="lazy" className={`size-full ${signed.has(p.id) ? "object-contain p-2" : "object-cover"}`} />
            </a>
          ) : (
            <a href={`/api/media/${p.id}/file`} className="flex aspect-[4/3] flex-col items-center justify-center gap-1.5 bg-tint p-2 text-center text-sm font-semibold text-blue hover:text-blue-deep">
              {p.mediaType === "VIDEO" ? <Film className="size-5" aria-hidden /> : <Paperclip className="size-5" aria-hidden />}
              <span className="line-clamp-2 break-all">{p.filename ?? "Download"}</span>
            </a>
          )}
          <div className="space-y-1 px-2.5 py-2 text-xs">
            <div className="flex flex-wrap justify-between gap-x-2"><span className="font-semibold">{label(p)}</span><span className="tabular-nums text-ink-soft">{prettyDateTime(p.createdAt)}</span></div>
            {(signed.get(p.id) ?? p.caption) && <div className="text-ink-soft">{signed.get(p.id) ?? p.caption}</div>}
            {controls && !signed.has(p.id) && (
              <div className="-mx-1 flex flex-wrap items-center justify-between gap-x-1">
                <form action={photoShare}>
                  <input type="hidden" name="id" value={p.id} /><input type="hidden" name="back" value={back} /><input type="hidden" name="shared" value={p.sharedWithClient ? "0" : "1"} />
                  <button title={p.sharedWithClient ? "The client can see this. Select to make it internal." : "Only you can see this. Select to share it with the client."} className={`${ctl} ${p.sharedWithClient ? "text-emerald-700" : "text-ink-soft"}`}>
                    {p.sharedWithClient ? <Eye className="size-3.5" aria-hidden /> : <EyeOff className="size-3.5" aria-hidden />}{p.sharedWithClient ? "Client sees" : "Internal"}
                  </button>
                </form>
                {(p.kind === "BEFORE" || p.kind === "AFTER") && (
                  <form action={photoShowcase}>
                    <input type="hidden" name="id" value={p.id} /><input type="hidden" name="back" value={back} /><input type="hidden" name="on" value={p.showcase ? "0" : "1"} />
                    <button aria-pressed={p.showcase} title="Show on etccrew.ca (only with the client’s OK)" className={`${ctl} ${p.showcase ? "text-blue" : "text-ink-soft"}`}>
                      <Star className={`size-3.5 ${p.showcase ? "fill-current" : ""}`} aria-hidden />{p.showcase ? "On website" : "Website"}
                    </button>
                  </form>
                )}
                <form action={photoDelete}>
                  <input type="hidden" name="id" value={p.id} /><input type="hidden" name="back" value={back} />
                  <ConfirmButton message="Delete this photo? This can’t be undone." className="inline-flex min-h-8 items-center rounded-md px-1 font-medium text-ink-soft hover:bg-red-50 hover:text-red-700" aria-label="Delete photo">Delete</ConfirmButton>
                </form>
              </div>
            )}
          </div>
        </li>
      ))}
    </ul>
  );
}
