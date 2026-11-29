# Phone assistant

Calls to 403-656-8200 ring the phones chosen in Settings › Calls first. If nobody picks up, Telnyx's AI Assistant answers. Before it says a word,
Telnyx asks the CRM who's calling, so a known client hears their name and a snow heads-up from the first word.

```
caller ─► Telnyx number ─► TeXML app ─► POST /api/telnyx/voice          (rings whoever Settings › Calls says)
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
- **During a storm** (a storm is Active in the CRM, has stops left, and something moved in the last 24 hours), the snow
  sentence becomes the route: "We're out clearing snow right now, and this round is about 40 percent done. There are up
  to 12 stops ahead of you, so expect us roughly between 2:00pm and 3:15pm." The count is the real stops ahead on that
  crew's route plus 5 (`STOP_BUFFER` in `ops/storm-status.ts`), always said as "up to". A time is given only once the
  crew has set off and real road times are available.
- **Unknown number:** "Hi, thanks for calling etc. … Are you a new or an existing client? …"
  - **Existing client:** the assistant asks for the phone number or address on their account (`identify`), then
    carries on as for a known number.
  - **New:** services, prices and booking only.

**What it knows about the business** is on Settings › Phone assistant: questions and answers you edit, starting from the
website's FAQ, service area and terms. Changes apply on the next call. Prices stay in the price book.

**Booking is two steps.** The assistant calls `book` once it has every answer; the CRM books nothing and sends back the
summary and price to say (`read_back`). After the caller's yes it calls `book` again with `confirmed` true. So what the caller
hears is what gets saved, and the assistant never adds up a price itself. For snow at a new address every answer must be passed,
each "no" included. A booking made on a call is also texted to the caller (what, where, estimate, terms link, their page).

**An every-snowfall plan replaces a one-time shovel that was waiting for the next snowfall at the same address**, booked by phone,
the website or the client page: that visit is cancelled and its job closed, and the assistant says so. A one-time shovel booked
for a day of its own stays.

After a call:
- **How it ended** shows on the call's page (booked, changed, question answered, call back, sent to the office, hung up early).
- **Cut-off bookings** get a text with a booking link (Settings › "Finish-your-booking text", on by default): once per
  number per day, not in quiet hours, and not if they booked, were promised a call back, or texted STOP.

**Getting a person.** Any ask for one ("person", "human", "agent", "operator", a name, "office") rings the phones, and so does an
angry or frustrated caller, without being asked. The assistant judges that from the words: Telnyx gives it no read of the caller's
tone of voice. (The `<emotion>` tags in transcripts are the assistant's own voice.)

By text (Settings › "Assistant answers texts", **off by default**): the same assistant answers client texts, signed
"etc. assistant". Texts still land in Messages and you still get your notice. It stays out for 4 hours after someone on
the team replies, and never answers STOP, HELP, staff, or photos with no words.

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
     - `storm`: "unknown"
     - `prices`: "not known; call services"
     - `account`: "not loaded; call my_account" (their next visit, balance and last call, ready before they ask)

     Without defaults, the assistant reads the placeholder text out loud.
3. **Add its tools.** For each tool in the table below, add a **Webhook** tool:
   - URL: `https://app.etccrew.ca/api/telnyx/assistant/<name>`
   - Method: POST
   - Body parameters: as listed in the table
   - Preset query parameter (not a body parameter, so the model can't change it): `caller` = `{{telnyx_end_user_target}}`
   - Another one: `call` = `{{call_control_id}}` (so the CRM knows which call it is)
   - Timeout: 5000 ms
4. **Add the call summary.** AI → AI Insights.
   - Create an insight with these instructions: "Summarize this phone call for the owner in one to three plain sentences:
     who called, what they wanted, and what was done. Set needs_follow_up to true only if the caller still needs
     something from a person, and say what in follow_up. Set dropped_booking to true only if the caller was partway
     through booking and the call ended before it was booked, without them changing their mind."
   - Structured output: `summary` (string), `needs_follow_up` (boolean), `follow_up` (string), `dropped_booking` (boolean),
     `outcome` (booked, changed, answered, callback, transferred, hung_up or other). `push.mts all` sets both.
   - Put it in an Insight Group with the webhook `https://app.etccrew.ca/api/telnyx/assistant/insights`, and choose that
     group in the assistant's insight settings.
   - Needs `TELNYX_API_KEY` (already set for texting): the CRM uses it to fetch the transcript.
5. **The office** is the `ring_office` tool below, not Telnyx's own Transfer: it follows Settings › Calls. If the assistant has an
   `office` Transfer tool from before, remove it, or it can still send callers to the old number. Add the dynamic
   variables `office` and `extra_instructions` (defaults: "call ring_office", "none").
6. **Create a TeXML app.** Voice → TeXML Applications → Create.
   - Voice URL: `https://app.etccrew.ca/api/telnyx/voice`, method POST
7. **Point the number at it.** Numbers → 403-656-8200 → Voice → connection = that TeXML app. This replaces the
   "Forward Only" setting.
8. **Set the CRM env and redeploy:**
   - `TELNYX_ASSISTANT_ID`
   - `TELNYX_PUBLIC_KEY`: already set for texting

With the assistant on, the call-record sync stops and `/after` logs each call instead. Calls the assistant took show
as "Assistant call" on the client's timeline.

**Try it on a spare Telnyx number before moving 403-656-8200.** Seven things to check:
- **Signature check.** Call it and watch the logs. A `401 bad signature` from `/api/telnyx/voice` or `/assistant/start`
  means Telnyx signs those requests differently than texting webhooks, and that needs fixing before going live.
- **Greeting.** Call from your own number: you should hear your first name. If you hear the plain default greeting,
  `/assistant/start` didn't answer in time or wasn't reached.
- **Voicemail.** Let a phone go to voicemail: the caller should keep hearing it ring, then get the assistant.
- **Tool calls.** Use the assistant's "Test" tab to call each tool once.
- **Summary.** A few minutes after a call the assistant took, the client's timeline shows its summary; open it for the
  transcript. The CRM matches the assistant's `call_control_id` to
  the `CallSid` or `CallSidLegacy` it logged, never to the caller's number. If every call shows twice (once with the summary),
  Telnyx's ids don't match: compare them in the logs before going live, since finish-your-booking texts need the match too.
- **Texts** (before turning on "Assistant answers texts"). Telnyx's docs don't say whether tools run, or whether
  `{{telnyx_end_user_target}}` is filled in, in a conversation the CRM starts. Turn it on, text from a phone that's on a
  client, and ask "what do I owe?". If it can't tell who you are, turn it back off.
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
| `services` | none | Price list and arrival windows. |
| `business_info` | none | What it may say about the business: the answers on Settings › Phone assistant. |
| `open_times` | none | Open days and windows for an on-site look (any service but snow shovelling). |
| `check_address` | `address`, `name` if known | A new address, as soon as they give it: found with Google's Address Validation API (`GOOGLE_MAPS_KEY`; no key, no check), then placed against the City's communities and Settings › Route's service area. Asks for a missing quadrant on a numbered street, and once per call for an address the map can't find (after that it's booked unchecked, with a note on the request). In Calgary but off our routes: `say` has the warning ("just outside our service area" within 1 km of a community we serve, "outside our service area" within 5 km, otherwise "in an area we don't service"). Outside Calgary: not booked, `say` has the apology, and a "Waiting list (town): name" task is made. A unit is written first: `112-1200 Main Street SW`; "Unit 112, 1200…" and "1200… #112" become that. |
| `book` | `confirmed` (true only on the second call, after the read-back), `address`, `services` (array of service names), `plan` ("One-time visit" or "Every snowfall", snow only), `cars` (number: how many cars fit in the driveway, snow only), `size` ("Oversized", only for acreage, back lane, shared or commercial), `corner_lot` (bool: corner lot or extra sidewalk, snow only), `payment` ("Cash" or "e-Transfer"), `icemelt` (bool), `clear_cars` (number: cars to clean the snow off, snow only), `access`, `notes`, `date` (one-time snow shovelling: the day they want, or leave it out for the next snowfall; other services: the on-site look's day, with `window` from `open_times`). New clients also need `name`, and `email` if they'll give one (it must be given when their number is hidden). | The first call returns `read_back` and books nothing; the same details again with `confirmed` true books it, emails the confirmation if there's an email, texts it on a call, and tells you so you can confirm. No limit on how many. A place we don't have yet gets the same check as `check_address` first: off our routes in Calgary the read-back carries the warning, the request's notes say where it is, and an "Out-of-area booking" task is put on today's list; outside Calgary it isn't booked. For a one-time shovel with a big storm (10 cm+) coming later that week, the reply has an `offer` to book that day too. |
| `add_on` | `add_on` ("ice_melt", "extra_walk" or "clean_off_cars"), `cars` (number, for "clean_off_cars"), `on` (bool, default true), `visit_id` (just that visit), `address` (if they have several plans) | Adds ice melt, extra sidewalk or cleaning off cars to one visit, or turns it on or off for their snow plan. Cleaning off cars is charged per car (price book add-on with key `clean_off_cars`; without one it isn't offered). Tells you. |
| `my_account` | none | Their addresses, upcoming visits (with `visit_id` and when we'll arrive) and the balance owing. |
| `reschedule_times` | `visit_id` | Open days and windows for that visit. |
| `move_visit` | `visit_id`, `date`, `window` | Moves it, emails the client and alerts the crew. |
| `redo_times` | `visit_id` (only if there are several) | Open times for a free redo of a visit finished in the last 24 hours. |
| `book_redo` | `visit_id`, `reason`, and `date` + `window` from `redo_times` (neither if no time works) | Books the redo at no charge and tells you. Refused after 24 hours, or if it's been redone once. |
| `text_link` | none | Texts their client page link (visits, invoices, card payment) to the number they're calling from. |
| `ring_office` | `reason` (a few words: why they want a person), and, when they were partway through a booking, what you have so far under the same names as `book` (`services`, `plan`, `address`, `cars`, `date`, `window`, `payment`, `name`, `access`, `notes`). All optional. | Rings the phones in Settings › Calls for this caller, and shows whoever picks up why, with the booking so far. Nobody answering brings them back, and it offers to take a message. |
| `storm_status` | none | During a storm: how the route is going, up to how many stops are ahead of them, and a rough time. |
| `snow_forecast` | none | The week's snow in centimetres, by day, and whether their plan would come if it falls as forecast (its own trigger depth). |
| `photo_link` | `what` (the job), `address`; new clients also need `name` | Texts a link to send photos, for quoting without a visit. Makes the quote request if they haven't just booked one. |
| `change_plan` | `action` ("pause", "resume", "trigger" or "cancel"), `trigger_cm` (for "trigger", 0 to 15), `address` (if they have several plans) | Pauses or restarts their every-snowfall plan, changes how much snow brings you, or ends it (not a season-price plan, and not with a crew on the way). Tells you. Off with Settings › Phone assistant › "Pause, change or cancel…". |
| `cancel_visit` | `visit_id` | Cancels one upcoming visit of theirs (not a plan's storm visit) and closes a one-time job with nothing left. Tells you. Same switch. |
| `request_callback` | `reason`, `name` (number not on file), `number` (hidden number, or a different one), `best_time` | Adds a "Call back …" task for today and sends you an owner notice. A hidden number must give one to call. |

Every tool returns JSON. `error` holds a sentence telling the model what to do next.

## Instructions, tools and settings live in the repo

`crm/scripts/assistant/` is the source for what Telnyx runs. Change it there, not in the portal, or the two drift apart.

- `instructions.txt`: the assistant's instructions.
- `tools.json`: every webhook tool's description and parameters.
- `scenarios.mts`: plays callers against the same model with the tools stubbed, and checks what the assistant sends (a caller who
  said "long sidewalk" must be booked with `corner_lot` true). Run it after any change to the two files above:
  `TELNYX_API_KEY=… pnpm tsx scripts/assistant/scenarios.mts`
- `push.mts`: sends it all to Telnyx. `speech` sets only the key terms, noise suppression and fallback model; `all` also sends
  the instructions, the tools and the call-summary insight. Add `--dry` to see what it would send.
  `TELNYX_API_KEY=… TELNYX_ASSISTANT_ID=… pnpm tsx scripts/assistant/push.mts all`

**Run `push.mts all` right after deploying the CRM it goes with.** The instructions and the tools' servers change together: with
only one of them updated, a booking can't be finished (or is booked before it's read back).

## Not built (add when needed)

- **Outbound calls** (e.g. reminder calls). Telnyx's `/v2/texml/ai_calls` endpoint can do these.
