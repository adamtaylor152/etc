-- A done visit keeps the snow depth its tier is priced on, with the rest of what it was priced with ("pricedAs"), so a
-- storm depth changed later no longer re-prices it (terms 4.4: snow that falls after we leave is the next visit's).
-- Visits already done get the depth their charge goes by today: the crew's own, else the storm's as it stands now
-- (a per-storm plan's extra-day visit: the storm's). No charge changes.
UPDATE "Visit" v SET "pricedAs" = v."pricedAs" || jsonb_build_object('depthCm', (
  SELECT CASE WHEN j."snowBillingMode" = 'PER_EVENT' AND e."measuredCm" IS NOT NULL AND v."pushNumber" = ANY(e."autoPushes") THEN e."measuredCm"
    ELSE COALESCE(v."depthCm", e."measuredCm") END
  FROM "Job" j LEFT JOIN "SnowEvent" e ON e.id = v."snowEventId" WHERE j.id = v."jobId"))
WHERE v.state = 'COMPLETED' AND jsonb_typeof(v."pricedAs") = 'object';
