-- What the assistant was doing when it handed a call to the office: shown on the call's card.
ALTER TABLE "LiveCall" ADD COLUMN "aiReason" TEXT, ADD COLUMN "aiDraft" JSONB, ADD COLUMN "aiRequestId" TEXT;
