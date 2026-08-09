# Integration checklist

- [ ] Task branch matches its declared area and has one scope declaration.
- [ ] Diff against `main` contains only owned or explicitly reviewed composition paths.
- [ ] Common/contracts/Common migrations, if any, were integrated first.
- [ ] Compatibility is additive, deprecating with a transition, or an approved breaking change.
- [ ] Migrations are append-only, correctly named, ordered, and owned.
- [ ] `pnpm verify`, `pnpm repository:policy`, and relevant worktree verification pass.
- [ ] Accounting posting/ledger ownership, Client Portal restrictions, shared-master rules, and Day 1 invariants remain intact.
- [ ] Integration is reviewed; no secrets, generated content, or unrelated work is included.
