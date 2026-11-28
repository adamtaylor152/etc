// CSV of every client, in the same columns /clients/import reads (so it doubles as a template and a backup), then a
// column per custom field: the client's own, then those of the property in the Address column.
import { currentOwner } from "@/server/auth";
import { toCsv } from "@/server/csv";
import { activeFieldDefs, asValues, showValue } from "@/server/custom-fields";
import { db } from "@/server/db";
import { CLIENT_COLUMNS } from "@/server/ops/client-import";

export async function GET() {
  const user = await currentOwner();
  if (!user) return new Response("Not found", { status: 404 });
  const [clients, defs] = await Promise.all([
    db.client.findMany({
      where: { businessId: user.businessId }, orderBy: [{ lastName: "asc" }, { firstName: "asc" }],
      include: { properties: { where: { archivedAt: null }, orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }], take: 1 } },
    }),
    activeFieldDefs(user.businessId),
  ]);
  const own = defs.filter((d) => d.appliesTo === "CLIENT"), prop = defs.filter((d) => d.appliesTo === "PROPERTY");
  const rows = clients.map((c) => [
    c.firstName, c.lastName, c.companyName, c.email, c.phone, c.properties[0]?.formatted, c.tags.join("; "), c.leadSource, c.notes, c.archivedAt ? "Archived" : "Active", c.createdAt.toISOString().slice(0, 10),
    ...own.map((d) => showValue(d, asValues(c.customFields)[d.id])), ...prop.map((d) => showValue(d, asValues(c.properties[0]?.customFields)[d.id])),
  ]);
  const head = [...CLIENT_COLUMNS, "Status", "Added", ...own.map((d) => d.name), ...prop.map((d) => `Property: ${d.name}`)];
  return new Response(toCsv([head, ...rows]), {
    headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": 'attachment; filename="etc-clients.csv"', "Cache-Control": "no-store" },
  });
}
