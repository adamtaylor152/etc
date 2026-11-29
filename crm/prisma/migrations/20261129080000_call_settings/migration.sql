-- A phone rung for a call (several can ring at once); whoever presses 1 first has it. And calls the assistant hands to the office.
CREATE TABLE "RingLeg" (
    "id" TEXT NOT NULL,
    "callId" TEXT NOT NULL,
    "label" TEXT,
    "name" TEXT NOT NULL,
    "to" TEXT NOT NULL,
    "sid" TEXT,
    "state" TEXT NOT NULL DEFAULT 'ringing',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "RingLeg_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "RingLeg_callId_idx" ON "RingLeg"("callId");
ALTER TABLE "RingLeg" ADD CONSTRAINT "RingLeg_callId_fkey" FOREIGN KEY ("callId") REFERENCES "LiveCall"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "LiveCall" ADD COLUMN "ringAt" TIMESTAMP(3), ADD COLUMN "fromAi" BOOLEAN NOT NULL DEFAULT false, ADD COLUMN "officeTriedAt" TIMESTAMP(3), ADD COLUMN "answeredBy" TEXT;
