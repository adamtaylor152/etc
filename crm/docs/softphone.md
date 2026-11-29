# The browser phone

Screen pops, and answering, calling, holding (with our own music) and transferring calls from the CRM. Owners and crew.
Code: `src/server/ops/softphone.ts`, `src/components/phone-dock/`.

## Turning it on

1. **Telnyx connection.** A credential connection ("etc softphone"): SIP URI calls **from internal only**, and **no outbound
   voice profile**, so a browser's login can only receive. The server places calls.
2. **Environment** (Coolify): `TELNYX_SOFTPHONE_CONNECTION_ID` (that connection), `TELNYX_TEXML_APP_ID` (the phone line's
   TeXML app, which needs an outbound voice profile). `TELNYX_API_KEY`, `TELNYX_PUBLIC_KEY` and `TELNYX_FROM` are already there.
3. **Who rings, what callers hear, hold music:** Settings › Calls. Team members’ numbers are on Settings › Team.
4. **The number:** point 403-656-8200 at the TeXML app (docs/voice-assistant.md). Until then nothing rings or pops; calls out
   already work. If the AI assistant stays off, also set `TELNYX_CALL_SYNC=off`, or each call is logged twice.
   On the TeXML app, set the **status callback** to `https://app.etccrew.ca/api/telnyx/voice/status` (POST): a caller who hangs up
   mid-call or while waiting is reported nowhere else.
5. Each person clicks the phone in the top bar, then **Turn on**, and allows the microphone.

With no assistant, a call nobody answers hears a short "sorry" and gets the usual missed-call text and task.

## How it works

- **Incoming:** `/api/telnyx/voice` answers with a `<Dial>` that rings every browser that's on (seen in the last
  45 seconds, person active, not on a call). Owners' open pages show who it is; crew see it only where their phone is on, with no
  money and no link to the client. Owners' devices get a push (Settings › Automations › Call notices).
- **Press 1:** people's own phones (Settings › Calls, in the hours set there) ring together with the browsers, each as a call of its
  own (`RingLeg`) that asks for 1, so voicemail never takes a caller. The first to press 1 has it and the rest stop. Transfers to the
  office or a teammate's number work the same way. They show our number; the prompt says who's calling. A caller rings on for up to
  12 s while someone who has just picked up is asked. Telnyx's own screening (`url` on `<Number>`) isn't used: it stops the browsers
  ringing when voicemail picks up, and hangs up on the caller when nobody presses anything. A phone system that answers by itself
  can't press 1, so don't choose one.
- **Asked for the office:** the assistant's `ring_office` tool pulls the caller off the assistant and rings the same phones. Nobody
  answering brings them back to it, and it offers to take a message. Once per 15 minutes a call. Off with Settings › Calls.
- **The card** (bottom left) shows everything we know: address, email, tags, notes, what they owe, the last call's summary, and
  what's on the go (open requests, snow plans, the next visits), each a link. Crew get the address and visits only. A caller the
  assistant sent over also shows why (`ring_office`'s `reason`; "Booking failed: …" when its `book` was refused) and the booking it
  had so far, with *Open as a new request* (the request form, filled in). Nothing is saved as a booking until `book` goes through;
  the draft lives on the call (`LiveCall.aiDraft`) and goes when those rows are swept, two days on.
- **Answering** opens the caller's client page (owners; not for a number we don't know).
- **Hold and transfer:** the first one moves both sides into a Telnyx conference. The customer's side is held with our MP3; the
  others stay. Telnyx accepts a hold sent as the conference starts and then does nothing (2 in
  14 first holds), so the first one waits 1.5 s after that event (`timing.settleMs`; 42 of 42 since).
- **Transfer:** the customer is held and the other person rung. *Connect them* hands it over; *Transfer now* hands it over as soon
  as they answer. If they don't, whoever sent it is rung back, else anyone ready, else the assistant. A teammate's browser takes
  over the controls.
- **Calling out:** the browser is rung first (it answers itself), then the customer, showing our number. With the phone on, every
  Call link in the CRM does this. Canadian and US numbers only.
- **A transfer coming back** rings like any call; only a call you just placed answers itself.
- **Leaving a room isn't hanging up.** A browser moved into a room stays connected after it's removed, so its leg is ended too. And
  once the browser that opened the room has gone, Telnyx sends no more room events: each person's own "answered" is used.
- **Events:** `/api/telnyx/voice/event`, signed by Telnyx. `advance()` does whatever was asked and isn't done yet, so events can
  come in any order or twice.
- **A lost "it's over":** every minute the server asks Telnyx whether each open call is still up, and closes the ones that aren't.
- **Leaving the team:** they stop ringing at once; their Telnyx login is deleted that night.

Limits: one tab per browser is the phone. A reload or closing the tab ends the call (it warns first); moving around the CRM doesn't.
A closed browser doesn't ring. Voicemail picking up a transfer counts as answered.
