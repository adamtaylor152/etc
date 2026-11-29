-- A clearing keeps the price it was done at: a storm's new depth re-prices its visits, and a bigger price agreed since must not reach them.
ALTER TABLE "Visit" ADD COLUMN "clearCents" INTEGER;
UPDATE "Visit" v SET "clearCents" = j."pricePerPushCents" FROM "Job" j WHERE j.id = v."jobId" AND j.kind = 'SNOW_PLAN' AND v.state = 'COMPLETED';
