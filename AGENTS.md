# Repository guidance

The approved `Day_01_Integrated_Platform_Architecture.md` is authoritative. Preserve it and record boundary changes in an ADR.

- Common must not depend on Practice or Accounting.
- Practice and Accounting may consume Common public contracts only; neither imports the other.
- Web and mobile are API clients and must never connect to PostgreSQL.
- Only Accounting owns voucher posting and ledger effects.
- Client Portal users cannot create, alter, approve, or post accounting entries.
- Keep secrets, credentials, and confidential client data out of the repository.
- Run `pnpm verify` before handoff.

