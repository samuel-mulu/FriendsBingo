# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

NestJS backend for Friends Bingo — the single source of truth for games, wallet, payments, realtime, and the Telegram bot. Clients: Flutter app (`../friends-bingo-mobile`), Telegram Mini App (`../bingo-game-tg-bot`), admin dashboard (`../friends_bingo_dashboard`). See `../CLAUDE.md` for the cross-client contracts.

## Commands

```bash
npm run start:dev                 # watch mode (PORT from .env; 4000 locally)
npm run build                     # nest build -> dist/
npm run lint                      # eslint --fix
npm test                          # jest; specs are co-located as src/**/*.spec.ts
npx jest src/games/chain-round.util.spec.ts      # single spec file
npx jest -t "name of test"                       # single test by name
npx prisma generate               # after schema changes
npm run migrate:deploy            # apply migrations (prisma migrate deploy) — ask before running
npm run telegram:setup -- --info  # inspect bot; `-- --webhook https://<host>/telegram/webhook` to register
```

Seeds run from **compiled** output, so `npm run build` first: `seed:game-rules`, `seed:timing`, `seed:cartelas`, `seed:admins`, `seed:production`. `seed:wipe-production-data` is destructive. Operational scripts (`repair:*`, `test:load:*`) run via ts-node from `scripts/`.

Local infra: `docker-compose.yml` (Postgres + API), `docker-compose.redis-dev.yml` (Redis for the Socket.IO adapter). Deploy: `render.yaml` / `Dockerfile`.

## Database / Prisma

- Schema: `prisma/schema.prisma`; config in `prisma.config.ts` (migrations use `DIRECT_URL`, or derive it from `DATABASE_URL` by stripping `-pooler` — Neon/PgBouncer setup).
- Migrations: `prisma/migrations/<YYYYMMDDHHMMSS>_<snake_case_name>/migration.sql`. Every schema change needs a migration in the same commit (`npx prisma migrate dev --create-only --name <name>`, then review the SQL). Do not use `db:push` for real changes.
- Concurrency is handled with explicit row locks inside interactive transactions: `lockGameSessionRow` / `lockGameSlotRow` (`src/games/game-row-lock.ts`, `SELECT … FOR UPDATE`) plus `game-transition-lock.ts`. Registration, claims, and status transitions must take the session/slot lock before reading state they will mutate.

## Architecture

Modular monolith; each folder in `src/` is a Nest module. The ones that need cross-file understanding:

- **`games/` + `game-engine/`** — the heart. `GameSlot` is a queue entry (ordered by `sortOrder`); `GameSession` is one play of a slot. `game-engine.service.ts` performs status transitions validated by `games/game-status.rules.ts`. Supporting services: `game-queue.service.ts` (slot ordering, `assignSortOrderOnCreate`), `post-game-registration-opener.service.ts` (opens the next READY registration), `game-auto-start-scheduler.service.ts`, `auto-call.service.ts` (ball calling), `game-lifecycle.service.ts` (cancel etc.), `big-game-round.service.ts` / `big-game-ticket.service.ts`, `chain-round.service.ts`, `operations-cache.service.ts` and `registration-state-cache.service.ts` (caches behind `GET /games/operations/current` — invalidate them when changing state), and repair/invariant services (`game-operation-invariants`, `game-operation-repair`, `auto-ready-countdown-repair`).
- **Queue invariant** (`.cursor/skills/logic/SKILL.md`): NORMAL, BONUS and BIG_GOTD share one queue ordered by `sortOrder`; at most one standard-queue AUTO `READY` session exists at a time (the queue head); BONUS/BIG_GOTD slots are created with `removeAfterFinish: true`; a due BIG_GAME takes priority over the queue. Don't change payment/registration accounting or BIG_GAME scheduling when touching queue order.
- **`bingo-claims/` + `game-rules/`** — claims validated against pattern evaluators; the first valid claim on an automatic rule moves `PLAYING → WINNER_WINDOW` (optimistic `updateMany`; losers of the race join the existing window). Prizes are paid only in winner-window finalization (split to the cent, `prizeFinalizedAt` set first as an idempotency lock). Full flow: `docs/WINNER_WINDOW_FLOW.md`.
- **`game-timing-config/`** — DB-backed timing (countdowns, call interval, winner window seconds, grace) with defaults in `game-timing-config.defaults.ts`.
- **`realtime/`** — `realtime.gateway.ts` on namespace `/realtime` (JWT optional; guests get a public games room; `game:join` / `game:leave` session rooms). Emit through `RealtimeService`; `session-cartelas-updated-batcher.ts` batches cartela updates. Redis adapter is enabled by `SOCKET_IO_REDIS_ENABLED` (see `docs/SOCKET_IO_REDIS.md`).
- **`wallet/`, `deposits/`, `withdrawals/`, `deposit-approval-config/`, `verify-et/`** — ledger-based wallet (`WalletTransaction`), deposit receipt verification via Verify.et with manual-approval PIN and circuit breaker fallbacks.
- **`auth/`** — phone + SMS OTP (GeezSMS via `sms/`), JWT access + rotating refresh tokens, multi-device sessions, Telegram Login / Mini App `initData` verification (`telegram-auth.service.ts`).
- **`telegram/`** — grammY bot: webhook controller (`POST /telegram/webhook`, verified by `TELEGRAM_WEBHOOK_SECRET`) or long polling (`TELEGRAM_BOT_POLLING=true`), commands/keyboards that launch the Mini App, and `telegram-notifier.service.ts` for outbound player alerts. ADR: `docs/adr/0001-backend-owns-telegram-bot-webhook.md`.
- **`common/`** — global `SuccessResponseInterceptor` (envelope), `http-exception.filter.ts`, rate limiting, audit log service. Global wiring lives in `app.setup.ts` (shared by `main.ts` and tests).
- **`admin/`** — admin-only endpoints (slots, economy, payouts, broadcasts, reports).

Env is validated at boot by Joi (`src/config/env.validation.ts`); add new variables there and to `.env.example`.

## Reference docs

`GLOSSARY.md` (Telegram terms), `docs/game-operations-lifecycle.md`, `docs/WINNER_WINDOW_FLOW.md`, `docs/observability.md`, `docs/production-diagnostics-runbook.md`. `FOLDER_STRUCTURE.md` is useful but lists outdated dependency versions (Prisma is v7, Redis client is `redis`, not ioredis).
