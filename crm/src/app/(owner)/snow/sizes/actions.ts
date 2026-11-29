"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireOwner } from "@/server/auth";
import { db } from "@/server/db";
import { answerPrice, confirmSize } from "@/server/ops/drive-size";

export async function sizeConfirm(f: FormData) {
  const user = await requireOwner();
  const size = String(f.get("size"));
  if (size !== "STANDARD" && size !== "LARGE" && size !== "OVERSIZED") redirect("/snow/sizes");
  const res = (await confirmSize(user, String(f.get("propertyId")), size, f.get("extraWalk") === "on")) ?? [];
  revalidatePath("/", "layout");
  const said = res.includes("asked") ? "New price sent to the client to OK." : res.includes("quote") ? "Held until you send a quote." : "Size saved.";
  redirect(`/snow/sizes?done=${encodeURIComponent(said)}`);
}

/** The client said yes to the new price on the phone or in person. */
export async function sizeAgreed(f: FormData) {
  const user = await requireOwner();
  const job = await db.job.findFirst({ where: { id: String(f.get("jobId")), businessId: user.businessId, sizeHoldAt: { not: null } } });
  if (job) await answerPrice(job.id, true, user, Number(f.get("shown") ?? NaN));
  revalidatePath("/", "layout");
  redirect(`/snow/sizes?done=${encodeURIComponent(job && !(await db.job.findUniqueOrThrow({ where: { id: job.id } })).sizeHoldAt ? "New price recorded. Back on the route." : job ? "The price changed since: look at it again." : "That job isn’t waiting on a price any more.")}`);
}
