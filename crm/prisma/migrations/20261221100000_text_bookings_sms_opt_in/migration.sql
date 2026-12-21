-- One-off: clients who booked by texting the assistant before it started marking them (ops/voice.ts book) were saved
-- without text consent, so they got no "on my way" / "all done" texts. Turn it on for them, as a new text booking does.
-- A text booking: an assistant booking (rawPayload.via) whose caller texted us in the 2 hours before it, from the
-- client's own number. Never for anyone who opted out, or whose last STOP/START from that number was STOP (calls.ts textedStop).
UPDATE "Client" c SET "smsOptIn" = true, "updatedAt" = now()
WHERE c."smsOptIn" = false AND c."smsOptOutAt" IS NULL AND c.phone IS NOT NULL
  AND EXISTS (
    SELECT 1 FROM "Request" r
    WHERE r."clientId" = c.id AND r."rawPayload"->>'via' = 'phone assistant'
      AND right(regexp_replace(r."rawPayload"->>'caller', '\D', '', 'g'), 10) = right(regexp_replace(c.phone, '\D', '', 'g'), 10)
      AND EXISTS (
        SELECT 1 FROM "TextMessage" t
        WHERE t."businessId" = c."businessId" AND t.direction = 'IN' AND t."from" = r."rawPayload"->>'caller'
          AND t."createdAt" BETWEEN r."createdAt" - interval '2 hours' AND r."createdAt"
      )
      AND COALESCE((
        SELECT upper(trim(t.body)) IN ('STOP', 'STOPALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT', 'ARRET')
        FROM "TextMessage" t
        WHERE t."businessId" = c."businessId" AND t.direction = 'IN' AND t."from" = r."rawPayload"->>'caller'
          AND upper(trim(t.body)) IN ('STOP', 'STOPALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT', 'ARRET', 'START', 'UNSTOP', 'YES', 'SUBSCRIBE')
        ORDER BY t."createdAt" DESC LIMIT 1
      ), false) = false
  );
