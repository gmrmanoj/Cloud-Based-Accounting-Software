# Cloud Based Accounting Software

Day 1 foundation for the approved integrated platform architecture. It is a TypeScript-first pnpm/Turborepo modular monolith with one Common foundation and two bounded domains: Practice and Accounting.

## Commands

```sh
pnpm format:check
pnpm lint
pnpm typecheck
pnpm test
pnpm openapi:validate
pnpm verify
```

This repository contains contracts and architectural enforcement only. It does not contain production credentials, client data, database connectivity, or accounting posting logic.

See `Day_01_Integrated_Platform_Architecture.md` for the approved baseline and `docs/architecture/` for the implementation records.

