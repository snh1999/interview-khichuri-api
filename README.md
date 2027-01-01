# interview-khichuri-api

Backend for **Interview Khichuri**, an interview prep and job tracking workspace. You bring your own
AI key, and you can host it yourself.

NestJS 12 · TypeScript · Drizzle ORM · better-auth · Vercel AI SDK · Node >= 22

The beta is live at https://khichuri.notoldbutbald.com. The web client is a separate
repo: [interview-khichuri-web](https://github.com/snh1999/interview-khichuri-web).

## What it does

Everything behind the UI:

- **Jobs:** tracking, status, deadlines, topics, and AI extraction from a pasted job description.
- **Resumes:** CRUD, public share links, PDF text extraction, per-job ATS scoring and standalone
  review.
- **Prep sessions and mock interviews:** AI question generation and a streaming follow-up endpoint
  for live interviews.
- **Notes:** one attachment per note, plus a streaming "learn more" AI explanation.
- **Profile:** the big profile graph (experience, education, projects, skills and so on) that
  resumes and job matching read from.
- **Calendar:** job deadlines and interviews merged with custom events.
- **Prompt library:** saved prompts with likes and per-user defaults.
- **AI keys:** users add their own provider keys. They are encrypted at rest, and only one key per
  provider can be active.

I pay no inference cost, since every AI call uses the caller's own key. There is no shared fallback
key.

## Two run modes

The same codebase runs in two modes, and `IS_APP_MODE` is the only switch.

- **Web mode (default):** Postgres, better-auth and email.
- **App mode (`IS_APP_MODE=true`):** SQLite, no auth tables, no email. This is for the desktop app
  and one-command self-hosting. Neither is shipped yet.

All feature modules are shared. Services inject an abstract `IDatabaseService` and never a driver,
and the same e2e specs run against both databases. The cost is a lowest-common-denominator query
surface (full-text search becomes `LIKE` on SQLite) and two schema folders to keep in sync.

## Getting started

```bash
npm install

# Postgres (podman-compose, swap in `docker compose` if that is what you have)
npm run db:dev:up

# point .env at it, then create the schema
npm run db:push

# seed lookup data (roles, categories, topics)
# not an npm script, and tsx is not a dependency, so npx fetches it
npx tsx scripts/seed.ts

npm run start:dev
```

The API runs on `PORT` (default 3000). Routes live under `/api/v1`, and better-auth is at
`/api/auth`.

`DATABASE_URL` is a `postgresql://` URL in web mode and a `file://` URL in app mode.

## Environment variables

Everything is validated at boot (`src/config/utils/env.schema.ts`), so a bad value fails right away
instead of at the first request.

**Both modes:** `NODE_ENV`, `DATABASE_URL`, `FRONTEND_URL` (used for CORS and as the passkey `rpID`
host).

**Web mode adds:**

- `BETTER_AUTH_SECRET`
- Google, GitHub and GitLab OAuth client id and secret
- `RESEND_API_KEY`, `RESEND_FROM_EMAIL`
- `R2_BUCKET_NAME`, `R2_ENDPOINT`, `R2_ACCESS_KEY`, `R2_SECRET_KEY`
- `ENCRYPTION_KEY` (64 hex chars, the AES-256-GCM key)

The schema checks exact lengths for provider secrets, so a real secret with a different length will
fail. If you swap providers, change the schema. `.env.test.web` has placeholders of the right shape.

Not validated: `IS_APP_MODE`, `PORT`, `R2_REGION` (defaults to `auto`).

## Database

Schemas are written by hand under `src/database/{postgres,sqlite}/schemas/`. Only the migrations are
generated.

```bash
npm run db:generate   # migration from schema changes
npm run db:migrate    # apply migrations
npm run db:push       # push schema, no migration file
npm run db:studio
npm run db:dev:reset  # wipe the dev DB and push again
```

`dbClear()` refuses to run outside `development`, `test` and `local`.

`scripts/ci-build-check.sh` builds the production bundle in a throwaway container. I use it to catch
dev dependencies leaking into production before a deploy.

## Auth

better-auth is mounted at `/api/auth`, outside the `/api/v1` prefix. A global guard protects
everything, and `@AllowAnonymous()` opts a route out.

Plugins: admin, passkeys, TOTP 2FA with backup codes, last login method, and Have I Been Pwned
checks. Sign-in is email and password (with verification) or Google, GitHub and GitLab.

Things that only broke in production:

- The passkey `rpID` comes from the **frontend** hostname, not the API host, because the credential
  is created on the frontend origin.
- Production cookies are `SameSite=None; Secure`, since the frontend and API are on different sites.

Sign-up rejects disposable email domains and domains with no MX record. Global throttling is 60
requests per 60 seconds, and better-auth tightens sign-in to 5 and sign-up to 3 per 10 minutes.

## AI

`GenAiService` is the only place that talks to a model. It resolves the user's key per request.

Seven providers are configured (Google, OpenAI, Groq, OpenRouter, Mistral, GitHub Models, Cerebras).
All but Google go through the OpenAI-compatible SDK. Base URLs and default models are in
`src/gen-ai/gen-ai.constants.ts`.

Keys are encrypted with AES-256-GCM, and a partial unique index (`idx_active_api_key`) enforces one
active key per provider per user. Saving a key makes a real call to the provider to verify it (
skipped in tests).

Two things that bit me:

- Gemini rejects several JSON-schema keywords (`minLength`, `pattern`, `format`,
  `additionalProperties: false` and others). `src/gen-ai/gemini-schema.ts` strips them, and a failed
  call retries once with a simpler prompt. A new Zod schema may need its keywords added there.
- The TTS cache is shared across users, so `synthesizeSpeech` checks for an active key **before**
  serving a cache hit.

System prompts are constants owned by the app. User-written prompts from the library are not wired
into AI calls yet. They need more security work (prompt injection) first.

## Uploads and email

Uploads go to Cloudflare R2 through `@aws-sdk/client-s3`: PDF, JPG and PNG, 5 MB max, held in
memory. Resume PDFs are read back and parsed with `unpdf`.

Email goes through Resend, with three templates (verification, password reset, delete account). Only
better-auth calls it, and e2e tests mock it.

## Testing

Vitest, with unit specs beside the code and e2e specs in `test/`.

```bash
npm run test:unit     # watch mode
npm run test:e2e      # both databases
npm run test:e2e:web  # Postgres only (port 5433)
npm run test:e2e:app  # SQLite only
npm run test:cov
```

The e2e specs are the same for both modes and differ only in which `.env.test.*` file loads. Auth is
faked by seeding user, account and session rows and signing a session cookie. The email service and
uploads are mocked, and the throttler limit is raised so rate limiting never fails a test.

## Good to know

- Every JSON response is wrapped as `{ statusCode, message, data }`. The two SSE endpoints (
  `interviews/:id/follow-ups/stream` and `notes/learn-more/stream`) skip it with `@SkipEnvelope()`.
- `bodyParser` is off globally, since better-auth installs its own.
- CORS allows only `FRONTEND_URL`. In `local` and `development` it also allows localhost on any
  port.
- Input is validated with Zod through a global pipe. There is no Swagger or OpenAPI setup, and the
  endpoints are typed with Zod DTOs instead (`src/config/utils/zod-dto.ts`).
- `start:prod` runs `node dist/src/main`. The build output has a `src/` folder inside it.

## Layout

```
src/
  better-auth/   auth module and sign-up guards
  gen-ai/        AI service, providers, API keys, prompt library
  database/      abstract service + postgres/ and sqlite/ (schemas, migrations)
  config/        env schema, CORS, pipes, interceptors
  calendar/ company/ jobs/ lookups/ notes/ prep-session/
  profile/ resume/ utilities/ email/ health/
scripts/         seed and the production build check
test/            e2e specs, fixtures, helpers
```

Import aliases: `@/*` is the repo root, `@/src/*` is `src/*`.

## License

Private, all rights reserved.
