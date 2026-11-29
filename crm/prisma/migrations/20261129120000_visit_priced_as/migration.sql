-- A done visit keeps everything it was priced with (not just the clearing's price): its job's lines, ice melt and tiers.
ALTER TABLE "Visit" ADD COLUMN "pricedAs" JSONB;
-- Done and not invoiced yet: the clearing at the price its own charge has (a flat price), else the price it was done at
-- ("clearCents": a deep-snow charge has the tier in its name and its amount, so it isn't read), the rest as the job stands.
UPDATE "Visit" v SET "pricedAs" = jsonb_build_object(
  'pricePerPushCents', COALESCE((SELECT c."unitPriceCents" FROM "VisitCharge" c WHERE c."visitId" = v.id AND c.name IN ('Snow clearing (per push)', 'Snow clearing (storm)') LIMIT 1), v."clearCents", j."pricePerPushCents"),
  'iceMelt', j."iceMelt", 'addonsIncluded', j."addonsIncluded", 'depthTiers', j."depthTiers",
  'lineItems', COALESCE((SELECT jsonb_agg(jsonb_build_object('name', l.name, 'quantity', l.quantity, 'unitPriceCents', l."unitPriceCents", 'perVisit', l."perVisit") ORDER BY l."sortOrder") FROM "JobLineItem" l WHERE l."jobId" = j.id), '[]'::jsonb),
  'iceMeltCents', COALESCE((SELECT s."unitPriceCents" FROM "Service" s WHERE s."businessId" = j."businessId" AND s.key = 'ice_melt'), 500))
FROM "Job" j WHERE j.id = v."jobId" AND v.state = 'COMPLETED' AND v."snowEventId" IS NOT NULL
  AND EXISTS (SELECT 1 FROM "VisitCharge" c WHERE c."visitId" = v.id AND c."invoiceLineItemId" IS NULL);
ALTER TABLE "Visit" DROP COLUMN "clearCents";
