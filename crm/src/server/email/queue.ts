// One message per dedupe key, however many callers ask at once.
import type { Prisma } from "@/generated/prisma/client";
import type { Db } from "../db";

/**
 * Insert unless the key is taken, then read whichever row is there. ON CONFLICT DO NOTHING, because upsert with an empty
 * update is a read and then an insert: two at once both insert, and the loser's error would abort its whole transaction.
 */
export async function queueOnce(tx: Db, data: Prisma.EmailMessageCreateManyInput & { dedupeKey: string }) {
  await tx.emailMessage.createMany({ data: [data], skipDuplicates: true });
  return tx.emailMessage.findUniqueOrThrow({ where: { businessId_dedupeKey: { businessId: data.businessId, dedupeKey: data.dedupeKey } } });
}
