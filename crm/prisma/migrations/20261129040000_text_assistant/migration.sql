-- Texts the assistant answered: when one was handed to it, and Telnyx's conversation it belongs to.
ALTER TABLE "TextMessage" ADD COLUMN "assistantAt" TIMESTAMP(3), ADD COLUMN "conversationId" TEXT;
