-- The Tap to Pay PaymentIntent being collected for an invoice, so every phone and retry reuses it (ops/tap.ts startTap).
ALTER TABLE "Invoice" ADD COLUMN "tapPaymentIntentId" TEXT;
