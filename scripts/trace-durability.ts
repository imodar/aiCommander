/**
 * Durability evidence: performs one snapshot write and one message append,
 * printing markers to stderr so a syscall trace can be split per operation.
 * Run with scripts/verify-fsync.sh (needs strace, Linux).
 */
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CommanderStore } from "@aicommander/filestore";

const owner = { kind: "owner" as const, id: "owner-1" };
const root = await mkdtemp(path.join(os.tmpdir(), "aic-trace-"));
const store = await CommanderStore.open(root, { filesystemPolicy: "allow-untrusted-for-tests" });
const p = await store.createProject({ name: "Trace", slug: "trace" }, owner);
const s = await store.openSession(p.id, { title: "t" }, owner);
await store.appendMessage(p.id, s.id, { sender: owner, kind: "chat", content: { type: "text", text: "warm-up" } });
process.stderr.write("@@MARK append-begin\n");
await store.appendMessage(p.id, s.id, { sender: owner, kind: "chat", content: { type: "text", text: "traced" } });
process.stderr.write("@@MARK append-acked\n");
await store.writeDocument(p.id, "brain", "doc.md", "# traced\n");
process.stderr.write("@@MARK doc-done\n");
await store.close();
