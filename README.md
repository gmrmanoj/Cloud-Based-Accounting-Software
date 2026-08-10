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

Docker Desktop is the only external local prerequisite. A running Docker Engine with Docker Compose support is required for the complete `pnpm verify` command because it includes the live isolated Compose integration test. Docker Desktop satisfies this requirement for local development; CI running the complete gate must provide Docker Engine, Docker Compose, and working Docker networking. The first run may download the pinned images.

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

This repository contains contracts and architectural enforcement only. It does not contain production credentials, client data, database connectivity, or accounting posting logic.

See `Day_01_Integrated_Platform_Architecture.md` for the approved baseline and `docs/architecture/` for the implementation records.

Repository branch, worktree, change-scope, compatibility, and migration governance are documented in `docs/repository-governance/`.
