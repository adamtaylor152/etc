-- A child link (a hub's quote, invoice and report links; a quote's deposit link) points at the link it was handed out
-- under, so revoking the parent revokes it too. Null for every other link and for links made before this.
ALTER TABLE "LinkToken" ADD COLUMN "parentId" TEXT;
CREATE INDEX "LinkToken_parentId_idx" ON "LinkToken"("parentId");
