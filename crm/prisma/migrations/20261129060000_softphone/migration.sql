-- CreateTable
CREATE TABLE "Softphone" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "device" TEXT NOT NULL,
    "credentialId" TEXT NOT NULL,
    "sipUsername" TEXT NOT NULL,
    "ready" BOOLEAN NOT NULL DEFAULT false,
    "seenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Softphone_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LiveCall" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "clientId" TEXT,
    "direction" "TextDirection" NOT NULL,
    "number" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    "customerSid" TEXT,
    "agentSid" TEXT,
    "userId" TEXT,
    "softphoneId" TEXT,
    "elsewhere" BOOLEAN NOT NULL DEFAULT false,
    "roomSid" TEXT,
    "rung" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "moving" BOOLEAN NOT NULL DEFAULT false,
    "customerSent" BOOLEAN NOT NULL DEFAULT false,
    "started" BOOLEAN NOT NULL DEFAULT false,
    "customerIn" BOOLEAN NOT NULL DEFAULT false,
    "agentIn" BOOLEAN NOT NULL DEFAULT false,
    "agentLabel" TEXT NOT NULL DEFAULT 'agent',
    "wantHold" BOOLEAN NOT NULL DEFAULT false,
    "held" BOOLEAN NOT NULL DEFAULT false,
    "targetTo" TEXT,
    "targetName" TEXT,
    "targetPhone" TEXT,
    "targetLabel" TEXT,
    "targetSid" TEXT,
    "targetIn" BOOLEAN NOT NULL DEFAULT false,
    "tried" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "leaving" BOOLEAN NOT NULL DEFAULT false,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "answeredAt" TIMESTAMP(3),
    "endedAt" TIMESTAMP(3),

    CONSTRAINT "LiveCall_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Softphone_businessId_ready_seenAt_idx" ON "Softphone"("businessId", "ready", "seenAt");

-- CreateIndex
CREATE UNIQUE INDEX "Softphone_userId_device_key" ON "Softphone"("userId", "device");

-- CreateIndex
CREATE UNIQUE INDEX "LiveCall_customerSid_key" ON "LiveCall"("customerSid");

-- CreateIndex
CREATE INDEX "LiveCall_businessId_state_startedAt_idx" ON "LiveCall"("businessId", "state", "startedAt");

-- AddForeignKey
ALTER TABLE "Softphone" ADD CONSTRAINT "Softphone_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
