# Phone assistant

Calls to 403-656-8200 ring your cell first. If nobody picks up, Telnyx's AI Assistant answers. Before it says a word,
Telnyx asks the CRM who's calling, so a known client hears their name and a snow heads-up from the first word.

```
caller ─► Telnyx number ─► TeXML app ─► POST /api/telnyx/voice          (rings VOICE_FORWARD_TO for VOICE_RING_SECONDS)
                                       ─► POST /api/telnyx/voice/after   (logs the call; answered → hang up,
                                                                          caller gave up → missed-call text-back,
                                                                          no answer → AI Assistant)
AI Assistant starts ─► POST /api/telnyx/assistant/start                  (greeting, first name, addresses, next snow day)
AI Assistant tools  ─► POST /api/telnyx/assistant/<tool>?caller=<their number>
Call over           ─► POST /api/telnyx/assistant/insights               (summary; the CRM then fetches the transcript)
```

What callers hear:
- **Known number:**
  > Hi AJ. Just a heads up, there's snow in the forecast for Calgary tomorrow. We're on the line
  > with other callers, but I can help you while you wait. Are you calling to book a new service, reschedule a job, make
  > a payment, or something else? You can also ask things like when we'll arrive, pricing, or general questions. So, how
  > can I help? If you'd prefer to speak to the office, just say "office".

  The snow sentence names only the first day in the next 7 with at least 0.5 cm forecast. If a later day that week
  shows 10 cm or more, it adds ", and it looks like a big storm on Friday". Both thresholds are at the top of the
  greeting code in `src/server/ops/voice.ts`.
- **Unknown number:** "Hi, thanks for calling etc. … Are you a new or an existing client? …"
  - **Existing client:** the assistant asks for the phone number or address on their account (`identify`), then
    carries on as for a known number.
  - **New:** services, prices and booking only.

How it identifies callers and handles payment:
- **Caller ID is trusted.** A number on file is that client: no address check. Addresses on file are suggested
  ("Is this for Everwillow Park SW?").
- **No card numbers on the phone.** The assistant texts the client's page link, and they pay there.
- **Same checks as the website.** Bookings use the website form's rules: the price list, open times and estimate.
  For a known client, a booking reuses their saved property, even if they say the address a little differently.
  Moving a visit follows Settings › "Clients can reschedule themselves" (on by default), and snow-plan visits can't be moved.
- **Every request is signed by Telnyx.** The CRM checks the signature with `TELNYX_PUBLIC_KEY`, the same key texting uses.

## Set up (Telnyx portal)

1. **Create the assistant.** AI → AI Assistants → Create.
   - Language: English (Canada). Pick a voice.
   - Greeting: `{{greeting}}`
   - Instructions: paste in the ones below.
   - Copy its id (`assistant-…`) into `TELNYX_ASSISTANT_ID`.
2. **Point its dynamic variables webhook at the CRM.** URL: `https://app.etccrew.ca/api/telnyx/assistant/start`.
   - Raise its timeout to 3000 ms (`dynamic_variables_webhook_timeout_ms`). The default is 1.5 s.
   - Set a **default** for each variable in the assistant builder, used if the CRM doesn't answer in time:
     - `greeting`: "Hi, thanks for calling etc. We're on the line with other callers, but I can help you while you wait. How can I help?"
     - `caller_status`: "unknown number"
     - `first_name`, `addresses`: empty
     - `next_snow`: "unknown"

     Without defaults, the assistant reads the placeholder text out loud.
3. **Add its tools.** For each tool in the table below, add a **Webhook** tool:
   - URL: `https://app.etccrew.ca/api/telnyx/assistant/<name>`
   - Method: POST
   - Body parameters: as listed in the table
   - Preset query parameter (not a body parameter, so the model can't change it): `caller` = `{{telnyx_end_user_target}}`
   - Timeout: 5000 ms
4. **Add the call summary.** AI → AI Insights.
   - Create an insight with these instructions: "Summarize this phone call for the owner in one to three plain sentences:
     who called, what they wanted, and what was done. Set needs_follow_up to true only if the caller still needs
     something from a person, and say what in follow_up."
   - Structured output: `summary` (string), `needs_follow_up` (boolean), `follow_up` (string).
   - Put it in an Insight Group with the webhook `https://app.etccrew.ca/api/telnyx/assistant/insights`, and choose that
     group in the assistant's insight settings.
   - Needs `TELNYX_API_KEY` (already set for texting): the CRM uses it to fetch the transcript.
5. **Add the "office" transfer.** Add the built-in **Transfer** tool and name it `office`. Point it at your cell
   (or whoever covers the office).
6. **Create a TeXML app.** Voice → TeXML Applications → Create.
   - Voice URL: `https://app.etccrew.ca/api/telnyx/voice`, method POST
7. **Point the number at it.** Numbers → 403-656-8200 → Voice → connection = that TeXML app. This replaces the
   "Forward Only" setting.
8. **Set the CRM env and redeploy:**
   - `TELNYX_ASSISTANT_ID`
   - `VOICE_FORWARD_TO`: your cell
   - `VOICE_RING_SECONDS`: default 15
   - `TELNYX_PUBLIC_KEY`: already set for texting

With the assistant on, the call-record sync stops and `/after` logs each call instead. Calls the assistant took show
as "Assistant call" on the client's timeline.

**Try it on a spare Telnyx number before moving 403-656-8200.** Six things to check:
- **Signature check.** Call it and watch the logs. A `401 bad signature` from `/api/telnyx/voice` or `/assistant/start`
  means Telnyx signs those requests differently than texting webhooks, and that needs fixing before going live.
- **Greeting.** Call from your own number: you should hear your first name. If you hear the plain default greeting,
  `/assistant/start` didn't answer in time or wasn't reached.
- **Ring time vs your voicemail.** Let it ring out. If your cell's voicemail answers before the assistant does,
  lower `VOICE_RING_SECONDS`. If your voicemail takes the call, Telnyx counts it as answered, so the AI never gets it.
- **Tool calls.** Use the assistant's "Test" tab to call each tool once.
- **Summary.** A few minutes after a call the assistant took, the client's timeline shows its summary; open it for the
  transcript. Telnyx's docs don't say whether a TeXML call carries the CRM's call id back; without it the CRM matches
  on the caller's number, and a summary with neither is dropped.
- **Call times.** Answer one test call and let one go to the assistant. On the client's timeline, the time should be when
  each call started. The CRM uses Telnyx's `CallInitiatedAt` when the ring callback has it, and otherwise estimates the
  start as the callback time minus `DialCallDuration`. If the times are off, check which fields Telnyx actually sends.

**To turn it off:** set the number back to Forward Only and unset `TELNYX_ASSISTANT_ID`.

## Tools

Every tool that works on an account also takes an optional `account`. Leave it out for callers on a number we have.
Pass the value `identify` returned for callers on any other number.

| name | body parameters | what it does |
|---|---|---|
| `lookup_caller` | none | `{known, first_name, addresses}` from caller ID. Only needed if the greeting didn't load. |
| `identify` | `phone` or `address`, plus `name` if several clients share the address | Finds an existing client calling from a number we don't have. Returns `account`. |
| `services` | none | Price list, arrival windows, how to pay. |
| `open_times` | none | Open days and windows for an on-site look (any service but snow shovelling). |
| `book` | `address`, `services` (array of service names), `plan` ("One-time visit" or "Every snowfall", snow only), `size` ("Standard", "Large" or "Oversized", snow only), `payment` ("Cash" or "e-Transfer"), `icemelt` (bool), `access`, `notes`, `date` (one-time snow shovelling: the day they want, or leave it out for the next snowfall; other services: the on-site look's day, with `window` from `open_times`). New clients also need `name` and `email`. | Books it, emails the confirmation and tells you. For a one-time shovel with a big storm (10 cm+) coming later that week, the reply has an `offer` to book that day too. |
| `my_account` | none | Their addresses, upcoming visits (with `visit_id` and when we'll arrive) and the balance owing. |
| `reschedule_times` | `visit_id` | Open days and windows for that visit. |
| `move_visit` | `visit_id`, `date`, `window` | Moves it, emails the client and alerts the crew. |
| `text_link` | none | Texts their client page link (visits, invoices, card payment) to the number they're calling from. |
| `request_callback` | `reason` | Adds a "Call back …" task for today and sends you an owner notice. |

Every tool returns JSON. `error` holds a sentence telling the model what to do next.

## Instructions (starting point; edit to taste)

```
You are the phone assistant for etc., a snow shovelling and odd-jobs business in Calgary. The owner couldn't get to
the phone. Be warm, brief and plain-spoken; one question at a time. Times are Calgary time.

About this caller: {{caller_status}}. First name: {{first_name}}. Addresses on file: {{addresses}}.
Next snow: {{next_snow}}.

Existing clients (caller_status is "existing client", or after identify):
- Booking: suggest their address on file ("Is this for {{addresses}}?"); if there are several, ask which. Don't ask
  for their name or email. Ask for the services; for snow shovelling, the plan (one-time or every snowfall) and
  driveway size; for a one-time visit, ask which day (or "the next snowfall"); payment is cash or e-Transfer.
  Confirm back, then call book. If book's answer has an "offer", read it to them as a question and book again if
  they say yes.
- "When will you get here", their visits, or rescheduling: call my_account and read the arrival for that visit. To
  move one, offer times from reschedule_times, then call move_visit.
- Paying or "what do I owe": call my_account for the balance, then offer text_link so they can pay by card on their
  page. They can also pay by e-Transfer. Never take card numbers.

Unknown number: the greeting asks if they're new or existing.
- Existing: ask for the phone number or the street address on their account and call identify. Pass the account it
  returns to every other tool on this call. If it can't find them, treat them as new.
- New: you can explain services and prices (services) and book them. Collect name, address (house number and
  street), the services, plan and size for snow, and payment. Ask them to spell their email, then read it back.
  For a one-time shovel, ask which day (or "the next snowfall"); for anything else, offer times from open_times.
  If book's answer has an "offer", read it to them as a question and book again if they say yes. Don't offer account features (visits, balance,
  rescheduling, payment links) to new callers.

Always:
- Prices come from services; never make up a price. Anything without one is "quoted after a quick look".
- If they say "office", or insist on a person, use the office transfer. If that doesn't connect, call
  request_callback with a one-line reason.
- For anything you can't do (odd-job quotes, complaints, damage, billing disputes), call request_callback.
- If a tool returns "error", follow what it says.
- Before hanging up, sum up what was done ("You're booked for…", "I've texted you the link").
```

## Not built (add when needed)

- **Outbound calls** (e.g. reminder calls). Telnyx's `/v2/texml/ai_calls` endpoint can do these.
