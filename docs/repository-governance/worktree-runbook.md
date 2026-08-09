# Worktree runbook

Use a sibling directory, never a path inside this repository. These commands are cross-platform Node/Git commands and do not embed a user-specific absolute path.

```sh
pnpm branch:preflight
node scripts/worktree.mjs create --base main --branch feature/practice/task-id --path ../platform-wt/practice-task-id
node scripts/worktree.mjs setup --path ../platform-wt/practice-task-id
node scripts/worktree.mjs verify --base main --path ../platform-wt/practice-task-id
node scripts/worktree.mjs remove --path ../platform-wt/practice-task-id
```

`create` refuses a dirty control checkout, missing base, existing branch, branch already checked out, existing target, and nested worktree path. It invokes Git only; it never copies `.env`, `.worktreeinclude`, credentials, or production files. `setup` uses `pnpm install --ignore-scripts`. `verify` requires a clean registered worktree whose branch descends from the base. `remove` refuses dirty worktrees and branches with commits unmerged from `main`.
