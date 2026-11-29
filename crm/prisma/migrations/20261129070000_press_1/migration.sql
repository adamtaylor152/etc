-- Ringing a person's own phone: they press 1 to take the call, so voicemail never does.
ALTER TABLE "LiveCall" ADD COLUMN "cellSid" TEXT, ADD COLUMN "cellState" TEXT, ADD COLUMN "targetAsk" BOOLEAN NOT NULL DEFAULT false;
