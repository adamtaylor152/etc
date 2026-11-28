-- Per-person calendar feed secret: resetting it changes that person's feed link and the old one stops working.
ALTER TABLE "User" ADD COLUMN "calendarKey" TEXT;
