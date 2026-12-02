// Read-only: why does an agent not see messages addressed to it? Prints identities, channel members and
// unread messages for one agent name, without any message text or token. Usage (as root on the server):
//   node scripts/inbox-diagnose.cjs <data root> <agent name>
const fs = require("fs");
const path = require("path");
const [root, name] = process.argv.slice(2);
if (!root || !name) {
  console.error("usage: node inbox-diagnose.cjs <AICOMMANDER_DATA_ROOT> <agent name, e.g. tl>");
  process.exit(2);
}
const read = (...p) => {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, ...p), "utf8"));
  } catch {
    return null;
  }
};
const ids = (read("settings", "agent-identities.json")?.agents ?? []).filter((a) => a.name === name);
console.log(`== identities named ${name}: ${ids.length}`);
for (const a of ids) console.log(`  ${a.agentId} project=${a.projectId} source=${a.source} session=${a.session} gen=${a.binding?.generation} state=${a.binding?.state} member=${a.channelMemberId ?? "-"}`);
const members = (read("settings", "agent-channel.json")?.members ?? []).filter((m) => m.name === name || m.session === name);
console.log(`== channel members for ${name}: ${members.length}`);
for (const m of members) console.log(`  ${m.id} project=${m.projectId} source=${m.source} session=${m.session} lastCall=${m.lastCallAt ?? "-"}`);
const ctl = read("settings", "project-controls.json");
console.log(`== project controls: ${(ctl?.projects ?? []).map((c) => `${c.projectId}=${c.state}`).join(" ") || "none"}`);
const dir = path.join(root, "system", "comms");
const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /^journal-\d+\.jsonl$/.test(f)).sort((a, b) => +a.match(/\d+/) - +b.match(/\d+/)) : [];
const msgs = new Map();
for (const f of files) {
  for (const line of fs.readFileSync(path.join(dir, f), "utf8").split("\n")) {
    if (!line) continue;
    let e;
    try {
      e = JSON.parse(line).data;
    } catch {
      continue;
    }
    if (e.t === "submitted") msgs.set(e.id, { id: e.id, at: e.at, from: e.from.name, toId: e.to.agentId, toName: e.to.name, kind: e.kind, priority: e.priority ?? "normal", read: null, closed: null, wakes: 0 });
    const m = msgs.get(e.id);
    if (e.t === "wake") for (const i of e.ids) if (msgs.has(i)) msgs.get(i).wakes++;
    if (!m) continue;
    if (e.t === "received") m.read = `${e.at} by ${e.agentId} gen ${e.generation}`;
    if (e.t === "replied") m.read ??= e.at;
    if (e.t === "failed" || e.t === "cancelled" || e.t === "expired") m.closed = `${e.t} ${e.reason ?? ""}`;
  }
}
const toIt = [...msgs.values()].filter((m) => m.toName === name);
console.log(`== messages to ${name}: ${toIt.length} (newest last; no text)`);
for (const m of toIt.slice(-15)) console.log(`  ${m.id} ${m.at} from ${m.from} -> ${m.toId} ${m.kind} ${m.priority} wakes=${m.wakes} read=${m.read ?? "NO"}${m.closed ? ` closed=${m.closed}` : ""}`);
