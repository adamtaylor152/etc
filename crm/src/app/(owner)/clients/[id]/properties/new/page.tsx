import { requireOwner } from "@/server/auth";
import { notFound } from "next/navigation";
import { DetailHeader } from "@/components/detail-header";
import { PropertyForm } from "@/components/property-form";
import { communityOptions, mapsKey } from "@/server/clients";
import { businessId, db } from "@/server/db";
import { clientName } from "@/server/queries";

export const metadata = { title: "New property" };

export default async function NewProperty({ params }: PageProps<"/clients/[id]/properties/new">) {
  await requireOwner();
  const { id } = await params;
  const bid = await businessId();
  const c = await db.client.findFirst({ where: { id, businessId: bid } });
  if (!c) notFound();
  return (
    <>
      <DetailHeader back={{ href: `/clients/${id}`, label: clientName(c) }} title="New property" />
      <PropertyForm clientId={id} mapsKey={mapsKey()} communities={await communityOptions(bid)} />
    </>
  );
}
