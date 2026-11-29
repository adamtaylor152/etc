# Jobber audit: handover

Written 2026-11-29 for whoever picks this up next. The audit is [Jobber parity depth audit.md](Jobber%20parity%20depth%20audit.md). Check anything marked "then" before relying on it: several sessions merge to and deploy `main`.

## The goal, as given

Build every recommendation in the audit, one merged PR per feature. Then redesign the whole app to a 10/10. Have an independent reviewer check code and designs. Later, from the owner: "don't go crazy"; check other sessions' merged PRs for fit before merging; a storm is 24 hours, so another visit 24 hours after the last clearing is right.

## Where it stands

- **Features:** the audit's recommendations are built, except QuickBooks/Xero sync. The audit lists that under "Later", only if the bookkeeper needs it after the CSV export.
- **Redesign:** done across the app. No reviewer has scored it 10/10.
- **Reviews:** 24 independent rounds. Each recent round found real bugs, in old code and in the previous round's fixes, so no round has come back clean.
- **Production then:** 8578b32 (PR 164). PRs 165 to 179, and the design changes merged with this file, were not live. The owner said "Not now" to deploying, on 2026-11-29. Don't deploy or ask again unless something new comes up; check what is live before saying so.

| Review | 17 | 18 | 19 | 20 | 21 | 22 | 23 |
|---|---|---|---|---|---|---|---|
| Overall | 8.4 | 8.5 | 8.7 | 7.5 | 8.9 | 7.5 | 8 code, 8.5 design |

The dips are rounds that went into less-reviewed code (20: job lifecycles; 22: storm nights on phones). The scores aren't on one scale. Review 23 by area (code / design): home and schedule 8.5 / 8.5, clients 9 / 8.5, field ops 6.5 / 8, billing 9 / 9, settings 9 / 8.5, client pages 9 / 9. Its bugs are fixed in 179, which has not been reviewed.

Review 24 (PRs 178 to 180; code / design): home and schedule 9 / 9, clients 9 / 9, field ops 6 / 8.5, billing 8.5 / 9, settings 9 / 9, client pages 8.5 / 9. It found three serious money faults around the crew size check; they and its other bugs are fixed in the PR after 180, except the ones listed under "Known and left". That PR has not been reviewed.

## Not live yet, and matters most

- 166 to 175: storm pricing and extra days, jobs closed and reopened, deleted repeating visits, double conversions, offline Dones lost.
- 176, 177, 179: the crew's route after midnight, phones seeing each other, double taps, shared phones, undo, the live storm page.
- 178: the crew confirm a driveway's size at the stop.
- The PR after 180 has a migration too (`20261129110000_visit_clear_price`): a clearing keeps the price it was done at. **Don't deploy 178 without it.**
- 173 has a migration (`20261129100000_task_request`): it adds a column and fills it in from task titles.

## Waiting on the owner

1. Renewals: one per property, not per client (a client with two driveways renews one and leaves the list). Recommended: yes.
2. Reopening an ended season plan issues and emails every instalment missed. Recommended: drafts instead.
3. Pausing a plan mid-storm leaves its open stop on the route. Recommended: take it off.
4. Client wording: the /book confirmation for a booked one-time shovel, the "clean off N cars" lines, the client page's "On the way" note while crew are en route, the referral link without `https://`.
5. Review 23's client-page design ideas (below). Ask before merging anything clients will notice.

## Known and left

- Checklists and signatures don't work with no signal.
- The phone app (its own repo, etc-mobile) drops refused updates without a word, and shows the driveway size as a sentence instead of buttons.
- An assessment and its task are two items in the phone app's agenda. The requests list shows the old time for an assessment moved to "any time".
- Adding a push by hand adds a visit to a plan that has one open. The team week scrolls sideways on a phone. A custom invoice with no job can't be matched to one.
- "On my way" sent from an offline phone can reach the client late.
- A job waiting on a new driveway price still looks normal on the client's page, with no link to approve it (client-visible, ask first).
- The expenses form empties when an add is refused. An owner's size check removes an extra-sidewalk line added by hand when its box isn't ticked.
- Changing the Interac secret: the owner said "Not now".

## Design work: branch `aj/design24`, merged with this file

Review 23 ranked about 30 changes. The owner- and crew-facing ones built (1021 tests and 32 browser tests passing; not independently reviewed): Settings pinned in the sidebar; storm page order, who/when and "Nobody assigned"; "Checklist first" on a blocked Done; job and visit headers; depth tiers; expenses list first; Home alignment; phone filters on the calendar and lists; reports and marketing order; quick replies, checklists and route settings; where the main button sits.

Left over from that list, not started: route planner grouped by person (its ETAs run out of order when people are mixed) and a person picker for "Navigate"; phone time sheets opening on today; the owner's desktop route panel; the invoice page's second Record payment; billing run steps shown twice; price book "Reorder"; splitting Messages & branding; the phone client page's order.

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

1. Independent review of the size-check fixes (the PR after 180), money first.
2. Fix what it finds. Stop the rounds when one finds no real defects.
3. When the owner says deploy: back up the database, deploy, check health, the migration, and the crew route on a phone.
