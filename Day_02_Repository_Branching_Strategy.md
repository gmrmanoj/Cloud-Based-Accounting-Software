# Day 2 / Week 1 — Repository and Branch/Worktree Strategy

**Project:** Cloud Based Accounting Software
**Workstream:** Shared Foundation
**Baseline:** Architecture Baseline v1, commit `c281cc0`
**Status:** Proposed for owner approval and bounded implementation
**Date:** 2026-08-09 (implementation planned from 2026-08-10)

## 1. Outcome

The platform remains one TypeScript/pnpm/Turborepo monorepo and one integrated product. Practice, Accounting, and Mobile work may proceed concurrently in isolated feature branches and worktrees, but all work builds against the same Common packages, contracts, database migration system, and verification commands.

This task adds repository governance and automated change-scope controls. It does not create another application, implement business features, select an ORM/framework, or alter approved accounting behavior.

### Controlling deliverable and evidence

| Requirement | Required evidence before acceptance |
|---|---|
| Repository supports parallel work without two applications | One Git root, one workspace/lockfile, one Common/contracts source, and successful verification in separate Practice and Accounting worktrees created from the same `main` commit |
| Both tracks build from the same repo | The exact same root build/type-check/test/OpenAPI commands pass in both worktrees; neither worktree contains a copied application or copied Common package |
| Branch rules prevent unmanaged cross-track changes | Automated fixtures prove allowed track-only changes pass and an undeclared Practice-to-Accounting or Accounting-to-Practice path change fails with a clear error |

Documentation alone does not satisfy Day 2. The scripts, automated tests, and clean dry-run worktrees must provide the evidence above.

## 2. Owner decisions required today

The owner should approve or amend only the following within the three-hour limit:

1. **Branch model:** short-lived feature branches from `main`, rather than permanent track branches. Recommended: approve.
2. **Integration authority:** only reviewed, verified work may be merged to `main`; `main` must remain buildable. Recommended: approve.
3. **Common-change rule:** shared packages, shared API contracts, and Common migrations are changed in a `feature/common/*` branch and integrated before dependent track work. Recommended: approve.
4. **Cross-track exception:** a feature branch may touch another track only through a declared cross-track change manifest and explicit owner/architect approval. Recommended: approve.
5. **History policy:** use squash merge for ordinary feature branches; preserve migration history and never rewrite a merged migration. Recommended: approve.
6. **Remote/CI:** no remote exists today. Implement local checks now and keep CI/provider-specific protection as a documented future gate. Recommended: approve.
7. **Worktree retention:** use one worktree per active bounded task; remove it only after its commits are integrated or safely retained. Recommended: approve.
8. **Initial concurrent tracks:** authorize Practice and Accounting worktrees first; Mobile starts only after its scheduled shared-foundation gate. Recommended: approve.

The owner only needs to provide:

- Approval or changes to the eight items above.
- The preferred short task identifier when each feature starts, for example `client-task-list` or `voucher-draft`.
- Confirmation before any future remote repository is created or any code is pushed.

The owner does not need to choose GitHub/GitLab, hosting, ORM, backend framework, mobile framework, UI design, or final deployment workflow today.

### Suggested owner-time allocation

- 30 minutes: approve the eight decisions.
- 30 minutes: review branch names and permitted path ownership.
- 30 minutes: review Common-change and migration rules.
- 60–75 minutes: allow Codex to implement and run verification.
- 15–30 minutes: inspect the diff and completion report.
- Remaining time: request correction of failed checks only.

## 3. Repository remains one platform

The existing root structure remains authoritative:

| Area | Purpose | Data ownership |
|---|---|---|
| `apps/web` | Integrated staff and client web channel | None; consumes APIs/contracts |
| `apps/api` | Composition root for the modular-monolith API | None beyond composition/infrastructure |
| `apps/mobile` | Android/mobile capture channel | None; consumes APIs/contracts |
| `packages/common` | Shared identity, organization/client, staff, permissions, branch/FY, documents, notifications, audit/activity, search/dashboard and workflow primitives | Common |
| `packages/practice` | Engagement, service, assignment, task, deadline and timesheet behavior | Practice |
| `packages/accounting` | Books, vouchers, approvals/posting, ledgers, periods, inventory and accounting validation | Accounting |
| `packages/contracts` | Versioned transport/event schemas without business implementation | Contract definitions only |
| `packages/config` | Shared build, lint, TypeScript and test configuration | Tooling only |
| `database/migrations/common` | Common-owned append-only migrations | Common |
| `database/migrations/practice` | Practice-owned append-only migrations | Practice |
| `database/migrations/accounting` | Accounting-owned append-only migrations | Accounting |
| `openapi/v1` | Integrated versioned HTTP contract | Contract definitions only |
| `docs/architecture` | ADRs, ownership, gates and traceability | Documentation |

No track may create a second auth, organization, user/staff, client, branch/FY, document, notification, audit, search, dashboard, or mobile backend service.

## 4. Branch model

### 4.1 Permanent branch

- `main`: the only permanent integration branch.
- It must be clean, verified, and buildable before a new task branch is cut.
- Direct feature work on `main` is prohibited.
- No force push or history rewriting is allowed after sharing or integration.

### 4.2 Short-lived branch prefixes

| Prefix | Permitted primary ownership |
|---|---|
| `feature/common/<task-id>` | Common, contracts, integrated API composition, shared tooling and Common migrations |
| `feature/practice/<task-id>` | Practice package and Practice-owned migration/API/UI adapters |
| `feature/accounting/<task-id>` | Accounting package and Accounting-owned migration/API/UI adapters |
| `feature/mobile/<task-id>` | Mobile client code and mobile-only adapters; never backend masters |
| `fix/<area>/<task-id>` | Narrow defect correction with the same ownership rules as its area |
| `docs/<task-id>` | Documentation-only work |
| `chore/repository/<task-id>` | Repository/tooling governance only |

Use lower-case kebab-case task identifiers. Examples:

- `feature/practice/task-list-contract`
- `feature/accounting/voucher-draft-contract`
- `feature/common/document-link-v2`
- `feature/mobile/offline-capture-envelope`

No long-lived `practice`, `accounting`, or `mobile` integration branch is created at this stage.

### 4.3 Branch lifecycle

1. Start from a clean, verified `main`.
2. Create one task branch in one worktree.
3. Record the task's declared ownership/scope.
4. Make only bounded changes allowed by that scope.
5. Synchronize from `main` before final verification.
6. Run full `pnpm verify` plus change-scope and migration checks.
7. Review the diff against `main`.
8. Commit using a conventional, descriptive message.
9. Integrate only after all gates pass; squash ordinary feature commits unless preserving meaningful migration commits is required.
10. Remove the worktree only after integration or explicit safe retention.

## 5. Worktree strategy

### 5.1 Local layout

The current local checkout remains the control/integration checkout on `main`. Active worktrees should be siblings outside the repository root, for example:

```text
Cloud-Based-Accounting-Software/          main control checkout
Cloud-Based-Accounting-Software-wt/
  practice-task-list/                     feature/practice/task-list
  accounting-voucher-draft/               feature/accounting/voucher-draft
  mobile-capture/                         feature/mobile/mobile-capture
```

The exact parent directory may differ when Codex manages worktrees. Each branch may be checked out in only one worktree at a time.

### 5.2 Worktree safety rules

- Never run two agents against the same worktree concurrently.
- Never check out `main` in more than the control checkout.
- Never place one worktree inside another worktree or inside the repository.
- Each worktree installs dependencies from the same lockfile; pnpm may reuse its global content-addressed store.
- Each worktree runs the same root verification commands.
- Ignored secrets are not copied automatically by repository scripts.
- Do not add secrets to `.worktreeinclude`. If local environment copying is later needed, approve exact non-production files separately.
- Before removal, verify that the worktree is clean or that every intended change is committed and recoverable.

Codex-managed worktrees may initially use detached `HEAD`; create the correctly named branch in that worktree before retaining or committing feature work.

## 6. Change ownership and unmanaged cross-track prevention

### 6.1 Default path ownership

| Branch area | Allowed direct changes |
|---|---|
| Common | `packages/common`, `packages/contracts`, `database/migrations/common`, shared portions of `openapi/v1`, approved composition/tooling/docs/tests |
| Practice | `packages/practice`, `database/migrations/practice`, Practice-owned API/UI adapter paths, Practice tests/docs |
| Accounting | `packages/accounting`, `database/migrations/accounting`, Accounting-owned API/UI adapter paths, Accounting tests/docs |
| Mobile | `apps/mobile`, mobile-specific tests/docs and allowed contract consumers |
| Repository | root tooling, scripts, hooks, repository governance docs/tests; no business behavior |

Because `apps/api`, `apps/web`, `openapi/v1`, and some tests are composition surfaces, a domain branch may change only its explicitly designated domain adapter/spec fragments. If the present skeleton does not yet split these by ownership, Day 2 may create non-functional ownership subdirectories or manifests, but it must not redesign the API or UI.

### 6.2 Cross-track change manifest

A branch that needs files outside its default ownership must contain a machine-readable change declaration. The implementation may select JSON or YAML based on existing dependencies, but it must minimally record:

- task identifier;
- branch area and accountable owner;
- base commit;
- permitted path groups;
- reason for every cross-track path;
- Common/API/event/migration compatibility impact;
- required reviewers/approvals;
- tests required;
- expiry or completion state.

The scope checker fails when a changed path is not allowed by the branch prefix and declaration. Documentation spelling corrections may use a narrowly defined exception; business code may not.

### 6.3 Common-first rule

If Practice or Accounting requires a Common contract change:

1. Stop domain implementation at the existing contract boundary.
2. Create `feature/common/<task-id>` from current `main`.
3. Update Common/contracts/migrations, compatibility notes and tests.
4. Integrate the verified Common change to `main`.
5. Synchronize the Practice/Accounting branch from updated `main`.
6. Continue using the integrated Common version.

A domain branch must not carry a private fork or copied version of Common code.

### 6.4 Legitimate atomic cross-domain changes

When one requirement cannot be safely divided (for example, a versioned Common document-link contract plus consumers), use one explicitly approved integration change with named owners and a declared path list. This is exceptional; it must not become the normal method for bypassing domain boundaries.

## 7. Shared package and contract versioning

- Workspace packages remain part of the same monorepo and use workspace dependency references.
- Common and contract packages use semantic versions even if they are not published externally.
- Add a lightweight change record for any consumer-visible Common or contract modification.
- Patch: backward-compatible correction with no contract semantic change.
- Minor: backward-compatible field/endpoint/event addition.
- Major: incompatible change requiring an approved ADR, migration and transition plan.
- Existing `/api/v1` compatibility must be preserved. Additive optional fields are preferred.
- Domain packages import only public Common/contract entry points, never Common internals.
- Generated artifacts must be reproducible and must not become an alternate source of truth.

The Day 2 implementation should use the smallest mechanism compatible with the existing repository. It may document semantic-version policy without adding a release framework if no packages are being released yet.

## 8. Migration coordination

### 8.1 Ownership

- Common branches alone create Common migrations.
- Practice branches create only Practice migrations.
- Accounting branches create only Accounting migrations.
- Mobile branches create no PostgreSQL migrations.

### 8.2 Naming and collision prevention

Adopt an append-only identifier that includes a sortable UTC component, domain, and description, for example:

`20260810T041500Z_accounting_opening_balance_batch.sql`

The validation must reject duplicate identifiers, incorrect folder/domain combinations, and ambiguous names.

### 8.3 Safety

- A committed/merged migration is never edited or renumbered; correction requires a new migration.
- Destructive or incompatible migrations require an ADR, backup/rollback plan and explicit owner approval.
- Domain migrations may reference stable Common identifiers through approved relationships, but Practice and Accounting may not create direct dependencies on each other's internal tables.
- Migration order must be deterministic across all three folders.
- A branch synchronizing from `main` must re-run the full migration-order/static validation.
- Day 2 creates migration governance and static tests only; no business tables or ORM are introduced.

## 9. Integration and review gates

Every branch must pass:

1. Correct branch name and clean/known base.
2. Machine-readable declared change scope.
3. No changed files outside allowed ownership.
4. No forbidden imports or duplicate shared services.
5. No contract/API breaking change without approved version/ADR treatment.
6. No migration collision, mutation, or ownership violation.
7. `pnpm verify` succeeds, including formatting, lint, type-check, OpenAPI validation, architecture tests and new repository checks.
8. Diff review against `main` confirms no unrelated work.
9. Accounting invariants and Client Portal restrictions remain unchanged.
10. Working tree is clean after the task commit.

Before parallel track work begins, perform a dry run by creating temporary Practice and Accounting test branches/worktrees from the same baseline, running verification in both, and removing only those temporary branches/worktrees after confirming no changes were made.

## 10. Task-specific dependencies

### Existing dependencies reused

- Git and Git worktrees
- pnpm workspaces and lockfile
- Turborepo
- TypeScript
- Existing root verification and eight Day 1 tests

### Permitted additions

- Small repository-owned Node/TypeScript scripts for branch, worktree, path-scope and migration validation.
- Test fixtures for allowed and prohibited change scenarios.
- Optional local Git hook wrappers that call committed scripts.

Avoid a large branch-management framework. Local hooks are helpful but cannot be the only enforcement because they can be bypassed. Provider-specific CI and protected-branch settings are deferred until a remote is explicitly approved.

## 11. Data, API and UI impact

### Data

- No runtime database schema change.
- No accounting, Practice, Client Portal or mobile data is created.
- Only migration naming, ownership and append-only policies are added.

### API and events

- No endpoint or event semantic change.
- Existing OpenAPI v1 and event contracts remain authoritative.
- The repository may split contract source/ownership metadata without changing rendered behavior.
- Any future Common contract change follows Common-first versioning.

### UI

- No screen, navigation, role display or client-facing behavior changes.
- The integrated web app remains one application; branch separation does not imply separate Practice and Accounting frontends.

## 12. Validations

Automated validation must cover:

- allowed branch-name formats;
- branch prefix matches declared owner area;
- changed paths are within the declared/default scope;
- cross-track changes require an explicit declaration;
- Common cannot import domains;
- Practice and Accounting cannot import one another;
- mobile/web cannot access PostgreSQL directly;
- only Accounting owns posting/ledger-effect declarations;
- Client Portal cannot gain accounting mutation routes;
- workspace dependencies resolve to the same monorepo Common/contracts packages;
- no duplicate workspace package name;
- lockfile consistency;
- migration naming, uniqueness, ownership and append-only behavior;
- OpenAPI v1 remains valid;
- all existing Day 1 invariants still pass.

## 13. Permissions and approvals

This task introduces repository permissions, not runtime user permissions.

- Owner/lead architect approves architecture, cross-track exceptions, incompatible Common changes and destructive migrations.
- Track owner may change only the track's owned paths within an approved task.
- Accounting-domain review is mandatory for any change affecting vouchers, posting, ledgers, opening balances, inventory valuation, fair value or financial corrections.
- Practice-domain review is mandatory for engagements, tasks, deadlines and timesheets.
- Shared-security review is required for auth, organizations/clients, roles, permissions, documents and audit/activity.
- Client Portal access rules cannot be weakened by a domain branch.

Runtime permission keys and user roles are unchanged.

## 14. Activity and audit effects

- No production activity/audit event changes occur today.
- Git history, task scope declarations, ADRs and verification output form the development audit trail.
- Future contract and migration changes must identify the task, owner, compatibility effect and approval.
- Generated verification output should normally remain console/CI output; do not commit volatile logs.
- Do not modify the immutable runtime audit-event contract merely for repository governance.

## 15. Edge cases

1. **Both tracks need the same Common field:** integrate one Common change first; both branches synchronize from `main`.
2. **Two migrations receive the same time:** domain-qualified names plus uniqueness validation prevent silent collision; regenerate one unmerged identifier.
3. **A domain needs an urgent security fix:** use `fix/common/*` or the owning area, verify, integrate to `main`, then synchronize every active branch.
4. **Branch is created from stale `main`:** branch gate fails or warns; synchronize before implementation/merge.
5. **Uncommitted local changes exist when creating a worktree:** stop; commit, stash with explicit recovery intent, or discard only with owner approval.
6. **Codex worktree begins detached:** create the correct branch before committing retained work.
7. **Same branch is already checked out elsewhere:** do not force it; use its existing worktree, Handoff, or a different branch.
8. **Worktree is deleted before commit:** stop cleanup; preserve/recover changes first.
9. **Domain branch changes root config:** require declared repository/Common review and run all tracks' checks.
10. **Contract change is backward-incompatible:** do not merge under `/api/v1` without approved compatibility/transition treatment.
11. **Migration was edited after merge:** validation fails; restore the original and add a corrective migration.
12. **No remote/CI exists:** local checks remain mandatory; do not claim server-side branch protection exists.
13. **Mobile introduces a local SQLite migration:** mobile-local persistence may be considered later under Mobile ownership, but it must not be confused with PostgreSQL domain migrations or duplicate business masters.
14. **Integrated UI file is shared by tracks:** split adapters/routes by domain ownership where possible; otherwise require a declared cross-track composition change.
15. **Merge conflict in financial logic:** do not resolve mechanically; obtain Accounting review and rerun invariant tests.

## 16. Migration and backward-compatibility impact

- Existing commit `c281cc0` remains the immutable baseline and is not amended.
- Existing package names, OpenAPI v1 skeleton, ownership rules and eight tests remain compatible.
- Day 2 changes are additive repository tooling and documentation.
- No runtime or stored-data migration occurs.
- Existing shared contracts may be reorganized only if imports and rendered contracts remain equivalent and tests demonstrate compatibility.
- Future contract evolution follows semantic-version and Common-first rules.
- Future migration evolution is append-only and deterministic.
- TallyPrime import, opening balance, inventory opening, fair-value and correction requirements are preserved without modification.

## 17. Automated tests

Add tests or script fixtures proving at least:

1. A valid Practice branch changing only Practice-owned fixtures passes.
2. A valid Accounting branch changing only Accounting-owned fixtures passes.
3. A Practice branch changing Accounting files fails.
4. An Accounting branch changing Practice files fails.
5. A domain branch changing Common without a cross-track/Common declaration fails.
6. A declared, approved test fixture for an allowed cross-track composition change passes.
7. Common importing Practice or Accounting fails.
8. Duplicate workspace package names fail.
9. A workspace resolves one Common/contracts package source.
10. Migration names are unique and deterministically sortable.
11. A migration placed in the wrong domain folder fails.
12. Mutation of a baseline/merged migration is detected where technically possible from the Git base.
13. Mobile/web PostgreSQL access remains prohibited.
14. Accounting-only posting ownership remains enforced.
15. Client Portal mutation/approval/posting routes remain prohibited.
16. Existing OpenAPI validation and all eight Day 1 tests still pass.

Tests must avoid modifying the real working tree; use fixtures or a temporary directory and clean it safely.

## 18. Manual tests

1. Confirm Git root and `main` at commit `c281cc0` or its direct Day 2 descendant.
2. Run `pnpm verify` on clean `main`.
3. Create a temporary Practice branch/worktree from `main` using the documented helper/instruction.
4. Run setup and full verification in the Practice worktree.
5. Create a separate temporary Accounting branch/worktree from the same `main`.
6. Run setup and full verification in the Accounting worktree.
7. Confirm both worktrees refer to the same Git repository and shared baseline but different branches/paths.
8. Run a safe scope-check fixture demonstrating that a Practice-to-Accounting path change is rejected.
9. Confirm neither dry-run worktree changed application files.
10. Remove only the temporary clean dry-run worktrees and branches.
11. Confirm `main` remains clean and no remote push occurred.

## 19. Acceptance criteria

- One monorepo and one integrated platform remain.
- Practice and Accounting can run `pnpm verify` concurrently from separate branches/worktrees based on the same `main`.
- Branch names and path scopes are defined and automatically checked.
- Unmanaged cross-track file changes fail validation.
- Common and contracts are single, shared and version-governed.
- Common-first integration is documented and testable.
- Migration ownership, naming and append-only rules are automated.
- No duplicate application, backend, master or database foundation is created.
- All existing Day 1 tests and new Day 2 tests pass.
- No business feature, schema, API behavior or UI is implemented.

## 20. Ready-to-copy Codex instruction

```text
DAY 2 / WEEK 1 — IMPLEMENT REPOSITORY AND BRANCH/WORKTREE STRATEGY

Repository:
/Users/sudhakafle/Desktop/Personal Work/Cloud-Based-Accounting-Software

Authoritative baseline:
- Architecture Baseline v1
- Commit c281cc0: chore: establish Day 1 architecture foundation
- The approved Day 2 specification, if present in the repository, named Day_02_Repository_Branching_Strategy.md

This is one integrated platform. Practice, Accounting and Mobile are parallel development tracks inside the same monorepo, not independent applications.

Before editing:
1. Confirm the Git root is exactly the repository above.
2. Confirm current branch is main and the working tree is clean.
3. Confirm commit c281cc0 exists in main history.
4. Run pnpm verify and stop if it fails.
5. Read Day_01_Integrated_Platform_Architecture.md, AGENTS.md, README.md, package/workspace configuration, architecture tests, and the Day 2 specification completely.

If any precondition fails, make no changes and report the blocker.

Create a bounded repository-governance branch from main named:
chore/repository/day-02-branch-worktree-strategy

Do not work directly on main. Do not push or configure a remote.

Implement only the Day 2 repository/branch/worktree foundation:

1. Document branch strategy
- main is the only permanent integration branch.
- Use short-lived feature/common/*, feature/practice/*, feature/accounting/*, feature/mobile/*, fix/<area>/*, docs/* and chore/repository/* branches.
- Do not create permanent practice, accounting or mobile branches.
- Define branch lifecycle, synchronization, verification, diff review, integration and safe cleanup.

2. Document and support worktrees
- Keep main in the control checkout.
- One active bounded task branch per worktree.
- One branch may be checked out in only one worktree.
- Never run two agents in the same worktree.
- Provide small, safe, cross-platform repository commands or scripts for preflight, worktree setup/checking and scope validation.
- Do not copy secrets or production environment files.
- If adding .worktreeinclude, include no secret-bearing files; prefer documentation/example treatment unless a safe tracked need already exists.

3. Enforce path ownership
- Common owns packages/common, shared contracts and common migrations.
- Practice owns packages/practice and practice migrations.
- Accounting owns packages/accounting and accounting migrations.
- Mobile owns apps/mobile client code and no PostgreSQL business migrations.
- apps/api, apps/web, openapi and shared tests/tooling are composition surfaces and require explicit domain-owned subdivisions or a declared cross-track scope.
- Common cannot import Practice or Accounting.
- Practice and Accounting cannot import each other's internals.
- Web/mobile cannot access PostgreSQL directly.
- Only Accounting owns voucher posting and ledger effects.
- Client Portal cannot create, alter, approve or post accounting entries.

Create a machine-readable change-scope declaration format and a checker that validates branch prefix, declared owner and changed paths against a supplied Git base. A changed path outside default ownership must fail unless explicitly declared as an approved cross-track/composition change. Keep the format small and documented.

4. Enforce Common-first changes
- Domain work must not carry copied or privately forked Common code.
- Shared Common/contracts/migrations changes use feature/common/* and integrate before dependent domain work.
- Record semantic-version compatibility policy for Common/contracts without introducing external package publication.
- Preserve /api/v1 compatibility.

5. Enforce migration coordination
- Common, Practice and Accounting migrations stay in their owned folders.
- Mobile creates no PostgreSQL migration.
- Adopt and validate an append-only, deterministic identifier containing UTC, domain and description.
- Reject duplicate identifiers and wrong folder/domain names.
- Detect edits to baseline/merged migrations against the Git base where feasible.
- Do not add business tables, select an ORM, or write runtime migrations today.

6. Add repeatable verification
- Add root pnpm commands for branch-name/preflight, change-scope, workspace/package uniqueness, migration-policy and repository-policy checks.
- Include them in pnpm verify if they can run reliably on main and task branches.
- Local hooks may call committed checks but may not be the sole enforcement.
- Do not add provider-specific CI because no remote/provider is approved.

7. Add automated tests using fixtures or safe temporary directories
At minimum prove:
- valid Practice-only and Accounting-only scopes pass;
- Practice touching Accounting fails;
- Accounting touching Practice fails;
- domain touching Common without declaration fails;
- an explicitly declared composition fixture passes;
- duplicate workspace package names fail;
- shared packages resolve from one monorepo source;
- migration naming, uniqueness, folder ownership and baseline immutability checks work;
- all Day 1 architecture, posting-ownership and Client Portal restrictions still pass.

8. Perform a read-only/dry-run parallel-worktree acceptance test
- Demonstrate that temporary Practice and Accounting branches/worktrees can be created from the same main baseline and run verification independently.
- Do not implement or alter application features in them.
- Remove only temporary dry-run worktrees/branches after verifying they are clean.
- Never delete a dirty or unmerged worktree.

Constraints:
- Preserve every approved accounting, Client Portal, opening-balance, inventory-opening, fair-value, correction, document and audit requirement.
- Do not implement Practice, Accounting or Mobile business functionality.
- Do not change runtime data schemas, endpoint behavior or UI.
- Do not amend c281cc0.
- Do not merge to main, commit, push, delete material work, or create a remote unless separately authorized.
- Do not silently overwrite conflicts; report them.
- Choose the smallest reversible tooling compatible with the existing TypeScript/pnpm/Turborepo repository.

Verification:
- Run install only if needed and do not run untrusted lifecycle scripts.
- Run formatting, lint, type-check, OpenAPI validation, all tests, architecture checks, repository policy checks and full pnpm verify.
- Correct failures only within this Day 2 scope.
- Review the complete diff against main for unrelated changes.

At completion, stop without committing and report:
1. Current branch and base commit.
2. Files created/changed.
3. Commands/scripts added and exact usage.
4. Branch/path/migration rules enforced automatically.
5. Automated and manual test results, including both dry-run worktrees.
6. Total test count and pnpm verify result.
7. Any existing requirement conflict.
8. Any remaining owner decision.
9. Exact git status and confirmation that main was not changed, no commit was made, and nothing was pushed.
```

## 21. Short approval checklist

- [ ] `main` is the only permanent integration branch.
- [ ] Short-lived per-task branches and separate worktrees are approved.
- [ ] Common changes integrate first; no private Common copies are allowed.
- [ ] Unmanaged cross-track paths fail an automated scope check.
- [ ] Domain migrations remain append-only and independently owned.
- [ ] No remote/CI provider is selected today.
- [ ] Day 2 makes no runtime data, API behavior, UI or business-feature changes.
- [ ] Codex stops before commit/merge/push and returns its report for review.

Owner approval phrase: **Approved as proposed for Day 2 implementation.**
