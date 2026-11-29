-- How a call the assistant took ended (ops/call-summary.ts).
ALTER TABLE "CallLog" ADD COLUMN "outcome" TEXT;
