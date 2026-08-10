# Path ownership and change-scope declarations

`repository-policy.json` is the machine-readable source of branch patterns, owned paths, shared composition surfaces, compatibility labels, and migration naming rules.

| Area | Direct ownership |
|---|---|
| Common | `packages/common/**`, `packages/contracts/**`, `database/migrations/common/**` |
| Practice | `packages/practice/**`, `database/migrations/practice/**` |
| Accounting | `packages/accounting/**`, `database/migrations/accounting/**` |
| Mobile | `apps/mobile/**`; no PostgreSQL migration path |
| Repository | tooling, governance docs, scope records, and repository tests only |

`apps/api`, `apps/web`, `openapi/v1`, architecture/contract tests, and shared tooling are composition surfaces. A task touching one requires a `crossTrack` entry with an exact path and reason. Track branches cannot silently change another track's internals.

Each `changes/scopes/*.json` declares task ID, branch, area, owner, base, permitted paths, cross-track reasons, contract/migration/compatibility impact, review, and tests. `pnpm scope:validate` compares the Git base, committed work, staged work, and untracked files against that declaration.

Clean integrated `main` is a valid verification state and needs no task declaration. Any staged, unstaged, or untracked implementation change on `main` fails scope validation with an instruction to create an approved short-lived branch. Scope declarations apply to task branches and cannot authorize direct work on `main`.
