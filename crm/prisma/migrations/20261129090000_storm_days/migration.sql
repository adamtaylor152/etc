-- Storms longer than a day: visits for the following days are added on their own.
ALTER TABLE "SnowEvent" ADD COLUMN "snowLog" JSONB, ADD COLUMN "autoPushes" INTEGER[] NOT NULL DEFAULT ARRAY[]::INTEGER[];
-- A client who told us one visit is enough, however long the storm.
ALTER TABLE "Job" ADD COLUMN "oneVisitPerStorm" BOOLEAN NOT NULL DEFAULT false;
