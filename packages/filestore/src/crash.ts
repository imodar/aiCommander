/**
 * Named points at write boundaries. Production passes no hook. Crash tests
 * pass a hook that SIGKILLs the process at a chosen point so recovery can be
 * tested deterministically at every boundary.
 */
export type CrashPoint =
  | "snapshot:after-temp-write" // temp file written, not yet fsynced
  | "snapshot:before-rename" // temp fsynced, target untouched
  | "snapshot:after-rename" // renamed, parent dir not yet fsynced
  | "log:mid-write" // half of a record's bytes written
  | "log:after-write" // whole record written, not yet fsynced (not acknowledged)
  | "log:after-fsync" // durable, caller not yet acknowledged
  | "commit:after-log" // event durable, projection not yet updated
  | "lock:after-create" // lock file created
  | "lock:legacy-before-move"; // stale legacy lock inspected, not yet moved aside

export type CrashHook = (point: CrashPoint) => void;
