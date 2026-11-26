# File store and data contracts (workstream B)

Status: implemented and tested locally. Not yet wired to an HTTP/SSE server.

## Packages

| Package | What it is | Runs in |
|---|---|---|
| `@aicommander/contracts` | Zod schemas + TypeScript types for Project, Session, Message, EventEnvelope, ids, the `Observed<T>` response wrapper | Node and browser (no Node APIs) |
| `@aicommander/filestore` | Single-writer, crash-safe storage: `FileStore` (generic) and `CommanderStore` (projects, sessions, messages, Markdown docs) | Node ≥ 22.12 only |

## On-disk layout

```text
<data root>/
  system/writer.lock                              exclusive single-writer lock
  system/quarantine/                              torn tails and corrupt projections, preserved
  projects/<prj>/events/project.jsonl             AUTHORITATIVE  stream project/<prj>
  projects/<prj>/project.json                     projection (rebuildable)
  projects/<prj>/sessions/<ses>/events.jsonl      AUTHORITATIVE  session/<ses>/events
  projects/<prj>/sessions/<ses>/messages.jsonl    AUTHORITATIVE  session/<ses>/messages
  projects/<prj>/sessions/<ses>/session.json      projection (rebuildable)
  projects/<prj>/{brain,checkpoints}/<name>.md    Markdown documents (atomic replace)
```

## Guarantees and how they are met

- **One writer.** `system/writer.lock` is created with `O_EXCL`. A lock left by a dead pid on the same host is taken over; a live pid, another host, or an unreadable lock is never broken without the operator passing the exact `breakLockToken`. Before every write the store checks the lock file's inode still matches, so a writer whose lock was replaced stops writing (`LOCK_LOST`).
- **Safe filesystem.** On Linux the root must be on ext4/xfs/btrfs/zfs/f2fs. NFS, SMB, FUSE mounts, tmpfs etc. are refused (`UNSAFE_FILESYSTEM`).
- **One commit point per command.** Each command appends exactly one event to exactly one log, and resolves only after `fdatasync`. That is the acknowledgement. Projections are written afterwards and record `projectedThrough`; if they lag after a crash they are rebuilt by replay on open.
- **Atomic snapshots.** temp file (`O_EXCL`, 0600) → fsync → rename → fsync parent dir. Leftover `.tmp.*` files are deleted on open.
- **Checksummed JSONL.** Line format `{"seq":n,"sha256":"<hex of data bytes>","data":{...}}`. On open:
  - bytes after the last newline (or a trailing NUL run) are an unacknowledged torn write: copied to `system/quarantine/`, then truncated;
  - any complete line with a bad checksum, bad JSON, schema mismatch, sequence gap or wrong stream is corruption: the store **refuses to open** and changes nothing.
- **Idempotent retries.** Clients may send their own message id. Same id + same content returns the stored message (`duplicate: true`); same id + different content is `CONFLICT`.
- **Path safety.** Paths are built only from validated segments (ids, fixed names); symlinks anywhere under the root, a symlinked root, and unexpected entries under `projects/` are refused. Files 0600, directories 0700. Size limits on records, logs, snapshots and text.

## Tests (54, all passing)

`npm install && npm run check`

- `contracts.test.ts` (10): id format/order, strict objects, UTC timestamps, byte-based text limit, https-only refs, event discrimination, `Observed` unknown state.
- `store.test.ts` (21): CRUD, slug conflict, idempotency, delivery events, closed/archived rules, cross-project isolation, 50 concurrent appends gapless, size limits, symlink escape, permissions, tmpfs refusal, projection rebuild.
- `crash.test.ts` (23): a separate writer process SIGKILLs itself at each write boundary (mid-write, after write, after fsync, between commit and projection, three points inside the snapshot write) during append / create / update / open-session; 8 rounds of `kill -9` at random moments while appending (every acknowledged message survives, no gaps or duplicates); 6 rounds while rewriting a Markdown doc (always one complete version); torn tail, NUL tail, mid-file corruption, reordered records; lock held by a live process, stale lock takeover, foreign-host lock, lock replaced while running.

**Limit of these tests:** `kill -9` proves process-crash safety. It cannot simulate power loss or a lying disk cache; the torn-write and NUL-tail cases are simulated by writing the bytes directly. A power-loss test would need a fault-injecting block device (e.g. dm-flakey) and is not done.

## Guesses to confirm (marked `GUESS` in code)

1. Actor kinds: `owner | agent | service | external`.
2. Message kinds: `chat | instruction | status | system`; delivery states `persisted | dispatched | delivered | failed | unknown`.
3. Project status `active | paused | archived`; archived blocks new sessions and messages, paused does not.
4. Source refs are read-only by construction (`readOnly: true` literal).
5. Runtime names are free tokens (`claude-code`, `codex`, ...) until there is an adapter registry.
6. Trusted filesystem list.

## Known follow-ups

- Log segmentation/rotation: a single log is capped at 64 MiB and loaded into memory on open.
- A lock left by a *different hostname* (e.g. container recreated with a new hostname) needs the operator token. If deployment keeps a stable hostname this never triggers; otherwise we should pin the hostname in Compose.
- Not built here: queue/operations store, approvals, audit stream, backups, SSE server. The `operation.intent`/`operation.result` event types are in the contract for the queue to use.
