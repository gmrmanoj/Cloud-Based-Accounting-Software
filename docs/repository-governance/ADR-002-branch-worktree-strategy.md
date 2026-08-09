# ADR-002: Short-lived branch and worktree strategy

- Status: Accepted for Day 2 implementation
- Date: 2026-08-10

`main` is the sole permanent integration branch and must remain clean, verified, and buildable. Every bounded task uses one short-lived branch and one worktree. The supported names are `feature/common/*`, `feature/practice/*`, `feature/accounting/*`, `feature/mobile/*`, `fix/<area>/*`, `docs/*`, and `chore/repository/*`.

Practice, Accounting, and Mobile are tracks in one repository, not separate products or backends. Common/contracts/Common migrations integrate first, then dependent work synchronizes from updated `main`. No remote/provider policy, ORM, runtime schema, endpoint, UI, or business behavior is selected by this decision.
