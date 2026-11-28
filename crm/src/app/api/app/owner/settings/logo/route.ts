// The phone app's logo upload (owners): multipart with one image as "logo". The old logo's file stays: emails already
// sent still point at it. Removing it is an action on /api/app/owner/settings/more.
import { revalidatePath } from "next/cache";
import { currentOwner } from "@/server/auth";
import { cappedFormData, ONE_FILE_BODY } from "@/server/http";
import { MediaError, saveLogo } from "@/server/media";
import { moreSettings } from "@/server/ops/app-settings";
import { patchSettings } from "@/server/ops/settings";

export async function POST(req: Request) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const form = await cappedFormData(req, ONE_FILE_BODY);
  if (!form) return Response.json({ error: "That picture is too big" }, { status: 413 });
  const file = form.get("logo");
  if (!(file instanceof File) || !file.size) return Response.json({ error: "Choose a picture" }, { status: 400 });
  try {
    const { id } = await saveLogo(user.businessId, { bytes: Buffer.from(await file.arrayBuffer()), contentType: file.type }, user.id);
    await patchSettings(user, { logoId: id });
  } catch (e) {
    if (e instanceof MediaError) return Response.json({ error: e.message }, { status: 400 });
    throw e;
  }
  revalidatePath("/", "layout");
  return Response.json(await moreSettings(user.businessId));
}
