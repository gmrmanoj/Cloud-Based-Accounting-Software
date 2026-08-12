# Development Continuity and Handoff Policy

- Owner: Repository owner and current task owner
- Effective: Day 5 and every future task day
- Purpose: Portable development continuity, not production disaster recovery

## Required checkpoint timing and location

Every task day ends with a timestamped portable checkpoint outside the repository. Existing checkpoints are never automatically deleted, replaced or overwritten. The checkpoint name records the logical task day and actual physical creation timestamp; a late-created checkpoint must not claim it was physically created on the earlier day.

Development checkpoints do not replace production backup, retention, disaster-recovery and isolated-restore work, including roadmap Days 297 and 326.

## Required contents

Each checkpoint preserves:

- A verified Git bundle with committed history and appropriate refs.
- Original branch, source commit, worktree status, refs and worktree evidence.
- Staged and unstaged patches, an untracked-file inventory and a portable archive of authorized untracked work.
- Required empty-directory metadata where Git cannot preserve an operational directory.
- A manifest with file sizes and SHA-256 checksums, plus checksum-verification evidence.
- Safe environment templates and required variable names, never real secret values.
- Tool/runtime versions and pinned image references needed to recreate dependencies.
- PostgreSQL custom-format dump, schema/inventory/row-count/migration status evidence, or a verified empty-state record.
- MinIO bucket/object inventory, object content/checksums, and restore instructions, or a verified empty-state record.
- Scope declaration, architecture decisions, verification logs, `RESTORE.md` and `HANDOFF.md`.
- The approved execution instruction/manual when it is available in an authorized project location.

Do not copy `.env`, credentials, tokens, private keys, confidential client data, `node_modules`, build caches, Docker images or unrelated host data. Dependency folders and images are recreated from the lockfile, manifests, versions and pinned references.

## Restore verification gate

A checkpoint is called verified only after an isolated restore proves, as applicable:

1. Bundle integrity and repository clone/checkout at the expected source commit.
2. Re-creation of required empty directories.
3. Reapplication of staged/unstaged patches and restoration of authorized untracked files.
4. Equality of the restored working tree to the checkpoint manifest.
5. Frozen/offline dependency reconstruction where safe and applicable.
6. PostgreSQL restore or verified empty-state reproduction.
7. MinIO object restore or verified empty-state reproduction, including content checksums.
8. Applicable repository verification from the restored state.
9. Exact cleanup of disposable restore resources without touching development or unrelated data.

Any failure is recorded accurately. Development data is never invented to turn an empty-state checkpoint into a populated one.

## `RESTORE.md` requirements

Instructions state prerequisites, tool versions, checksum verification, bundle clone, branch/commit recovery, empty-directory recreation, patch application, untracked archive extraction, dependency installation, database/object restoration, verification, exact cleanup and known limitations. Commands use placeholders for secrets and exact test identities for destructive cleanup; no prune or broad deletion is permitted.

## `HANDOFF.md` requirements

The handoff states:

- Logical restore point and physical creation time.
- Repository, branch, source commit, clean/dirty/staged state and changed paths.
- Completed scope and explicit exclusions.
- Verification actually run, observed results and any residual limitation.
- PostgreSQL/MinIO state and whether data is fictitious test data or empty.
- Next authorized action and actions still requiring separate approval.
- Required environment variable names without values.
- Checkpoint and portable archive locations/checksums.

The handoff must be sufficient for a different device, user account or Codex task to continue without relying on conversation history, the original account, browser state, shell history or undeclared local files.

## Uncommitted task-day preservation

When a task must remain uncommitted, its checkpoint demonstrably restores every staged, unstaged and untracked change. A compressed archive of the complete checkpoint is stored beside (not inside) the checkpoint directory with a separate SHA-256 checksum. The archive excludes itself, secrets and recreatable dependency/build artifacts.

## Cleanup and retention

Disposable containers, networks and volumes use unique checkpoint identities and loopback-only ports when published. Cleanup is exact and bounded; normal development volumes and unrelated Docker resources are preserved. No guarantee is claimed for unhandleable termination such as `SIGKILL`.

Checkpoint retention is an owner decision. Automation must not delete an earlier restore point merely because a newer one exists. Production backup policy, off-site retention, encryption, recovery objectives and production restore drills remain separate later work.
