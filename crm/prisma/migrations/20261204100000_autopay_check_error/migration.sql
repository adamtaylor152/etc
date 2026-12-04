-- When auto-pay first failed to check an invoice's Checkout pages with Stripe, since the last good check: it gives up
-- (and tells the owner) only after a whole day of errors, not after one.
ALTER TABLE "Invoice" ADD COLUMN "autoPayCheckErrorAt" TIMESTAMP(3);
