# Smart Schedule

Imaging appointment booking and wait list app for MRI and CT. It books each request onto shared resource calendars, matches requests to scanners by attributes, applies P1 to P4 booking policy, and runs the change, cancellation, downtime and backfill workflows. Site clerks, the app, a central intake hub, patients and other systems all book through the same holds and version checks.

> **Synthetic demo only.** Every site, patient and number in this repository is made up. Site names are fictional, patient names are placeholders such as "Robin Placeholder 0123", phone numbers use the 555-01xx range and emails use example.com. Default policy values are placeholders to agree with sites, not sourced figures. Do not enter real patient information: the demo stores data in a local file with no encryption and uses a demo user picker instead of real sign-in.

## Run it on your computer

You need **Node.js 22.13 or later** (the app uses Node's built-in SQLite driver, so there is nothing native to compile) and git.

**macOS or Linux**

```bash
git clone https://github.com/smartson/Smart_Schedule.git
cd Smart_Schedule
./scripts/setup.sh      # checks Node, installs packages, seeds demo data, runs the tests
npm run dev             # API on :3000, web app on http://localhost:5173
```

**Windows (PowerShell)**

```powershell
git clone https://github.com/smartson/Smart_Schedule.git
cd Smart_Schedule
powershell -ExecutionPolicy Bypass -File scripts\setup.ps1
npm run dev
```

Open http://localhost:5173 and pick a demo user. If you don't have Node 22, install it from https://nodejs.org, or with `nvm install 22` (the repo has an `.nvmrc`), or `winget install OpenJS.NodeJS.LTS` on Windows.

| Command | What it does |
|---|---|
| `npm run dev` | API with reload on port 3000 and the web app on port 5173. Open http://localhost:5173 (port 3000 is the API only in this mode) |
| `npm start` | Builds the web app and serves everything on http://localhost:3000 |
| `npm test` | Runs the engine, workflow and API tests (Vitest) |
| `npm run seed` | Seeds the demo database if it is empty (the server also does this on first start) |
| `npm run reset` | Deletes the local database so the next start seeds fresh data |
| `npm run typecheck` | TypeScript check |

Settings live in `.env` (copy `.env.example`). None are secret. `CLOCK=virtual` (the default) gives a demo clock you can move forward with the **+1 hour / +1 day / +1 week** buttons, so holds, offers and backfill waves expire while you watch. `SEED_SMALL=1` seeds a 3-site region instead of 20 sites. Node prints an "SQLite is an experimental feature" warning on start; it is harmless.

## A five-minute demo

1. Pick **Clerk, Lakeside (demo)**. Lakeside (S08) is the congested site. The **Wait list** shows P3 and P4 patients ranked by days left to target, with expected weeks and breach flags.
2. Select a patient, record a **validation call** with 24-hour short notice, then **Match at this site**. Each candidate shows its score parts and the constraints it met. Book one, or **Offer top 3 to patient** and open the **patient view** link to pick a time as the patient (English or French).
3. On **Calendars**, click a booked slot and choose **Cancel, still needed**. The slot goes to **Backfill**: the app holds it and offers it to the next three ranked short-notice patients. Accept one from their request panel; their old slot is backfilled in turn. Press **+1 hour** a few times to watch an unanswered wave expire and the next one go out.
4. Still on **Calendars**, mark **scanner downtime** for an afternoon. Everyone on it is re-matched in priority and rank order; anyone unplaced lands on the **Clerk worklist**.
5. Switch to **Manager, Lakeside** and open **Policy**. Change a value and publish a new version with a future date. Bookings record the policy version they used.
6. Switch to **Hub coordinator**. **Hub view** shows each site's projected P3 and P4 waits and whether the P3 guard is on. **Events and messages** shows the booked, cancelled, rescheduled, completed and breach events the hub receives.

## How it is built

TypeScript throughout. The repository was empty, so the stack is a pragmatic choice that runs anywhere with one runtime:

- **Server**: Node 22, Express, Zod for input validation, SQLite through `node:sqlite` (WAL mode).
- **Web**: React 19 and Vite, Process Fusion brand tokens, Inter.
- **Tests**: Vitest, run against an in-memory database seeded with a small synthetic region.

```
src/server/
  calendar.ts   slots from templates, allocations, holds, versioned commits, idempotency (BR-01 to BR-09)
  matching.ts   hard-constraint filter and scoring of candidate slot sets (BR-20 to BR-26)
  policy.ts     versioned rules per site and modality, with effective dates (BR-30 to BR-36)
  ranking.ts    ranked list, paused days, expected-week projection (FR-11 to FR-23)
  workflows.ts  intake, triage, validation, offers, change, cancel, site cancel, downtime,
                backfill waves, hub return, re-plan, timers (BR-40 to BR-48, FR-30 to FR-75)
  messages.ts   bilingual templates and the message outbox (FR-60 to FR-65, FR-92, FR-97)
  metrics.ts    WTIS-style dashboard figures (FR-80 to FR-85)
  api.ts        REST API with role and site checks; server-sent events stream
  seed.ts       synthetic region: 20 fictional sites, 22 scanners, staff cover, history and lists
src/web/        React screens: wait list, requests, calendars, intake, backfill, worklist,
                dashboard, policy, hub view, events and audit, patient self-service link
tests/          engine, workflow and API tests
docs/design-notes.md   requirement coverage, defaults chosen for open questions, what is not built
```

**No double-booking.** Every booking is a hold followed by a commit that names the slot versions it saw. Writes run in `BEGIN IMMEDIATE` transactions, so SQLite serializes them; a stale version, an expired hold or a commit by someone other than the holder is refused with HTTP 409 and the caller re-reads. A test races 25 parties for one slot and checks exactly one wins.

**Time.** All times are site wall-clock time (America/Toronto by default), which keeps templates such as "07:00 to 23:00 weekdays" free of daylight-saving arithmetic.

See [docs/design-notes.md](docs/design-notes.md) for the requirement map, the defaults chosen for the design's open questions and the list of what is not built yet.

## Branding

The header shows `src/web/public/pf-logo-white.png` when that file exists. The official logo file is not in this repository; copy it there from the brand kit. Without it the header shows the product name only.
