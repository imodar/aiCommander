# File store and data contracts (workstream B)

Status: implemented and tested locally. Not yet wired to an HTTP/SSE server.

## Packages

| Package | What it is | Runs in |
|---|---|---|
| `@aicommander/contracts` | Zod schemas + TypeScript types for Project, Session, Message, EventEnvelope, ids, the `Observed<T>` response wrapper | Node and browser (no Node APIs) |
| `@aicommander/filestore` | Single-writer, crash-safe storage: `FileStore` (generic) and `CommanderStore` (projects, sessions, messages, Markdown docs) | Node ≥ 22.12 only |

## On-disk layout

```text
<data root>/                                      must be chmod 700 (refused if group/other-writable)
  system/locks/writer.<generation>.lock|.released single-writer lock generations (never deleted)
  system/writer.lock                              legacy (first version); if present, startup refused until migrated offline
  system/quarantine/                              torn tails and corrupt projections, preserved
  projects/<prj>/events/project.jsonl             AUTHORITATIVE  project lifecycle + operation intent/result
  projects/<prj>/project.json                     projection (rebuildable)
  projects/<prj>/sessions/<ses>/events.jsonl      AUTHORITATIVE  session lifecycle, status, runtime bindings
  projects/<prj>/sessions/<ses>/messages.jsonl    AUTHORITATIVE  messages, delivery changes
  projects/<prj>/sessions/<ses>/session.json      projection (rebuildable)
  projects/<prj>/{brain,checkpoints}/<name>.md    Markdown documents (atomic replace)
```

## Durability guarantees (what is and is not claimed)

| Event | Guarantee | Evidence |
|---|---|---|
| Process crash (`kill -9`, OOM kill, `docker kill`) | No acknowledged write is lost; no partial record or snapshot is ever read back; projections recover by replay | crash tests (kill at 7 write boundaries + random kills), Docker runs below |
| Power loss / kernel panic | **Not proven.** The code issues the syscalls POSIX requires (data fsync before ack, rename + parent-dir fsync); on ext4/xfs with honest disks that is what those filesystems document as sufficient. We have not tested it with a fault-injecting block device, and a disk that lies about its write cache defeats it. | syscall trace below |
| Disk damage / manual edits | Detected (checksum, sequence, schema, stream checks); store refuses to open; nothing is auto-repaired except an unacknowledged torn tail, which is preserved in quarantine | damage tests |

"Acknowledged" means `appendMessage`, `beginOperation` etc. resolved. They resolve only after `fdatasync` on the log (and, for a new file, an fsync of its directory).

## Verification (owner checklist, 2026-11-26)

1. **fsync and atomic replacement.** `scripts/verify-fsync.sh` straces one append and one document write. Output: [evidence/fsync-trace.txt](evidence/fsync-trace.txt). Order observed: append `pwrite64` → `fdatasync` → (projection) temp `openat O_EXCL` → `pwrite64` → `fsync` → `rename` → `fsync(dir)` → acknowledged.
2. **Stale-lock recovery, no concurrent writers.**
   - **Generations:** the lock is a sequence of generation files, created with `O_EXCL` as top+1 only when the top generation is released or provably stale. Lock files are never deleted or renamed, so a generation can never be created twice. A contender that paused with an old view of the top gets `EEXIST` and starts over.
   - **Hard links are required.** The data root must be on a filesystem that supports `link()`: ext4, xfs, btrfs, WSL ext4 and Docker named volumes do; some network, FUSE and Windows-mounted (`/mnt/c`) filesystems do not. If `link()` fails with EPERM, ENOTSUP, EOPNOTSUPP, ENOSYS or EXDEV, startup stops with `UNSAFE_FILESYSTEM` and a message saying so. Staging files (`.pending.writer.*`) older than a minute, left by a writer that crashed before publishing, are removed at startup; they never were a lock generation.
   - **Atomic publication:** each generation's full metadata is written and fsynced to a private `.pending.*` file, then `link()`ed to the generation name. `link` is exclusive (EEXIST) and the file is never visible empty. An empty or unreadable generation is treated as damage (`unknown`) and never auto-broken. The operator recovers by creating `writer.<gen>.released` after confirming the holder is gone.
   - **Fencing:** before every mutation a writer checks that its file is intact, that it has not been released, and that no generation+1 exists.
   - **Automatic takeover only when the holder is provably gone:** same hostname, and either a different kernel boot, or the same pid namespace with the pid dead or reused (its start time differs). Another host, another pid namespace (for example another container), or missing identity fields count as `unknown`. Those are never broken without the operator's `breakLockToken`.
   - **Tests:**
     - 8 processes starting at once → 1 writer;
     - 8 racing to take over one stale lock → 1 writer;
     - 6 processes doing 72 rapid acquire/release cycles → all 72 messages, gapless log;
     - a generation can't be recreated;
     - other namespace and no identity → refused;
     - pid reuse → stale.
   - **Review history:** the first version (rename-aside) let 3 of 8 racers win. The second deleted old generations, which Codex showed could be reused after turnover.
   - **Legacy:** there is no online takeover of the first version's `system/writer.lock`. Any rename or replace of it races an old build, as Codex showed twice. If that file exists, startup is refused with `LOCKED`, state `legacy`, even with `breakLockToken`. The operator stops every writer, then calls `migrateLegacyLock(root, token)` offline. It moves the file to `system/locks/legacy-writer.lock.<ts>.bak` as evidence. New builds never create `system/writer.lock`, so an old build must not be run against a store after migration.
3. **Durable acknowledgement.** See table above and the trace; every crash-test assertion checks that everything acknowledged before the kill is present after reopen.
4. **Recovery after interrupted operations.** Crash at each boundary of append, create-project, update-project, open-session and begin-operation; torn tail, NUL tail, corrupt line, reordered lines, corrupt projection.
5. **No duplicate external side effects.** Status check and write happen in one critical section: `beginOperation`, `appendMessage` and `openSession` hold the project lock, and the session lock where relevant, across reading status, enforcing policy and appending. Lock order is always project → session. Test: 20 rounds of archive racing message + dispatch, and nothing is recorded after the archive.
    `beginOperation` writes `operation.intent` (with a required idempotency key) *before* the effect. A second call with the same key never writes a second intent; it returns the existing one with its state. After a crash, `unresolvedOperations()` lists intents with no definitive result (`pending` or `unknown`); the caller must reconcile those with the external system, never re-run them blindly. Crash test: kill right after the intent is durable → reopen shows it pending, retry returns the same operation, exactly one intent on disk.
6. **Permissions and secret isolation.** Files 0600, directories 0700 regardless of umask (tested with umask 0); data root refused if group/other-writable; symlinks anywhere under the root refused. The store has no secret fields or APIs: contracts carry references only, and secrets must live in separate storage (SECURITY.md). Redaction of secrets in message content is the backend's job before calling the store; the store does not inspect content.

## Docker deployment (verified with Docker 29.9, node:22.12-bookworm-slim)

| Data location inside the container | Detected | Store |
|---|---|---|
| named volume (`-v aic-data:/data`) | ext4 (host fs) | accepted |
| bind mount of a host ext4 dir | ext4 | accepted |
| container writable layer | overlay | refused `UNSAFE_FILESYSTEM` |
| `--tmpfs` | tmpfs | refused |

Also verified:
- **A second container while the first is alive:** refused `LOCKED` (`unknown`, other pid namespace).
- **Clean stop and start:** works.
- **After `docker kill` of the holder:** automatic recovery is not guaranteed. The new container is in a different pid namespace, so the lock is `unknown` and needs `breakLockToken`, unless the kernel recycled the namespace id. A recycled id is safe, because that only happens once every process in the old namespace is dead. In this sandbox it was recycled, so takeover happened. On a normal host, expect to need the token.
- **A restarted container with a new hostname:** refused `LOCKED` by design.

So the server must handle SIGTERM by calling `store.close()`. `docker stop` then releases the lock, and only a hard kill or OOM needs an operator step.

So in Compose:

```yaml
services:
  server:
    hostname: aicommander          # stable, so a crashed writer's lock can be recovered
    volumes:
      - aic-data:/data             # named volume or ext4/xfs bind mount; never the container layer
volumes:
  aic-data: {}
```

and make `/data` owned by the app user with mode 700. Docker Desktop on macOS/Windows bind mounts (virtiofs/grpcfuse) are refused; use a named volume there. Only one server replica may mount the volume.

Trusted list (conservative): ext4, ext3, xfs, btrfs, zfs, f2fs. Everything else is refused unless a test passes `allow-untrusted-for-tests`.

## Session and project status (owner rulings)

Implemented in `packages/contracts/src/policy.ts`; the store calls it on every write. Effective status = stricter of project and session.

| Write class | open | paused | archived / closed |
|---|---|---|---|
| conversation (chat/instruction messages, new sessions) | ✓ | ✓ | ✗ |
| dispatch (`beginOperation`) | ✓ | only with `dispatchAuthorized` | ✗ |
| result (status/system message with `correlationId`, delivery changes, `completeOperation`) | ✓ | ✓ | ✓ |
| checkpoint | ✓ | ✓ | ✓ (my call: never block saving recoverable work) |
| audit | ✓ | ✓ | ✓ (no audit stream yet) |

`session.closed` (written by main @ 0baea57) is still accepted on read and folds to status `closed`; the store now writes `session.status_changed`.

Actor, message and delivery kinds stay as proposed: provisional, versioned via `schemaVersion`; adding a value is a backwards-compatible change.

## Tests

`npm install && npm run check` (typecheck + 80 tests). Crash and race tests spawn real separate Node processes.

- `contracts.test.ts`: ids, strict objects, timestamps, limits, event discrimination, `Observed`, write policy matrix.
- `store.test.ts`: functional behaviour, isolation, limits, symlinks, permissions, tmpfs refusal, projection rebuild.
- `policy.test.ts`: paused/archived rules, operation idempotency and reconciliation, root permissions, umask.
- `crash.test.ts`: kill at every write boundary, random kills, on-disk damage, lock races and fencing, pid reuse, interrupted operations.

## Known follow-ups

- Log segmentation/rotation: a single log is capped at 64 MiB and loaded into memory on open.
- A lock that can't be proven stale (another host, another container's pid namespace, legacy file) needs the operator `breakLockToken`. The server now prints the holder (pid, hostname, start time, lock token) when it refuses, and takes `AICOMMANDER_BREAK_LOCK_TOKEN` for one start. A failed start releases the lock before exiting. `deploy/compose.yaml` pins `hostname: commander` and gives a 20 s stop grace period so a normal stop releases the lock. After a host reboot the lock is taken over automatically (new boot id). After `docker kill` or an OOM kill, the token is still needed (docs/DEPLOY.md).
- Lock generation files accumulate (two tiny files per writer start). They must not be pruned while any old build could still be running.
- Not built here: the job queue itself (leases, attempts), approvals, audit stream, backups. Operation intent/result is the primitive the queue should use.
- Power-loss testing with a fault-injecting block device.
