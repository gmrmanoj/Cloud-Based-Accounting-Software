# Forbidden dependency rules

1. `packages/common` must not import `practice` or `accounting`.
2. `packages/practice` and `packages/accounting` must not import one another.
3. `packages/contracts` contains schemas/types only—no domain implementation imports or logic.
4. `apps/web` and `apps/mobile` must not import database drivers, database paths, or domain persistence code.
5. Only `packages/accounting` may declare voucher posting or ledger-effect ownership.

`tests/architecture/boundaries.test.mjs` enforces these rules from source and documentation markers.

