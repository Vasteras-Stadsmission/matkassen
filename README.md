# Matkassen

Admin portal for coordinating food parcel handouts: register households, schedule pickups, run handout locations and send multilingual SMS reminders. Operated by Västerås Stadsmission as [matcentralen.com](https://matcentralen.com).

The repository is public so that other organisations doing food parcel handouts can inspect, copy and adapt it. It contains no secrets or personal data; deployment values come from environment variables and GitHub Secrets.

## Features

- **Households and scheduling**: registration, parcel scheduling, location opening hours, parcel limits and statistics
- **SMS**: enrolment, reminder, change, cancellation and "no more parcels" messages via HelloSMS
- **Public parcel page**: a QR code for handout, no login, in 20 languages
- **Staff access**: GitHub sign-in restricted to members of one GitHub organisation; the admin UI is in Swedish and English
- **Operations**: scheduled anonymisation of inactive households (GDPR), encrypted nightly backups and email alerts

## Tech stack

Next.js 16 (App Router, strict TypeScript), PostgreSQL with Drizzle ORM, Mantine and Tailwind CSS, Auth.js (NextAuth v5), `next-intl`, Vitest and Playwright. Deployed with Docker Compose behind Nginx.

## Getting started

You need Docker, the Node.js version in `.nvmrc` and pnpm via corepack. Node 25+ no longer bundles corepack:

```bash
npm uninstall -g pnpm yarn; npm install -g corepack && corepack enable
```

Then:

```bash
pnpm install
cp .env.example .env
```

Fill in `.env` (see below), then start PostgreSQL, apply migrations and serve http://localhost:3000 with:

```bash
pnpm run dev
```

SMS is in test mode by default in development, so no HelloSMS account is needed.

### GitHub integrations

Local sign-in needs only the OAuth App. A deployment needs both:

| Integration                                                                                                          | Used for                                        | Setup                                                                                      | Variables                                                                              |
| -------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| [OAuth App](https://github.com/settings/developers)                                                                  | Signing in and checking organisation membership | Callback URL `http://localhost:3000/api/auth/callback/github` (in production, your domain) | `AUTH_GITHUB_ID`, `AUTH_GITHUB_SECRET`                                                 |
| [GitHub App](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/registering-a-github-app) | Daily sync that deactivates users who have left | Organisation permission _Members: read-only_, installed on the organisation                | `AUTH_GITHUB_APP_ID`, `AUTH_GITHUB_APP_INSTALLATION_ID`, `AUTH_GITHUB_APP_PRIVATE_KEY` |

Also set `GITHUB_ORG` to your organisation and `AUTH_SECRET` to a random value (`openssl rand -base64 32`). Details are in the [auth guide](docs/auth-guide.md).

New users get the `handout_staff` role. Make the first user an admin in the database after they have signed in once; they can then change roles under Settings:

```sql
UPDATE users SET role = 'admin' WHERE github_username = 'your-github-username';
```

## Commands

| Command                       | What it does                                                                   |
| ----------------------------- | ------------------------------------------------------------------------------ |
| `pnpm run dev`                | Next.js on the host, PostgreSQL in Docker (port 5440)                          |
| `pnpm run preview:production` | Nginx, app and database in Docker on http://localhost:8080                     |
| `pnpm test`                   | Unit and integration tests (Vitest)                                            |
| `pnpm run validate`           | Lint, typecheck, format check and auth checks on server actions and API routes |
| `pnpm run format`             | Format with Prettier                                                           |
| `pnpm run db:generate`        | Generate a migration from `app/db/schema.ts`                                   |
| `pnpm run db:migrate`         | Apply migrations                                                               |

Git hooks format staged files on commit and run `validate` and the tests on push.

To fill the local database with test data:

```bash
(set -a; . ./.env && ALLOW_TEST_SEED=1 ENV_NAME=local pnpm run seed:test-data)
```

### End-to-end tests

Playwright tests run locally only, not in CI, and reuse your own login, which needs the admin role. Install the browser once, save your session, then run the tests:

```bash
pnpm exec playwright install chromium
pnpm run test:e2e:auth
pnpm run test:e2e
```

`test:e2e:auth` asks for your session cookie: sign in on http://localhost:3000 and copy the value of `next-auth.session-token.v4` from DevTools → Application → Cookies. See the [testing guide](docs/testing-guide.md).

## Background jobs

The web app runs its own scheduler, so there is no external cron. In production builds it starts on the first request to `/api/health`, which the Docker health check makes shortly after boot. It does not run under `pnpm run dev`.

| Job                                               | Default         | Setting                                                     |
| ------------------------------------------------- | --------------- | ----------------------------------------------------------- |
| Send SMS (reminders go out within 48 h of pickup) | every 5 minutes | `SMS_SEND_INTERVAL`                                         |
| Reconcile SMS delivery status                     | hourly          |                                                             |
| Report SMS delivery problems                      | daily 08:00     | `SMS_REPORT_SCHEDULE`                                       |
| Sync organisation membership                      | daily 03:00     | `ORG_SYNC_SCHEDULE`                                         |
| Anonymise inactive households                     | Sundays 02:00   | `ANONYMIZATION_SCHEDULE`, `ANONYMIZATION_INACTIVE_DURATION` |

## Deployment

A push to `main` builds images and deploys to staging; production follows after manual approval. Migrations run as part of each deploy, so read [deploy-window backward compatibility](docs/database-guide.md#deploy-window-backward-compatibility) before changing the schema.

Production backs up the database every night at 02:00, encrypted with AES-256, keeps 14 days and verifies each backup with a full restore. See the [deployment guide](docs/deployment-guide.md) for setup, alerting and restore.

Staging and production use separate database passwords (`POSTGRES_PASSWORD_STAGING`, `POSTGRES_PASSWORD_PRODUCTION`). Keep `+`, `/` and `=` out of them, since they end up in a connection URL.

A new environment variable goes in `.env.example`, both deploy workflows (`init_deploy.yml`, `continuous_deployment.yml`) and `scripts/write-env.sh`, plus GitHub Secrets if it is sensitive.

### Running it for another organisation

There is no single setting for this: the code and workflows refer to Västerås Stadsmission in several places. After forking, change:

- organisation, domain, brand name and SMS sender (max 11 characters) in `.github/workflows/`, and `GITHUB_ORG` in `deploy.sh` and `update.sh`
- the repository URL in `init_deploy.yml`, and the `ghcr.io/vasteras-stadsmission` images in `continuous_deployment.yml`, `docker-compose.yml`, `docker-compose.backup.yml` and `update.sh`
- the name "Matcentralen" in `messages/`
- your servers' host keys in `.github/ssh_known_hosts`

Then add your own GitHub Secrets and create the two GitHub integrations above with your domain. Production sends live SMS, which needs HelloSMS credentials and a registered delivery callback URL (see `SMS_CALLBACK_SECRET` in `.env.example`); until then set `HELLO_SMS_TEST_MODE` to `true` in the workflows, along with the check in `continuous_deployment.yml` that expects it to be `false` in production.

## Documentation

User manuals (in Swedish): [overview](docs/anvandarguide-sv.md), [handout staff](docs/handout-staff-manual-sv.md), [case workers](docs/case-worker-manual-sv.md), [administrators](docs/admin-manual-sv.md).

For developers:

- [Development guide](docs/dev-guide.md) and [testing guide](docs/testing-guide.md)
- [Business logic](docs/business-logic.md) and [user flows](docs/user-flows.md)
- [Auth](docs/auth-guide.md), [database](docs/database-guide.md) and [i18n](docs/i18n-guide.md)
- [Deployment](docs/deployment-guide.md) and [production logs](docs/production-logs.md)
- [`AGENTS.md`](AGENTS.md): guidance for AI assistants

## License

[MIT](LICENSE)
