-- Free redos: the client wasn't happy with a visit and we come back at no charge. Additive.
ALTER TABLE "Visit" ADD COLUMN "isRedo" BOOLEAN NOT NULL DEFAULT false, ADD COLUMN "redoOfId" TEXT, ADD COLUMN "redoReason" TEXT, ADD COLUMN "redoReopenedJob" BOOLEAN NOT NULL DEFAULT false;
CREATE INDEX "Visit_redoOfId_idx" ON "Visit"("redoOfId");
ALTER TABLE "Visit" ADD CONSTRAINT "Visit_redoOfId_fkey" FOREIGN KEY ("redoOfId") REFERENCES "Visit"("id") ON DELETE SET NULL ON UPDATE CASCADE;
