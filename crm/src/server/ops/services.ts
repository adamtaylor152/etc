// Price book writes, shared by the web's Settings → Price book (settings/price-book/actions.ts) and the phone app
// (/api/app/owner/catalog/services): add or edit a service, archive / restore one. The form rules are in price-book.ts.
import { db } from "../db";
import { newKey, serviceInput } from "./price-book";

type Owner = { businessId: string };
export type ServiceFields = Parameters<typeof serviceInput>[0];

/**
 * Create (no id) or edit a service; returns its id. The key is set once, on create, and never changes. A bad form
 * throws ZodError (its first issue is the message the web shows); a checklist from another business throws.
 */
export async function saveService(user: Owner, id: string | null, fields: ServiceFields) {
  const data = serviceInput(fields);
  if (data.checklistTemplateId) await db.checklistTemplate.findFirstOrThrow({ where: { id: data.checklistTemplateId, businessId: user.businessId } });
  if (id) {
    await db.service.updateMany({ where: { id, businessId: user.businessId }, data });
    return id;
  }
  const all = await db.service.findMany({ where: { businessId: user.businessId }, select: { key: true, sortOrder: true } });
  const sv = await db.service.create({ data: { ...data, businessId: user.businessId, key: newKey(data.name, all.map((x) => x.key)), sortOrder: Math.max(-1, ...all.map((x) => x.sortOrder)) + 1 } });
  return sv.id;
}

/** Archive (active false) / restore. Services are never deleted: quotes, jobs and snow pricing may point at them. */
export async function setServiceActive(user: Owner, id: string, active: boolean) {
  await db.service.updateMany({ where: { id, businessId: user.businessId }, data: { active } });
}
