-- What the phone assistant did on a call: Telnyx's summary, and the transcript behind it.
ALTER TABLE "CallLog" ADD COLUMN "conversationId" TEXT, ADD COLUMN "summary" TEXT, ADD COLUMN "needsFollowUp" BOOLEAN NOT NULL DEFAULT false, ADD COLUMN "transcript" JSONB, ADD COLUMN "transcriptTriedAt" TIMESTAMP(3), ADD COLUMN "assistantCallId" TEXT;
CREATE UNIQUE INDEX "CallLog_conversationId_key" ON "CallLog"("conversationId");
CREATE UNIQUE INDEX "CallLog_assistantCallId_key" ON "CallLog"("assistantCallId");

-- Clients can reschedule themselves: now on by default. Saving any setting stores all of them, so the old default (off)
-- is in the saved settings; turn it on there too. Settings can still turn it off afterwards.
UPDATE "Business" SET "settings" = jsonb_set("settings", '{clientReschedule}', 'true') WHERE "settings" ? 'clientReschedule';
