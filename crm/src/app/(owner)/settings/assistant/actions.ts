"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireOwner } from "@/server/auth";
import { MediaError, saveHoldMusic } from "@/server/media";
import { patchSettings, saveAssistantFacts } from "@/server/ops/settings";
import { TransitionError } from "@/server/status/visit";

const PAGE = "/settings/assistant";

/** A refused save comes back as a message, with everything typed still on screen (KeepForm). */
export async function saveFacts(f: FormData): Promise<{ error: string } | void> {
  const user = await requireOwner();
  try {
    await saveAssistantFacts(user, f.getAll("q").map(String), f.getAll("a").map(String));
  } catch (e) {
    if (e instanceof TransitionError) return { error: e.message };
    throw e;
  }
  revalidatePath(PAGE);
  redirect(`${PAGE}?saved=1`);
}

/** The hold music callers hear (or back to Telnyx's own). */
export async function saveHold(f: FormData): Promise<{ error: string } | void> {
  const user = await requireOwner();
  const file = f.get("file");
  if (f.get("remove")) await patchSettings(user, { holdMusicId: null });
  else {
    if (!(file instanceof File) || !file.size) return { error: "Choose an MP3 first." };
    try {
      const a = await saveHoldMusic(user.businessId, { bytes: Buffer.from(await file.arrayBuffer()), filename: file.name }, user.id);
      await patchSettings(user, { holdMusicId: a.id });
    } catch (e) {
      if (e instanceof MediaError) return { error: e.message };
      throw e;
    }
  }
  revalidatePath(PAGE);
  redirect(`${PAGE}?saved=1`);
}
