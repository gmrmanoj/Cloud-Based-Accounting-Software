# Migration concurrency policy

Migrations are static, append-only governance artifacts today; no runtime migration or business table is introduced.

- Use `database/migrations/common`, `practice`, or `accounting` only. Mobile owns no PostgreSQL migration folder.
- Name files `YYYYMMDDTHHMMSSZ_domain_description.sql`, for example `20260810T041500Z_accounting_opening-balance-batch.sql`.
- Identifiers are UTC-sortable, globally unique, and ordered deterministically by path.
- A merged migration is immutable. Fix it with a forward migration; destructive/incompatible work requires approval, ADR, backup/rollback plan, and compatibility treatment.
- Common migrations integrate before domain work depending on them. Practice and Accounting do not create each other's tables or duplicate Common masters.

Run `pnpm migration:validate -- --base main`. The validator rejects folder/domain mismatch, malformed/duplicate IDs, and modifications/deletions of migrations relative to its supplied Git base.
