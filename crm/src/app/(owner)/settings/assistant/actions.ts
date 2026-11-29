"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireOwner } from "@/server/auth";
import { saveAssistant } from "@/server/ops/call-settings";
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
  redirect(`${PAGE}?tab=answers&saved=1`);
}

/** Whether it answers, how it opens, anything extra to know, and what it may do. */
export async function saveHow(f: FormData): Promise<{ error: string } | void> {
  const user = await requireOwner();
  try {
    await saveAssistant(user, { on: f.has("on"), known: String(f.get("known") ?? ""), fresh: String(f.get("fresh") ?? ""), snow: f.has("snow"), extra: String(f.get("extra") ?? ""), can: f.getAll("can").map(String) });
  } catch (e) {
    if (e instanceof TransitionError) return { error: e.message };
    throw e;
  }
  revalidatePath(PAGE);
  redirect(`${PAGE}?saved=1`);
}
