# Repository guidance

The approved `Day_01_Integrated_Platform_Architecture.md` is authoritative. Preserve it and record boundary changes in an ADR.

- Common must not depend on Practice or Accounting.
- Practice and Accounting may consume Common public contracts only; neither imports the other.
- Web and mobile are API clients and must never connect to PostgreSQL.
- Only Accounting owns voucher posting and ledger effects.
- Client Portal users cannot create, alter, approve, or post accounting entries.
- Work only on a short-lived branch from verified `main`; `main` is the control/integration checkout.
- Read `repository-policy.json` and create a matching `changes/scopes/*.json` declaration before changing files on a task branch.
- Common/contracts/Common migrations integrate through `feature/common/*` before dependent Practice, Accounting, or Mobile work continues.
- Respect owned paths and use an explicit cross-track declaration for API, web, OpenAPI, shared test, or other composition changes.
- Use `pnpm repository:policy` and `scripts/worktree.mjs` before handoff or worktree cleanup.
- Keep secrets, credentials, and confidential client data out of the repository.
- Run `pnpm verify` before handoff.
