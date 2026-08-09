# Branch lifecycle and integration

1. From the control checkout, run `pnpm branch:preflight` on clean `main`.
2. Create a unique, lower-case kebab-case task branch and one sibling worktree with `node scripts/worktree.mjs create --base main --branch feature/practice/task-id --path ../platform-wt/practice-task-id`.
3. Add a matching change-scope declaration under `changes/scopes/`; run `pnpm scope:validate` before review.
4. Install with `node scripts/worktree.mjs setup --path <worktree>` and run `pnpm verify` there.
5. Review the complete diff against `main`. Integrate Common changes first, then recreate or synchronize dependent worktrees from the updated `main`.
6. Commit only the bounded task after review. Integrate only verified changes; ordinary feature work is normally squash-merged.
7. Remove only a clean worktree with no commits unmerged from `main`: `node scripts/worktree.mjs remove --path <worktree>`.

Never check out the same branch in two worktrees, run two agents in one worktree, force a branch, copy secrets, or retain private Common forks.
