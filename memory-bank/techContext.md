# Tech Context

## Technologies
| Technology | Version | Purpose |
|-----------|---------|---------|
| Node.js | v22 LTS (>=22 required) | Runtime — wrangler 4 requires Node 22+; Node 20 EOL April 2026 |
| pnpm | latest | Package manager (workspaces) |
| TypeScript | ~6.0.2 | Type safety |
| React | ^19.2.7 | UI framework |
| Vite | ^8.1.0 | Build tool / dev server |
| Tailwind CSS | ^4.1.0 | Utility-first CSS (v4 with @tailwindcss/vite plugin) |
| React Router | ^6.30.0 | Client-side routing |
| Zustand | ^5.0.0 | Local UI state management |
| TanStack Query | ^5.80.0 | Server state management |
| Hono.js | ^4.7.0 | Cloudflare Worker web framework |
| Supabase JS | ^2.49.0 | Database client + Auth |
| jose | ^6.0.0 | JWT verification via JWKS |
| Zod | ^3.25.0 | Runtime schema validation |
| date-fns | ^4.1.0 | Date manipulation |
| react-day-picker | ^9.7.0 | Calendar date picker component |
| react-hot-toast | ^2.5.0 | Toast notifications |
| Wrangler | ^4.20.0 | Cloudflare Workers CLI |
| pdf-lib | ^1.17.1 | Server-side PDF generation (pure JS; @react-pdf needs WASM, forbidden in workerd) |
| Vitest | ^3.2.0 | Unit + route-level tests in BOTH workspaces (`pnpm test` / `pnpm --filter api test`) |
| postal-mime | 2.7.6 (exact) | MIME parsing for the Titan inbox sync (runs in workerd and Node) |
| cloudflare:sockets | workerd built-in | TLS socket to imap.titan.email:993 (only in `lib/inbox/titanConnect.ts`) |

## Dependencies
| Service | Purpose | Status |
|---------|---------|--------|
| Supabase | Database + Auth | LIVE: `lgbxxlwsdeuhdgzrjjen` — all migrations applied |
| Cloudflare | Workers hosting | LIVE (verified 2026-07-07): `blinds-nisa-api` (API) + `measure-blinds` (web assets), both on workers.dev |
| Resend.com | Transactional email | Key configured in `.dev.vars` (`RESEND_FROM` orders@blindsnisa.com); verify live delivery |

## Development Setup
```bash
# Install dependencies
pnpm install

# Start frontend dev server
pnpm dev:web    # → http://localhost:5173

# Start API dev server
pnpm dev:api    # → http://localhost:8787

# Start both simultaneously
pnpm dev

# Deploy the API Worker by hand (only when it must go live before a merge — see below)
pnpm run deploy:apps api
```
Cloudflare Workers Builds deploys both apps from `main`; the rules are in `AI_GUIDELINES.md` §12. Never deploy the
web by hand. API build settings (Cloudflare dashboard, `blinds-nisa-api` → Settings → Builds): path `apps/api`,
build `pnpm check && pnpm test`, deploy `npx wrangler deploy`, watch paths `apps/api/*` and `pnpm-lock.yaml`,
preview builds off. Migrations are applied by hand, before the merge. When the API must reach production before the
web, deploy it from the pushed branch BEFORE merging, then merge promptly.
`pnpm run deploy:apps` (`scripts/deploy.mjs`) builds each chosen app if it has a `build` script,
then runs `npx wrangler deploy` in `apps/<name>`. Use `pnpm run`, not bare `pnpm deploy` —
that is pnpm's built-in workspace-deploy command.
Before deploying, the script requires a clean tree that is pushed and not behind `origin/main`, and runs all checks
(`--skip-preflight` bypasses it; the web app must be exactly `origin/main`).

## Automation (`.github/workflows/`)
- `ci.yml`: type check, tests, lint, web build and audit on every PR and on `main`. Uses no secrets.
- `backup.yml`: nightly encrypted database dump to Cloudflare R2. This repo is PUBLIC, so its logs are too:
  never print a secret or upload the dump as an artifact. Restore steps are in `README.md`.
- Accepted audit advisories, both fixed only in a new major: `zod` 3 (memory use on huge arrays; the public routes
  take no arrays and cap bodies at 32 KB) and `react-router` 6 (slow matching of crafted paths and odd redirect
  targets; the app routes only in the user's own browser, and its one stored target is its own `pathname`).
- `oxlint` is held at 1.71: later versions add React rules that flag about ten existing patterns.
- `apps/web/public/_headers` holds the security headers. A new API or Supabase origin must be added to its CSP.

## Environment Variables
### Worker secrets (via `wrangler secret put`)
- `SUPABASE_URL`
- `SUPABASE_SERVICE_ROLE_KEY`
- `RESEND_API_KEY`
- `APP_URL`
- `TITAN_IMAP_USER`, `TITAN_IMAP_PASSWORD` — Titan mailbox login for the inbox sync (every minute
  08:00–22:00 Toronto, every 10 min otherwise; Workers FREE plan, 10 ms CPU per cron run)
  (`TITAN_IMAP_HOST` / `TITAN_IMAP_PORT` are committed `[vars]`); the sync skips while unset
- `TURNSTILE_SECRET` — OPTIONAL bot check for the website lead form (`/intake/lead`). Unset = honeypot +
  fill time + rate limit only; once set, the WordPress embed needs the matching `data-sitekey`

### Frontend (.env)
- `VITE_SUPABASE_URL`
- `VITE_SUPABASE_ANON_KEY`
- `VITE_API_URL`

## Technical Constraints
- Cloudflare Workers: 10ms CPU time limit (free tier), no Node.js APIs
- Supabase free tier: 500MB database, 1GB storage, 50,000 auth users
- Resend free tier: 100 emails/day, 1 domain

- The API needs `nodejs_compat` (`wrangler.toml`): `lib/requestActor.ts` uses `node:async_hooks`.
