# Day 2 requirement-to-test traceability

| Day 2 requirement | Automated evidence |
|---|---|
| Valid Practice and Accounting task scopes | `tests/repository/policy.test.mjs` |
| Cross-track and undeclared composition changes fail | `tests/repository/policy.test.mjs`; `pnpm scope:validate` |
| No duplicate Common services or non-Accounting posting claim | `validateOwnershipIndicators`; Day 1 architecture tests |
| Unique workspace packages and one Common/contracts source | `pnpm workspace:validate`; repository fixture |
| Migration name, folder, duplicate, ordering, and append-only policy | `pnpm migration:validate`; repository fixture |
| Dirty base, branch reuse, and dirty worktree removal refusal | `tests/repository/worktree.test.mjs` |
| Client Portal and accounting invariants remain intact | existing contract and architecture tests |
| Same baseline can support isolated Practice and Accounting worktrees | documented dry-run in `worktree-runbook.md`; Day 2 acceptance run |

Day 2 has no runtime data/schema, endpoint, UI, user-permission, activity/audit-event, voucher, ledger, opening-balance, inventory, or fair-value behavior change.
