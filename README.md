# Cloud Based Accounting Software

Day 1 foundation for the approved integrated platform architecture. It is a TypeScript-first pnpm/Turborepo modular monolith with one Common foundation and two bounded domains: Practice and Accounting.

## Commands

```sh
pnpm format:check
pnpm lint
pnpm typecheck
pnpm test
pnpm openapi:validate
pnpm repository:policy
pnpm verify
```

## Local Docker development

Docker Desktop is the only external local prerequisite. A running Docker Engine with Docker Compose support is required for the complete `pnpm verify` command because it includes live isolated Compose integration tests. Docker-backed suites run serially inside the complete test gate to reduce local and CI Docker contention; serialization does not make subprocesses infallible. Each suite uses bounded commands and exact-project cleanup. Docker Desktop satisfies this requirement for local development; CI running the complete gate must provide Docker Engine, Docker Compose, and working Docker networking. The first run may download the pinned images.

```sh
docker compose up --build --wait
```

The API responds at `http://localhost:3000`; PostgreSQL is bound to `127.0.0.1:5432`; MinIO is bound to `127.0.0.1:9000` with its local console at `http://localhost:9001`.

Optional local configuration starts from `.env.example`; copy it to `.env` only to replace the clearly labelled development-only values. Never reuse those values in production. `.env` files are ignored by Git.

```sh
docker compose ps
docker compose logs --follow api
docker compose down
pnpm local:stack:test
```

Normal `docker compose down` preserves the named PostgreSQL and MinIO volumes. `pnpm local:stack:test` starts an isolated, dynamically port-mapped test project and removes only that test project's containers, network, and volumes after success, assertion failure, timeout, `SIGINT`, or `SIGTERM`. The requirement is deliberate: Day 3 verifies real PostgreSQL, MinIO, bootstrap, and readiness behavior. No destructive reset command is provided. The API liveness endpoint is `GET /api/v1/health/live`; readiness is `GET /api/v1/health/ready` and returns `503` when PostgreSQL or the configured MinIO bucket is unavailable. Production hosting, Nepal hosting, NAS integration, business migrations, authentication, and domain features are outside this local-development foundation.

## Common database migrations

Common, Practice, and Accounting use explicit versioned SQL migrations in their owned `database/migrations` folders. Migrations never run during API startup. After the local PostgreSQL service is healthy, run them explicitly with a server-only `DATABASE_URL`:

```sh
pnpm db:migrate
pnpm db:test
```

`pnpm db:test` uses a uniquely named isolated Compose project, Docker-assigned localhost port, and disposable PostgreSQL volume. It verifies clean bootstrap, no-op replay, checksums, forward fixes, tenant-safe constraints, audit immutability, and `SIGINT`/`SIGTERM` cleanup. On an interrupt, the internally bounded cleanup sequence is allowed to complete both exact-project Compose attempts, label-scoped fallback when needed, and final absence verification before the conventional interrupted exit. Protective handlers remain installed while cleanup runs, so repeated same-type or mixed `SIGINT`/`SIGTERM` signals reuse the first signal's cleanup operation and cannot preempt it; the first signal determines the final interrupted status. `SIGKILL` cannot be handled. The test never removes the ordinary `cloud-accounting-local_postgres_data` or `cloud-accounting-local_minio_data` volumes.

Day 4 composite keys prevent invalid cross-tenant references; they do not replace server authorization filters or provide complete runtime row-access isolation. PostgreSQL RLS and separated production migration/runtime roles remain deferred. The current local database role owns the tables and can bypass append-only triggers if used with owner privileges.

This repository contains the local Common database foundation and explicit migration tooling, but no production credentials, real client data, or accounting posting logic.

See `Day_01_Integrated_Platform_Architecture.md` for the approved baseline and `docs/architecture/` for the implementation records.

Repository branch, worktree, change-scope, compatibility, and migration governance are documented in `docs/repository-governance/`.
