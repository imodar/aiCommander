#!/usr/bin/env bash
# Shows the exact syscall order for (1) acknowledging a message append and
# (2) atomically replacing a snapshot. Linux + strace only.
set -euo pipefail
cd "$(dirname "$0")/.."
out=$(mktemp)
strace -f -qq -e trace=openat,write,pwrite64,fsync,fdatasync,rename,renameat,renameat2,close \
  -o "$out" node --import tsx scripts/trace-durability.ts 2>/dev/null >/dev/null || true
# keep only lines between the markers that touch the data root
awk '/@@MARK append-begin/{on=1} on{print} /@@MARK doc-done/{exit}' "$out" \
  | grep -E 'aic-trace|fsync|fdatasync|rename|@@MARK|pwrite64' \
  | grep -vE 'resumed|unfinished' \
  | sed -E 's/^[0-9]+ +//; s#/tmp/aic-trace-[^/]+#<root>#g; s/"(\{\\"seq|# traced)[^"]*"\.\.\./"<data>"/' \
  | cut -c1-140
rm -f "$out"
