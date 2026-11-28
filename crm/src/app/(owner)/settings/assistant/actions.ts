"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireOwner } from "@/server/auth";
import { saveAssistantFacts } from "@/server/ops/settings";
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
