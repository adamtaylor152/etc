-- Cleaning the snow off cars, priced per car: how many were asked for, and how many the crew did.
ALTER TABLE "Request" ADD COLUMN "clearCars" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "VisitExtra" ADD COLUMN "quantity" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "Visit" ADD COLUMN "carsCleared" INTEGER;
