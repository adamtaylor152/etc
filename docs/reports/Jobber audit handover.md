# Jobber audit: handover

Written 2026-11-29, rewritten after review 27 and updated after reviews 28 to 34 (the last on 2026-12-04), for whoever picks this up next. The audit is [Jobber parity depth audit.md](Jobber%20parity%20depth%20audit.md). Check anything marked "then" before relying on it: several sessions merge to and deploy `main`.

## The goal, as given

Build every recommendation in the audit, one merged PR per feature. Then redesign the whole app to a 10/10. Have an independent reviewer check code and designs. Later, from the owner: "don't go crazy"; check other sessions' merged PRs for fit before merging; a storm is 24 hours, so another visit 24 hours after the last clearing is right.

On 2026-11-29 the owner also asked for: profit per property and staff pace from the rates and stop times already kept, goals he can set, ahead/behind on a live route, and new bookings slotted into a live route. All four are built (below).

## Where it stands

- **Features:** the audit's recommendations are built, except QuickBooks/Xero sync. The audit lists that under "Later", only if the bookkeeper needs it after the CSV export.
- **Redesign:** done across the app. No reviewer has scored it 10/10: review 27 gave 8.8 to 9.2 by area.
- **Reviews:** 34 rounds. Every round has found real bugs, in old code and in the previous round's fixes, so none has come back clean (review 34: no High, payments 8, billing 8.5, field ops 8). Review 34's fixes and the leftovers built with them (the PR after 222) have not been independently reviewed.
- **Production then:** 73934ea (PR 223, review 34's fixes and the leftovers), deployed 2026-12-04 11:35 UTC after the owner's yes, with a database backup first (`/mnt/user/appdata/etc-crm-backup/etc-20261204T113257Z-pre-73934ea.dump` on the server). Its migration `20261204100000_autopay_check_error` applied on start. Before that: 3f9c3ca (another session's PR 222), then 17e08ff (PR 220, review 33's fixes), deployed 2026-12-01 15:52 UTC, backup first. Before that: 408e572 (PR 218, review 32's fixes), deployed 2026-12-01 14:55 UTC, backup first. Before that: 50b6846 (PR 216), deployed 2026-11-30 11:30 UTC. 216 only adds two things the phone app reads: each stop's notes on `/api/run`, and the week's pace and minutes on visits on `/api/app/time`. No migration. The phone app's crew side was rebuilt the same day to match the web route runner (etc-mobile PR 7: `src/route-logic.ts`, `run.ts`, `use-route.ts`). Before that: eb0385b (PR 214), deployed 2026-11-30 02:35 UTC. Everything through 214 is live, including 213 (review 31's fixes: a card is charged only after its invoice was emailed). Auto-pay was still off in the business's settings then. All migrations are applied: never edit an existing one. Road routing is on (`ROUTING_URL`, an OSRM container). Check what is live before saying so: other sessions deploy main too.

| Review | 23 | 24 | 25 | 26 (design) | 27 |
|---|---|---|---|---|---|
| Code | 8 | 6 to 9 by area | field ops 8, billing 6.5 | | field ops 7.5, billing 7.5 |
| Design | 8.5 | 8.5 to 9 | | 8.3 to 9.1 | 8.8 to 9.2 |

The scores aren't on one scale, and each round goes where the last one didn't.

Review 27, code (everything since 181): 182's core held (a done visit keeps its price and depth). It found a double charge when a plan is bought mid-storm after a one-time shovel, cars and ice melt added after a late Done being billed on it, a clearing lost when a plan is paused after its Done was tapped, checklist answers lost under two saves at once, and four smaller faults. All fixed in 196, each with a test that fails on the old code.

Review 27, design (every page at 390 and 1440): home and schedule 8.9, clients and sales 9.1, field ops 8.8, billing and reports 9.1, settings and messaging 9.1, client pages 9.2. No High findings. Its owner and crew findings are fixed in 197 (team goals no longer save untouched suggestions; a "Now" card on the planner; a list Day view on a phone; "Labour not costed" where someone has no hourly cost).

Review 28 (196 and 197): billing code 8, field ops 7.5, no High. Every path review 27 reported was fixed, but one driveway could still be billed twice in a storm round once the first stop was done (a plan bought after the one-time shovel was finished: $65), and closing a one-time job mid-storm left the plan's driveway with no stop. Both were live on 68daebe. Fixed in 202 with five smaller faults: an address is covered for a round when a stop there is open or was completed in it, wherever a stop is created or put back.

Review 29 (202 and 203, both live): billing code 8, field ops 7, no High. Six of review 28's seven fixes held. It found a corrected resend booking twice ($70), a plan stop deferred to tomorrow duplicated by the next storm ($60), a one-time shovel booked after the plan's stop was done being promised and then left, "behind the crew" misfiring when the crew worked out of order, and three smaller faults. All fixed in 206. Three rounds running had found the same fault one path over, so the rule now lives in one place: `storms.ts`, under "ONE CLEARING" (one billed non-return clearing an address a round, and never two open storm stops on a job), and every creator, put-back, reopen and Done goes through it (`plansHit`/`planStops`, `waitingForSnow`, `addDay`, `inTheWay`, `doneCovers`, `stillCleared`). New work on storm stops must go through it too.

Review 30 (206, live): billing code 7.5, field ops 8, no High. Review 29's fixes held. Two Medium, both money. (1) Auto-pay charged from a stale read: the flaky "charges exactly once" test was a real race. Two schedulers could charge one invoice twice, and one scheduler still charged a card after the client paid another way, turned auto-pay off or removed the card. Auto-pay was off in production (checked 2026-11-29), so nobody was charged. Fixed in 209: `chargeInvoice` locks the invoice, re-reads everything, claims the attempt, commits, then calls Stripe with `autopay:{invoiceId}:{n}`. (2) A plan client's one-time shovel dated today, booked while the plan's stop was open, made a second stop ($65): now it rides and the plan's stop comes off. Five smaller faults fixed with them.

Review 31 (209, live; auto-pay first): payments code 8.5, billing 8, field ops 7.5, no High. The auto-pay engine held: with three schedulers, webhooks, e-Transfers, part payments, a Checkout payment and voids at once on 24 invoices it could not be made to charge twice, charge a wrong amount or lose a payment. Two Medium: "Mark as sent" scheduled a card charge with no email to the client, and a bounced invoice email was still charged (terms 14.4: the invoice is emailed before the charge); and a one-time shovel that took the plan's stop off was then moved to tomorrow by the route check, leaving the driveway with no stop that day. Fixed in 213 with three smaller faults: a card is charged only for an invoice whose email has status SENT to an address that hasn't bounced; open Checkout sessions are expired before the charge; a stop that took a plan's stop off inherits its place and is never deferred.

Review 32 (213, live): payments 8, field ops 7, billing 6, no High. Two Medium. (1) A Checkout paid by bank debit is "complete" but still clearing for days, and auto-pay only looked at the last 25 hours of Checkout pages, so it would then charge the card too: it now lists pages from the invoice's creation, holds the charge while a debit clears, and charges if the debit failed. Only possible if a delayed method is turned on in Stripe. (2) The plan's stop and a one-time shovel's at one address, both tapped Done at once, were both charged: every Done of a storm stop now takes an address lock (`addressLock` in `storms.ts`) before its visit's row. Smaller: a Stripe error while closing Checkout left a claim that later became a false "Check Stripe"; an office-assigned one-time stop got the plan stop's person too; "on my way" to the plan's stop mid-booking left it half taken over (CodeRabbit then found the storm path had the same race: `rideAlong` now locks the waiting stops first); three wordings. All fixed in 218.

Review 33 (218, live): payments 8, billing 8.5, field ops 7.5, no High. 218's two main fixes held (the address-lock test fails 3 runs out of 3 without the lock). One Medium: 218 withdraws the claim when Stripe errors while closing Checkout pages, so an error that never goes away (a key without that permission, a rejected request) left the invoice scheduled for ever with no charge, no notice and no reminders. Now, once the invoice has been due since the day before and the check still errors, auto-pay stops for it and the owners get "Check Stripe" (`stuckChecking` in `autopay.ts`). One Low: a one-time stop taking the plan's place kept a deactivated assignee, so no working crew had it; `rideAlong` now counts only active people. Both fixed in 220.

Review 34 (220, live): payments 8, billing 8.5, field ops 8, no High. The engine held again (no double charge, no wrong amount, no Stripe call under a lock). One Medium: 220 read "a day of errors" from the charge date, so one passing Stripe error on an invoice first checked after its date (sent after the day's last run, or held for a clearing bank debit) stopped auto-pay for it for good. Now the first error is kept on the invoice (`autoPayCheckErrorAt`, a new column), a good check clears it, and auto-pay gives up only after a whole day of errors. One Low: that stop could tell the owner "not charged, collect it another way" while another scheduler was charging it; it now locks the invoice and stops only an unpaid invoice with nothing in flight.

Built with review 34's fixes, from "Known and left": "Add what they booked" on a done plan visit adds the extras of the one-time shovels its Done replaced (refused once the visit is on an invoice); when the stop carrying an address's charge for a round is cancelled or skipped, the other stop done there that round carries it (`chargeMoves`, under ONE CLEARING); the size check keeps a hand-added extra-sidewalk line; a hand-linked invoice can be moved to another of the client's jobs or unlinked; auto-insert also runs when a visit is moved to today, a redo is booked, a job is reopened or a plan resumed; a resend answered while the first booking's route check runs waits for it (up to 20 s) and says the same day as the emails.

## Built on 2026-11-29 (189 to 195), then reviewed in round 27

- **189, owner decisions:** renewals per property; reopening an ended season plan drafts the missed instalments and emails nothing; pausing a plan takes its storm stop off the route (resuming puts it back); a done visit keeps the depth it was done at, and correcting it is its own action on the visit page.
- **190, client pages:** how to pay before tips; "Get a new link by email" on expired links; a price-hold notice on the hub with a link to approve; a full-width Pay button; one quote total; the visit report; wording.
- **191, profit and pace:** `/reports/property-profit`, `/reports/staff-pace`, `/settings/goals`, and the crew's own pace on `/time` (no money, nobody else's numbers). `src/server/ops/profit.ts`, `pace.ts`.
- **192, ahead or behind:** one line on `/run` from the stops that person finished today against each stop's target minutes (`route-pace.ts`); per person on the planner and a live storm page.
- **193, tidy:** report scroll cue, quote option groups, price book chips; a push by hand skips plans with an open visit; a custom invoice can be linked to a job; a late Done after the owner's own price edit.
- **194, auto-insert:** a booking during an ACTIVE storm, or for today while someone has open stops, is slotted into the nearest route by cheapest insertion (`auto-insert.ts`), stored as that day's order only. Setting in Settings > Route, on by default.
- **195, offline forms:** checklists and signatures are filled in on the route with no signal, queued, and sent before that stop's Done. An "on my way" more than 10 minutes old messages nobody.

After review 28, from the owner's answers:
- **200, client pages:** a new-link offer on expired review and photo links; Renew as the hub's main button; paired before and after photos and plain sentences on the visit report; the address and how to cancel on the booking confirmation.
- **203, behind the crew means tomorrow:** a client's booking goes onto a live route only ahead of the crew. An address is behind a person when its cheapest insertion place among its community's stops comes before the stop they are at or last finished; behind everyone working that community (or everyone out, if nobody is), it is booked for the next day. Only `createBooking` paths defer; a job the office dates for today stays today. The client is told "booked for tomorrow: the crew has already been through your area today".
- **203, depth reminder:** `snowSince` adds up the snow at an address since it was last cleared (storms within three days). Spanning two 24-hour periods without service, or over the first deep-snow tier on a stop outside an active storm, the crew see "Booked after a large snowfall: check the depth" and Done asks for one. Depth is per visit: what they enter prices that visit only.

Earlier the same day: 182 (a done visit keeps what it was priced with), 183 and 186 (design), 188 (the crew's checklist and time pages are dark: one `@scope (.crew-night)` block in `globals.css`).

## Not live yet

- Nothing of this work, as of 73934ea (after it: healthy, the one new migration applied, `/login`, `/book` and `/hub` answered, `/run` sent a signed-out visitor to sign in, `/api/run` answered 401 signed out). After 17e08ff: healthy, no migrations pending and no errors in the startup log, `/login`, `/book` and `/hub` answered, `/run` sent a signed-out visitor to sign in, `/api/run` answered 401 signed out). After 408e572: healthy, no migrations pending and no errors in the startup log, `/login`, `/book` and `/hub` answered, `/run` sent a signed-out visitor to sign in, `/api/run` answered 401 signed out). After 50b6846: healthy, no migrations pending, `/login` and `/book` answered, `/run` sent a signed-out visitor to sign in, `/api/run` and `/api/app/time` answered 401 signed out; the new fields were not read signed in). After the eb0385b deploy the container was healthy, no migrations were pending, `/login`, `/book` and `/hub` answered and `/run` sent a signed-out visitor to sign in. The crew route was not checked on a phone (it needs a sign-in).
- Auto-pay is off. Before relying on it, try it on one real invoice: the Stripe calls 213 and 218 added (list Checkout sessions since the invoice with their payments, expire them) are tested against mocks only. 220 has had no independent review.

## Waiting on the owner

Settled on 2026-11-29: efficiency wins over plan-first when a booking fits a route in progress (terms 4.3 still say every-snowfall clients come before one-time bookings, then "Route order can change during a storm"; the terms were left alone); behind the crew means the next day; depth is per visit.

1. Looking at the crew route on a real phone after the 09f05af deploy.
2. The booking confirmation email says Silas will "reach out shortly to lock it in"; the page says "we'll be there as soon as we can", and nothing reaches out automatically. Which is true?
3. A stop on today's storm alone gets no depth reminder, even over a tier: that storm's own depth prices it. Asking would mean a depth at every stop of a deep storm; left as it is unless the owner wants it. A job closed after a Done was tapped is saved and billed; a visit or storm cancelled after the tap is refused and the owner is told. Worth a look.
4. Changing the Interac secret: the owner said "Not now".

## Known and left

- A one-time's extra sidewalk isn't added by "Add what they booked" (the plan has its own line). A Checkout page opened in the instant between auto-pay's check and its charge is still not caught.

- A one-time shovel dated for a later day of a storm that is still going only joins it on the next depth change, so two stops are possible until then. A resend whose first booking ends as "waits for the next snowfall" doesn't say so on screen (the emails do). Auto-pay turned off in a transaction not yet committed when a charge is claimed doesn't stop that one charge.

- The phone app (its own repo, etc-mobile) drops refused updates without a word, shows the driveway size as a sentence instead of buttons, and doesn't send the "already arrived" flag for a late "on my way" (only the 10-minute rule covers it). An assessment and its task are two items in its agenda.
- Offline: opening a route for the first time needs signal. An offline reload under the service worker was never checked, nor a real phone.
- Auto-insert isn't wired to repeating visits, renewals, or a client moving their own visit. Route order is community-first, so the slot is chosen among that person's stops in the same community.
- Profit: a shared stop costs each person's rate for the full time; a seasonal plan ended mid-season still spreads its full price; most rows are costed from time on site, since timers are rarely run.

## How to work on it

- Rules that held throughout: integer cents; lock order invoice, payments, credits; crew never see prices (a test checks that the route's data has no "price" or "cents"); refused saves keep what was typed (KeepForm, `refused()`, `TransitionError(message, field)`); minimal code, `ponytail:` on deliberate shortcuts; write the failing test first and prove it fails on the old code.
- Money terms live in `public/terms.html`: a bigger price always needs the client's approval before the work, and work is billed at the price in force when it was done. This repo is public: keep client details and legal strategy out of it.
- Local CI in `crm/`, on a throwaway database of its own: `pnpm install --frozen-lockfile`, `prisma generate`, `prisma migrate deploy`, `db:seed`, `typecheck`, `lint`, `vitest run`, `build` (with an unreachable `DATABASE_URL`), `e2e`. Set `OWNER_EMAILS=owner@example.com CRON_DISABLED=1` and any `MEDIA_SIGNING_SECRET`. With Docker stopped, Homebrew Postgres 16 works on another port (`LC_ALL=C` for `initdb` and `pg_ctl`).
- Running `vitest` and then `e2e` on one database leaves over a hundred businesses in it: a browser test must take its business from its own rows, never `SELECT … FROM "Business" LIMIT 1`.
- Random test data bites: a house number taken from the clock started with 0 for three hours and failed `voice.test.ts`; a random search word with three digits matched other clients' phones in `app-owner.test.ts` (both fixed in 211). Don't deploy on a red check: find out which it is.
- Never chain a merge after a test run in one command: PR 179 was merged while a repeat run was failing.
- Several builders at once works when each has its own worktree, database and dev port, none runs `build` or `e2e` (port 4014 is shared), and one lead stacks the branches, runs the full suite and merges in order. Remove only the worktrees you made, by exact path. `agent-a6a91803d61a3e3b6` is locked; leave it.
- Check free disk before long runs. A full disk crashed the shared Postgres and Docker on 2026-11-29.
- In browser tests, a Done is sent after about six seconds (the undo time). Wait for the queue to empty before closing the page.

## Next steps

1. Independent review of the PR after 222 (review 34's fixes and the leftovers), money first. Stop the rounds when one finds no real defects.
2. The owner's answers above.
3. When the owner says deploy: back up the database, deploy, check health and the crew route on a phone. Tell the other sessions before and after: they deploy main too.
