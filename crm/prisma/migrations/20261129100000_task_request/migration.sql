-- The request an assessment task is for: it was found by the task's title, which people can change.
ALTER TABLE "Task" ADD COLUMN "requestId" TEXT;
CREATE INDEX "Task_requestId_idx" ON "Task"("requestId");
UPDATE "Task" t SET "requestId" = r.id FROM "Request" r WHERE r."businessId" = t."businessId" AND t.title = 'Assessment: request #' || r.number;
