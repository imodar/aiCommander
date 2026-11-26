import { Link, useParams } from "react-router-dom";
import { PlannedWorkspace, type PlannedSection } from "../components/Planned";

/*
 * Workspaces from PRODUCT.md with Stitch screens but no backend yet. Each
 * section names the capability it waits for, so the gap is visible and
 * nobody mistakes an empty panel for "nothing happening".
 */

const agents: PlannedSection[] = [
  {
    title: "Agent roles",
    icon: "smart_toy",
    shows: ["Persistent roles and responsibilities", "Organisational hierarchy versus actual execution hierarchy"],
    needs: "an agent registry in the file store; the advisor/orchestrator relay exists as a package but exposes no HTTP API yet.",
    actions: ["New role"],
    wide: true,
  },
  {
    title: "Primary and standby runtimes",
    icon: "swap_horiz",
    shows: ["Model, provider, account reference and runtime per role", "Standby mapping for business continuity"],
    needs: "runtime profiles and the runtime adapter registry.",
  },
  {
    title: "Permission profile",
    icon: "shield",
    shows: ["What each role may read, write or request", "Instruction references and skills it loads"],
    needs: "capability profiles enforced by the backend.",
  },
  {
    title: "Tasks, usage and checkpoints",
    icon: "checklist",
    shows: ["Current and past tasks with evidence", "Usage per role", "Recoverable checkpoints"],
    needs: "runtime status reporting and checkpoints over HTTP.",
  },
];

const agentDetail: PlannedSection[] = [
  {
    title: "Execution identity",
    icon: "badge",
    shows: ["Unique id, role, parent, provider, exact model and account reference", "Runtime session, PID, server or container"],
    needs: "a runtime adapter that reports verified identity; nothing reports it yet.",
    wide: true,
  },
  {
    title: "Task and progress",
    icon: "checklist",
    shows: ["Task id, title, stage, risk", "Assignment, start, elapsed, active and waiting time", "Heartbeat versus last verified progress"],
    needs: "runtime status events on the project stream.",
  },
  {
    title: "Sanitized live output",
    icon: "terminal",
    shows: ["Observable output only, sanitized at the source", "Never private chain-of-thought"],
    needs: "a sanitized output stream from the runtime adapter.",
  },
];

const security: PlannedSection[] = [
  {
    title: "Audit stream",
    icon: "receipt_long",
    shows: ["Append-only sign-ins, imports, status changes, approvals and MCP grants", "Actor, scope, result and correlation"],
    needs: "an audit stream API; the backend currently writes structured log lines only.",
    wide: true,
  },
  {
    title: "Access and capability profiles",
    icon: "shield",
    shows: ["Owner, service principals and MCP clients with their scopes and projects"],
    needs: "an API listing principals and grants (digests only).",
  },
  {
    title: "Alerts and incidents",
    icon: "warning",
    shows: ["Failed sign-ins, rate limits, storage errors, revoked grants"],
    needs: "alert rules over the audit stream.",
  },
];

const recovery: PlannedSection[] = [
  {
    title: "Emergency pause",
    icon: "pause_circle",
    shows: ["Pause all AI write actions while reads continue", "Which independent runtimes it cannot stop"],
    needs: "a platform-wide write pause in the backend; per-session pause exists on the Sessions screen.",
    actions: ["Pause all AI write actions"],
    wide: true,
  },
  {
    title: "File storage health",
    icon: "database",
    shows: ["Writer lock owner, data root, free space", "Integrity checks and last verification"],
    needs: "a storage health endpoint (the store verifies itself at startup but does not expose it).",
  },
  {
    title: "Checkpoints and backups",
    icon: "backup",
    shows: ["Recoverable checkpoints per session", "Consistent backups with checksums, restore dry-run, retention"],
    needs: "checkpoint and backup APIs.",
    actions: ["Create backup", "Restore dry-run"],
  },
];

const analytics: PlannedSection[] = [
  {
    title: "Concurrency and waits",
    icon: "analytics",
    shows: ["Actual overlapping execution intervals", "Wait time for review, CI, approval and capacity"],
    needs: "runtime status history. Advanced analytics are later scope in PRODUCT.md.",
    wide: true,
  },
  {
    title: "Outcomes",
    icon: "flag",
    shows: ["Verified functional outcomes and rework", "Provider availability"],
    needs: "linked task, review and CI evidence.",
  },
];

const endpoints: PlannedSection[] = [
  {
    title: "Project endpoints",
    icon: "language",
    shows: ["Application, preview, production, API and docs URLs (redacted)", "Owner, environment, related service and auth classification", "HTTP, DNS and TLS status with latency"],
    needs: "an endpoint registry and allowlisted, SSRF-safe probes.",
    actions: ["Add endpoint", "Probe now"],
    wide: true,
  },
  {
    title: "Resource dependency map",
    icon: "account_tree",
    shows: ["Servers, containers, stacks, endpoints and external dependencies per project", "Impact preview for a failing resource"],
    needs: "a resource registry with verified project associations; discovery never auto-claims host containers.",
  },
  {
    title: "Reverse proxy routes",
    icon: "alt_route",
    shows: ["Route to service mapping"],
    needs: "a read-only proxy configuration adapter.",
  },
];

export function AgentStudio() {
  const { projectId = "" } = useParams();
  return (
    <PlannedWorkspace title="Agent Studio" subtitle="Persistent roles, their runtimes, permissions and history." sections={agents} scope="Project">
      <p className="font-body text-body-sm text-on-surface-variant">
        No agents are registered, so there is no agent to open. The{" "}
        <Link className="text-primary hover:underline" to={`/p/${encodeURIComponent(projectId)}/agents/detail`}>agent and task detail</Link>{" "}
        workspace shows what each agent page will contain.
      </p>
    </PlannedWorkspace>
  );
}
export const AgentDetail = () => (
  <PlannedWorkspace title="Agent and task detail" subtitle="Live identity, task and output for one agent or worker." sections={agentDetail} scope="Project" />
);
export const Security = () => (
  <PlannedWorkspace title="Security & Audit" subtitle="Who did what, with which authority." sections={security} />
);
export const Recovery = () => (
  <PlannedWorkspace title="Backup, Recovery & Emergency Controls" subtitle="Stop writes, verify storage and recover from checkpoints." sections={recovery} />
);
export const Analytics = () => (
  <PlannedWorkspace title="Analytics" subtitle="Measured throughput and outcomes, never invented percentages." sections={analytics} scope="Project" />
);
export const Endpoints = () => (
  <PlannedWorkspace title="Endpoints & Dependencies" subtitle="Project URLs, their health and what depends on what." sections={endpoints} scope="Project" />
);
