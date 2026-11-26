/**
 * Runs inside a container to check the store against real Docker storage.
 *   MODE=fs     print the detected filesystem for each path in argv
 *   MODE=write  open the store at DATA, append one message, print the count
 *   MODE=crash  open the store at DATA, then SIGKILL itself while holding the lock
 */
import { CommanderStore, detectFilesystem } from "@aicommander/filestore";

const owner = { kind: "owner" as const, id: "owner-1" };
const mode = process.env.MODE;
if (mode === "fs") {
  for (const p of process.argv.slice(2)) console.log(p, JSON.stringify(await detectFilesystem(p)));
} else {
  try {
    const store = await CommanderStore.open(process.env.DATA!); // default policy: require-trusted
    if (mode === "crash") process.kill(process.pid, "SIGKILL");
    let [p] = await store.listProjects();
    p ??= await store.createProject({ name: "Docker check", slug: "docker-check" }, owner);
    let [s] = await store.listSessions(p.id);
    s ??= await store.openSession(p.id, { title: "volume" }, owner);
    await store.appendMessage(p.id, s.id, { sender: owner, kind: "chat", content: { type: "text", text: `from ${process.env.HOSTNAME}` } });
    console.log("OK messages =", (await store.listMessages(p.id, s.id)).length);
    await store.close();
  } catch (e) {
    console.log("REFUSED", (e as { code?: string }).code, (e as Error).message.slice(0, 120));
  }
}
