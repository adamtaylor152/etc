"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireOwner } from "@/server/auth";
import { MediaError, saveHoldMusic } from "@/server/media";
import { saveCallRouting } from "@/server/ops/call-settings";
import { patchSettings } from "@/server/ops/settings";
import { TransitionError } from "@/server/status/visit";

const PAGE = "/settings/calls";

/** A refused save comes back as a message, with everything typed still on screen (KeepForm). */
export async function saveCalls(f: FormData): Promise<{ error: string } | void> {
  const user = await requireOwner();
  const str = (k: string) => String(f.get(k) ?? ""), names = f.getAll("numberName").map(String), nums = f.getAll("number").map(String);
  try {
    await saveCallRouting(user, {
      browsers: f.has("browsers"), userIds: f.getAll("userIds").map(String), numbers: nums.map((number, i) => ({ name: names[i] ?? "", number })),
      ringSeconds: str("ringSeconds"), fromHour: str("fromHour"), toHour: str("toHour"), noAnswer: str("noAnswer"), message: str("message"), office: str("office"),
    });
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
