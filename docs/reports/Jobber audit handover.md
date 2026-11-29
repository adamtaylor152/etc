# Jobber audit: handover

Written 2026-11-29 for whoever picks this up next. The audit is [Jobber parity depth audit.md](Jobber%20parity%20depth%20audit.md). Check anything marked "then" before relying on it: several sessions merge to and deploy `main`.

## The goal, as given

Build every recommendation in the audit, one merged PR per feature. Then redesign the whole app to a 10/10. Have an independent reviewer check code and designs. Later, from the owner: "don't go crazy"; check other sessions' merged PRs for fit before merging; a storm is 24 hours, so another visit 24 hours after the last clearing is right.

## Where it stands

- **Features:** the audit's recommendations are built, except QuickBooks/Xero sync. The audit lists that under "Later", only if the bookkeeper needs it after the CSV export.
- **Redesign:** done across the app. No reviewer has scored it 10/10.
- **Reviews:** 25 independent code rounds, and a full design review (26). Each recent round found real bugs, in old code and in the previous round's fixes, so no round has come back clean.
- **Production then:** 8578b32 (PR 164). PRs 165 to 179, and the design changes merged with this file, were not live. The owner said "Not now" to deploying, on 2026-11-29. Don't deploy or ask again unless something new comes up; check what is live before saying so.

| Review | 17 | 18 | 19 | 20 | 21 | 22 | 23 |
|---|---|---|---|---|---|---|---|
| Overall | 8.4 | 8.5 | 8.7 | 7.5 | 8.9 | 7.5 | 8 code, 8.5 design |

The dips are rounds that went into less-reviewed code (20: job lifecycles; 22: storm nights on phones). The scores aren't on one scale. Review 23 by area (code / design): home and schedule 8.5 / 8.5, clients 9 / 8.5, field ops 6.5 / 8, billing 9 / 9, settings 9 / 8.5, client pages 9 / 9. Its bugs are fixed in 179, which has not been reviewed.

Review 24 (PRs 178 to 180; code / design): home and schedule 9 / 9, clients 9 / 9, field ops 6 / 8.5, billing 8.5 / 9, settings 9 / 9, client pages 8.5 / 9. It found three serious money faults around the crew size check; they and its other bugs are fixed in the PR after 180, except the ones listed under "Known and left". That PR is 181.

Review 25 (181, money first): field ops code 8, billing code 6.5. 181 kept only a clearing's base price: sidewalk, cars, ice melt and depth tiers were still read live, so a done visit could be re-priced. Fixed in 182: a done visit keeps everything it was priced with (`Visit.pricedAs`), a late or reopened Done keeps the price agreed when it was done, and a client can only agree to the price shown. 182 has not been reviewed.

Design review 26 (after `aj/design25`; every page at 390 and 1440): home and schedule 8.6, clients and sales 9.0, field ops 8.3, billing and reports 9.0, settings and messaging 9.1, client pages 8.9. Fixed on `aj/design26` (not reviewed): the route planner (times start from where each person is, no stop numbers when people are mixed, street-only rows, stops before the tools on a phone); the phone calendar (month shows a count per day, week is a list); an undo on the crew's "Ask the client and move on"; whole rows tappable in the crew's "All stops"; a main button on a phone invoice; plan pages titled by address.

The crew's checklist (`/stop`) and `/time` pages are dark now too (`aj/crew-night`): one `@scope (.crew-night)` block in `globals.css` re-colours the shared components inside the crew's frame, stopping at the route and at the signature box. Not reviewed.

Left from review 26, done on `aj/w26-tidy` (not reviewed): a cue on report tables that scroll sideways; quote options as separate groups with their own totals; the price book narrowed by category. Client-visible, so waiting on the owner: tip tiles before how to pay on the client invoice; expired-link pages with no "get a new link"; 18px footer links on client pages; the referral link breaking inside ".html".

## Not live yet, and matters most

- 166 to 175: storm pricing and extra days, jobs closed and reopened, deleted repeating visits, double conversions, offline Dones lost.
- 176, 177, 179: the crew's route after midnight, phones seeing each other, double taps, shared phones, undo, the live storm page.
- 178: the crew confirm a driveway's size at the stop.
- 181 and 182 have migrations too (`20261129110000_visit_clear_price`, then `20261129120000_visit_priced_as`, which replaces it): a done visit keeps what it was priced with. **Don't deploy 178 without both.**
- 173 has a migration (`20261129100000_task_request`): it adds a column and fills it in from task titles.

## Waiting on the owner

1. Renewals: one per property, not per client (a client with two driveways renews one and leaves the list). Recommended: yes.
2. Reopening an ended season plan issues and emails every instalment missed. Recommended: drafts instead.
3. Pausing a plan mid-storm leaves its open stop on the route. Recommended: take it off.
4. Client wording: the /book confirmation for a booked one-time shovel, the "clean off N cars" lines, the client page's "On the way" note while crew are en route, the referral link without `https://`.
5. Review 23's client-page design ideas (below). Ask before merging anything clients will notice.
6. A storm's depth raised after a driveway was cleared raises that clearing's tier (review 25). The terms say later snow counts toward the next visit. Recommended: stamp the depth at Done, and make correcting it a separate action.

## Known and left

- Checklists and signatures work with no signal now (`aj/w26-offline`, not reviewed): filled in on the route, queued, sent before the stop's Done. Opening the route for the first time still needs signal.
- The phone app (its own repo, etc-mobile) drops refused updates without a word, and shows the driveway size as a sentence instead of buttons.
- An assessment and its task are two items in the phone app's agenda. The requests list shows the old time for an assessment moved to "any time".
- Fixed on `aj/w26-tidy` (not reviewed): a push by hand leaves out plans with a visit still to do; a custom invoice with no job can be linked to one from its page; the team week's sideways scroll stays inside the grid, with a cue.
- A job waiting on a new driveway price still looks normal on the client's page, with no link to approve it (client-visible, ask first).
- A late Done keeps the old price when the client agreed to the new one, or (`aj/w26-tidy`) when the owner changed the plan's per-push price or extra sidewalk themselves; a change to deep-snow tiers alone isn't kept that way. An owner's size check removes an extra-sidewalk line added by hand when its box isn't ticked.
- Changing the Interac secret: the owner said "Not now".

## Design work: branch `aj/design24`, merged with this file

Review 23 ranked about 30 changes. The owner- and crew-facing ones built (1021 tests and 32 browser tests passing; not independently reviewed): Settings pinned in the sidebar; storm page order, who/when and "Nobody assigned"; "Checklist first" on a blocked Done; job and visit headers; depth tiers; expenses list first; Home alignment; phone filters on the calendar and lists; reports and marketing order; quick replies, checklists and route settings; where the main button sits.

The rest of that list was built on `aj/design25` (1021 tests and 33 browser tests passing; not independently reviewed): the route planner by person, with times and "Navigate" per person; phone time sheets opening on today; the owner's desktop route panel; one Record payment on an invoice; billing run steps once; price book "Reorder"; Messages & branding in sections; the phone client page's order; expenses on a phone, and a refused add keeps what was typed.

Client pages, only with the owner's yes: lead /book with snow; merge the quote's two totals; a full-width Pay button on the hub; "On" twice on hub add-ons; the visit report's title and empty photo state.

## How to work on it

- Rules that held throughout: integer cents; lock order invoice, payments, credits; crew never see prices (a test checks that the route's data has no "price" or "cents"); refused saves keep what was typed (KeepForm, `refused()`, `TransitionError(message, field)`); minimal code, `ponytail:` on deliberate shortcuts; write the failing test first and prove it fails on the old code.
- Money terms live in `public/terms.html`: a bigger price always needs the client's approval before the work. This repo is public: keep client details and legal strategy out of it.
- Local CI in `crm/`, on a throwaway database of its own: `pnpm install --frozen-lockfile`, `prisma generate`, `prisma migrate deploy`, `db:seed`, `typecheck`, `lint`, `vitest run`, `build` (with an unreachable `DATABASE_URL`), `e2e`. Set `OWNER_EMAILS=owner@example.com CRON_DISABLED=1` and any `MEDIA_SIGNING_SECRET`. With Docker stopped, Homebrew Postgres 16 works on another port (`LC_ALL=C` for `initdb` and `pg_ctl`).
- Never chain a merge after a test run in one command: PR 179 was merged while a repeat run was failing. It was a test fault, but it was luck.
- Check free disk before long runs. A full disk crashed the shared Postgres and Docker on 2026-11-29.
- A reviewer reading one checkout and a builder editing it get in each other's way: use a separate worktree, and remove only the ones you made, by exact path. `agent-a6a91803d61a3e3b6` is locked; leave it.
- In browser tests, a Done is sent after about six seconds (the undo time). Wait for the queue to empty before closing the page.

## Next steps

1. Independent review of 182, money first. The design changes were reviewed in round 26; its fixes (`aj/design26`) were not.
2. Fix what it finds. Stop the rounds when one finds no real defects.
3. When the owner says deploy: back up the database, deploy, check health, the migration, and the crew route on a phone.
