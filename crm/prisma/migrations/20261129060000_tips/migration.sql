-- Tips: who each one is shared between, and the tip a client picked on the invoice page.
CREATE TABLE "TipShare" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "paymentId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "cents" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TipShare_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "TipShare_paymentId_userId_key" ON "TipShare"("paymentId", "userId");
CREATE INDEX "TipShare_businessId_userId_idx" ON "TipShare"("businessId", "userId");
ALTER TABLE "TipShare" ADD CONSTRAINT "TipShare_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "TipShare" ADD CONSTRAINT "TipShare_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Invoice" ADD COLUMN "tipChosenCents" INTEGER;

-- Tips are on from here (they were off unless an owner turned them on). Still a switch in Settings > Automations.
UPDATE "Business" SET "settings" = jsonb_set("settings"::jsonb, '{tipsEnabled}', 'true');
