# Blinds Nisa Field Estimator

A field-facing web app for custom blinds consultants: create estimates with live
pricing at the customer's home, email branded PDFs, and let customers confirm
online. React + Vite frontend, Hono Cloudflare Worker API, Supabase (Postgres +
Auth + Storage), Resend for email.

## Prerequisites

Node.js ≥ 22 and pnpm 9 (pinned via `packageManager`; `npm i -g pnpm@9.15.9`).

## Development

```bash
pnpm install
pnpm dev          # web on :5173 + API on :8787
pnpm dev:web      # frontend only
pnpm dev:api      # Worker only
```

## Tests & checks

```bash
pnpm test                  # every test in both apps
pnpm --filter web test     # web only: pure logic (pricing, totals, page rules)
pnpm --filter api test     # api only (pricing/totals/orderNumber, PDF render,
                           # email escaping, route-level integration suites)
pnpm check                 # TypeScript across both workspaces
pnpm build                 # production frontend build
node scripts/e2e.mjs       # LIVE end-to-end test against your dev servers +
                           # real Supabase (creates and fully cleans up a
                           # throwaway user/customer/estimates). Run with
                           # `pnpm dev:api` up.
```

## Environment variables

### Worker — `apps/api/.dev.vars` locally, `wrangler secret put <NAME>` in production

| Variable | Purpose |
|---|---|
| `SUPABASE_URL` | Supabase project URL |
| `SUPABASE_SERVICE_ROLE_KEY` | Service role key (server-side only — never ships to the frontend) |
| `RESEND_API_KEY` | Resend API key for estimate + notification emails |
| `RESEND_FROM` | Optional verified sender, e.g. `Blinds Nisa <estimates@yourdomain.com>` |
| `APP_URL` | Frontend origin used in customer links, e.g. `https://app.pages.dev` |

### Frontend — `apps/web/.env` (all `VITE_*` values are public by design)

| Variable | Purpose |
|---|---|
| `VITE_SUPABASE_URL` | Supabase project URL |
| `VITE_SUPABASE_ANON_KEY` | Public anon key (auth only; RLS grants it no data) |
| `VITE_API_URL` | Worker URL, `http://localhost:8787` in dev |

## Database

Migrations live in `supabase/migrations/` (already applied to the live
project); `supabase/seed.sql` holds idempotent dev seed data. All money columns
are `NUMERIC(10,2)`; every table has RLS enabled with no client-role policy
(`anon` and `authenticated` hold no table privileges) — the Worker (service
role) is the sole data path. `/api/*` also requires the caller to be listed in
`public.profiles` (the staff allow-list), and the public estimate view is
served exclusively through `/public/estimate/:token`.

## Backups

A GitHub Actions workflow (`.github/workflows/backup.yml`) dumps the database every
night, encrypts it with `age` and stores it in the private Cloudflare R2 bucket
`blinds-nisa-backups`. Only the owner's private key can decrypt a backup; without that
key file the backups are useless, so keep a copy of it away from the laptop. To open one:

    age --decrypt --identity <key file> blinds-nisa-<date>.sql.gz.age | gunzip > restored.sql
    psql "<target database URI>" -f restored.sql

`restored.sql` is the whole customer database in plain text: delete it when done.
Rehearse a restore into a throwaway Supabase project every few months. Its built-in
`auth` and `storage` tables already exist there, so expect "already exists" messages.
The logo image itself is not in the dump. Check the Actions tab now and then: a red run
means that night has no backup.

## Deployment

Cloudflare Workers Builds deploys both apps when `main` changes, so merging a pull request
is a production deploy.

| App | Worker | Deploys when `main` changes | Build |
|---|---|---|---|
| `apps/web` | `measure-blinds` | on a new commit | production build with the `VITE_*` values from its Cloudflare build settings |
| `apps/api` | `blinds-nisa-api` | under `apps/api/`, or `pnpm-lock.yaml` | `pnpm check && pnpm test`, then `npx wrangler deploy` |

If the API's type check or tests fail, nothing is deployed and the previous version stays live.

- **Database migrations are not automatic.** Apply a new file in `supabase/migrations` before
  merging the code that needs it.
- **The two builds finish in any order.** When the web needs a new API, deploy the API first:
  either merge it in its own pull request, or run `pnpm run deploy:apps api` from the pushed
  branch and merge soon after.
- **Manual API deploy:** `pnpm run deploy:apps api` first checks that the working tree is clean,
  contains the latest `origin/main` and is pushed, then runs the type check, both test suites
  and the web linter. `--skip-preflight` bypasses this for emergencies. Never deploy the web by hand.
- **Secrets** live on the API Worker (`wrangler secret put`) and are kept across deploys; the full
  list is in `apps/api/wrangler.toml`, along with the cron triggers.
- **CORS:** the API accepts the live web Worker and localhost. Add a custom domain through
  `ALLOWED_ORIGINS`.
- In Supabase, keep public sign-ups disabled (Authentication → Sign In / Up).

## Project conventions

See `AI_GUIDELINES.md` (SRP per file, doc comments, SPDX headers) and the
`memory-bank/` + `knowledge/history/` folders for architecture decisions and
change history.
