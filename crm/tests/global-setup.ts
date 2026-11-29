// Most integration files share the seeded business and today's route, so with auto-insert on, one file's storm or crew
// would take another file's bookings. It is off there for the run, and put back after. auto-insert.test.ts makes
// businesses of its own, where it is on (the default).
import { businessId, db } from "../src/server/db";

const set = async (autoInsert: unknown) => {
  const id = await businessId().catch(() => null); // unit tests run without a database
  if (!id) return undefined;
  const { settings } = await db.business.findUniqueOrThrow({ where: { id }, select: { settings: true } });
  const { autoInsert: was, ...rest } = (settings ?? {}) as Record<string, unknown>;
  await db.business.update({ where: { id }, data: { settings: { ...rest, ...(autoInsert === undefined ? {} : { autoInsert }) } as object } });
  return was;
};

export default async function setup() {
  const was = await set(false);
  return async () => { await set(was); await db.$disconnect(); };
}
