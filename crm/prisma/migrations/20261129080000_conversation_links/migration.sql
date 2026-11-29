-- Texts and calls know which request or quote they're about.
ALTER TABLE "TextMessage" ADD COLUMN "requestId" TEXT, ADD COLUMN "quoteId" TEXT;
ALTER TABLE "CallLog" ADD COLUMN "requestId" TEXT, ADD COLUMN "quoteId" TEXT;
CREATE INDEX "TextMessage_requestId_idx" ON "TextMessage"("requestId");
CREATE INDEX "TextMessage_quoteId_idx" ON "TextMessage"("quoteId");
CREATE INDEX "CallLog_requestId_idx" ON "CallLog"("requestId");
CREATE INDEX "CallLog_quoteId_idx" ON "CallLog"("quoteId");
ALTER TABLE "TextMessage" ADD CONSTRAINT "TextMessage_requestId_fkey" FOREIGN KEY ("requestId") REFERENCES "Request"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "TextMessage" ADD CONSTRAINT "TextMessage_quoteId_fkey" FOREIGN KEY ("quoteId") REFERENCES "Quote"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "CallLog" ADD CONSTRAINT "CallLog_requestId_fkey" FOREIGN KEY ("requestId") REFERENCES "Request"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "CallLog" ADD CONSTRAINT "CallLog_quoteId_fkey" FOREIGN KEY ("quoteId") REFERENCES "Quote"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Photo links and quotes already texted: the outbox row says what each was for.
UPDATE "TextMessage" t SET "requestId" = r.id
FROM "EmailMessage" m JOIN "Request" r ON r.id = m.props->>'requestId'
WHERE m.template = 'sms.photo_link' AND m."providerMessageId" <> '' AND t."providerId" = m."providerMessageId" AND r."businessId" = t."businessId";
UPDATE "TextMessage" t SET "quoteId" = q.id, "requestId" = q."requestId"
FROM "EmailMessage" m JOIN "Quote" q ON q.id = m.props->>'quoteId'
WHERE m.template = 'sms.quote' AND m."providerMessageId" <> '' AND t."providerId" = m."providerMessageId" AND q."businessId" = t."businessId";

-- The rest of the conversation around requests made by phone or text: from a day before until it was closed (60 days at
-- most, as for new ones). People and the assistant only, not automatic texts. The newest request wins.
UPDATE "TextMessage" t SET "requestId" = (
  SELECT r.id FROM "Request" r
  WHERE r."clientId" = t."clientId" AND r.source = 'PHONE' AND t."createdAt" >= r."createdAt" - interval '1 day'
    AND t."createdAt" <= LEAST(COALESCE(r."convertedAt", r."archivedAt", now()::timestamp), r."createdAt" + interval '60 days')
  ORDER BY r."createdAt" DESC LIMIT 1)
WHERE t."requestId" IS NULL AND t."quoteId" IS NULL AND t."clientId" IS NOT NULL
  AND (t.direction = 'IN' OR t."sentById" IS NOT NULL OR t.body LIKE '% - etc. assistant');
UPDATE "CallLog" c SET "requestId" = (
  SELECT r.id FROM "Request" r
  WHERE r."clientId" = c."clientId" AND r.source = 'PHONE' AND c."startedAt" >= r."createdAt" - interval '1 day'
    AND c."startedAt" <= LEAST(COALESCE(r."convertedAt", r."archivedAt", now()::timestamp), r."createdAt" + interval '60 days')
  ORDER BY r."createdAt" DESC LIMIT 1)
WHERE c."clientId" IS NOT NULL;

-- Photos the client already texted in those conversations, unless someone filed them on something.
UPDATE "Attachment" a SET "requestId" = t."requestId", "quoteId" = t."quoteId"
FROM "TextMessage" t
WHERE a."textMessageId" = t.id AND t.direction = 'IN' AND a."deletedAt" IS NULL
  AND a."requestId" IS NULL AND a."quoteId" IS NULL AND a."jobId" IS NULL AND (t."requestId" IS NOT NULL OR t."quoteId" IS NOT NULL);
