import { z } from "zod";
import { SchemaVersion, Timestamp } from "./common";

/**
 * Read-only infrastructure DTOs (servers, Docker containers, Compose stacks).
 *
 * Rules (ARCHITECTURE.md "Interface contracts", SECURITY.md):
 * - Every metric is nullable. `null` means "not observed", never zero. The UI
 *   shows Unknown for null; it must not substitute a default.
 * - Units are in the field name (`Bytes`, `Percent`, `Seconds`).
 * - The API wraps these in `Observed<T>`, which carries source, observedAt,
 *   freshness, confidence, capability and errors.
 * - No environment variables, command lines, host mount paths or arbitrary
 *   labels leave the host bridge. See `ContainerLabels`.
 */

/** Operator-configured server id, e.g. `main`, `build-01`. Not a hostname. */
export const ServerId = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/, "invalid server id");
export type ServerId = z.infer<typeof ServerId>;

/** Full 64-hex Docker container id. Short ids are rejected to avoid ambiguity. */
export const ContainerId = z.string().regex(/^[a-f0-9]{64}$/, "invalid container id");
export type ContainerId = z.infer<typeof ContainerId>;

const NonNeg = z.number().finite().min(0);
const Pct = z.number().finite().min(0).max(100);
const Text = (max: number) => z.string().max(max);

/** How a server is reached. Only `bridge` is implemented; `ssh` is reserved. */
export const ServerTransport = z.enum(["bridge", "ssh"]);

export const BridgeCapabilities = z.strictObject({
  hostMetrics: z.boolean(),
  docker: z.boolean(),
  containerLogs: z.boolean(),
});
export type BridgeCapabilities = z.infer<typeof BridgeCapabilities>;

export const ServerSummary = z.strictObject({
  schemaVersion: SchemaVersion,
  id: ServerId,
  displayName: Text(100),
  transport: ServerTransport,
  /** Whether the last poll reached the bridge. */
  reachable: z.boolean(),
  /** What the bridge reported it can do; all false when unreachable. */
  capabilities: BridgeCapabilities,
  hostname: Text(253).nullable(),
  kernel: Text(200).nullable(),
  os: Text(200).nullable(),
  bridgeVersion: Text(32).nullable(),
  lastSeenAt: Timestamp.nullable(),
});
export type ServerSummary = z.infer<typeof ServerSummary>;

export const FilesystemUsage = z.strictObject({
  /** Mount point inside the host's mount namespace. */
  mountPoint: Text(512),
  fsType: Text(64),
  totalBytes: NonNeg.nullable(),
  usedBytes: NonNeg.nullable(),
  availableBytes: NonNeg.nullable(),
  usedPercent: Pct.nullable(),
  inodesTotal: NonNeg.nullable(),
  inodesUsedPercent: Pct.nullable(),
});
export type FilesystemUsage = z.infer<typeof FilesystemUsage>;

export const NetworkInterfaceCounters = z.strictObject({
  name: Text(64),
  rxBytes: NonNeg,
  txBytes: NonNeg,
  /** null on the first sample (no previous counter to diff against). */
  rxBytesPerSecond: NonNeg.nullable(),
  txBytesPerSecond: NonNeg.nullable(),
  rxErrors: NonNeg,
  txErrors: NonNeg,
});
export type NetworkInterfaceCounters = z.infer<typeof NetworkInterfaceCounters>;

/** Linux PSI (`/proc/pressure/*`) `avg10` percentages; null when the kernel has no PSI. */
export const Pressure = z.strictObject({
  cpuSomeAvg10: Pct.nullable(),
  memorySomeAvg10: Pct.nullable(),
  memoryFullAvg10: Pct.nullable(),
  ioSomeAvg10: Pct.nullable(),
  ioFullAvg10: Pct.nullable(),
});
export type Pressure = z.infer<typeof Pressure>;

export const HostMetrics = z.strictObject({
  schemaVersion: SchemaVersion,
  serverId: ServerId,
  /** When the bridge sampled the host (bridge clock). */
  sampledAt: Timestamp,
  uptimeSeconds: NonNeg.nullable(),
  cpu: z.strictObject({
    logicalCores: z.int().min(1).nullable(),
    /** Busy share of all cores since the previous sample, 0..100. null on the first sample. */
    usagePercent: Pct.nullable(),
    iowaitPercent: Pct.nullable(),
    stealPercent: Pct.nullable(),
    sampleWindowSeconds: NonNeg.nullable(),
    load1: NonNeg.nullable(),
    load5: NonNeg.nullable(),
    load15: NonNeg.nullable(),
  }),
  memory: z.strictObject({
    totalBytes: NonNeg.nullable(),
    availableBytes: NonNeg.nullable(),
    usedPercent: Pct.nullable(),
    swapTotalBytes: NonNeg.nullable(),
    swapUsedBytes: NonNeg.nullable(),
  }),
  pressure: Pressure,
  /** Cumulative kernel OOM kills since boot (`/proc/vmstat oom_kill`). */
  oomKillsSinceBoot: NonNeg.nullable(),
  processCount: NonNeg.nullable(),
  filesystems: z.array(FilesystemUsage).max(64),
  network: z.array(NetworkInterfaceCounters).max(64),
});
export type HostMetrics = z.infer<typeof HostMetrics>;

export const DockerEngineInfo = z.strictObject({
  serverId: ServerId,
  engineVersion: Text(64).nullable(),
  apiVersion: Text(16).nullable(),
  containersTotal: NonNeg.nullable(),
  containersRunning: NonNeg.nullable(),
  containersPaused: NonNeg.nullable(),
  containersStopped: NonNeg.nullable(),
  images: NonNeg.nullable(),
  storageDriver: Text(64).nullable(),
  cgroupVersion: Text(8).nullable(),
});
export type DockerEngineInfo = z.infer<typeof DockerEngineInfo>;

export const ContainerState = z.enum(["created", "running", "paused", "restarting", "removing", "exited", "dead", "unknown"]);
export type ContainerState = z.infer<typeof ContainerState>;
export const ContainerHealth = z.enum(["healthy", "unhealthy", "starting", "none", "unknown"]);
export type ContainerHealth = z.infer<typeof ContainerHealth>;

/**
 * Only these labels pass through the bridge. Arbitrary labels can hold
 * secrets, so everything else is dropped at the source.
 */
export const ContainerLabels = z.strictObject({
  composeProject: Text(200).nullable(),
  composeService: Text(200).nullable(),
  /** `aicommander.project` label: an operator-asserted association, unverified. */
  aicommanderProject: Text(200).nullable(),
});
export type ContainerLabels = z.infer<typeof ContainerLabels>;

export const PortBinding = z.strictObject({
  containerPort: z.int().min(0).max(65535),
  protocol: z.enum(["tcp", "udp", "sctp"]),
  hostIp: Text(64).nullable(),
  hostPort: z.int().min(0).max(65535).nullable(),
});

export const ContainerSummary = z.strictObject({
  schemaVersion: SchemaVersion,
  serverId: ServerId,
  id: ContainerId,
  name: Text(256),
  image: Text(512),
  imageId: Text(80).nullable(),
  state: ContainerState,
  health: ContainerHealth,
  /** Docker's status line, e.g. "Up 3 hours (healthy)". */
  statusText: Text(200),
  createdAt: Timestamp.nullable(),
  labels: ContainerLabels,
  ports: z.array(PortBinding).max(128),
});
export type ContainerSummary = z.infer<typeof ContainerSummary>;

export const ContainerStats = z.strictObject({
  sampledAt: Timestamp,
  /** Share of the whole host's CPU, 0..100. */
  cpuPercentOfHost: Pct.nullable(),
  memoryUsageBytes: NonNeg.nullable(),
  /** null when the container has no limit. */
  memoryLimitBytes: NonNeg.nullable(),
  networkRxBytes: NonNeg.nullable(),
  networkTxBytes: NonNeg.nullable(),
  blockReadBytes: NonNeg.nullable(),
  blockWriteBytes: NonNeg.nullable(),
  pids: NonNeg.nullable(),
});
export type ContainerStats = z.infer<typeof ContainerStats>;

export const ContainerMount = z.strictObject({
  type: Text(16),
  /** Volume name for named volumes; null for bind mounts (host paths are not exposed). */
  name: Text(256).nullable(),
  destination: Text(512),
  readOnly: z.boolean(),
});

export const ContainerDetail = z.strictObject({
  summary: ContainerSummary,
  startedAt: Timestamp.nullable(),
  finishedAt: Timestamp.nullable(),
  exitCode: z.int().nullable(),
  oomKilled: z.boolean().nullable(),
  restartCount: NonNeg.nullable(),
  restartPolicy: Text(32).nullable(),
  /** Configured limits; null = not set. */
  limits: z.strictObject({
    memoryBytes: NonNeg.nullable(),
    nanoCpus: NonNeg.nullable(),
    pidsLimit: z.int().nullable(),
  }),
  networks: z.array(Text(200)).max(32),
  mounts: z.array(ContainerMount).max(64),
  /** null when stats are unavailable (e.g. not running). */
  stats: ContainerStats.nullable(),
});
export type ContainerDetail = z.infer<typeof ContainerDetail>;

export const ContainerLogLine = z.strictObject({
  stream: z.enum(["stdout", "stderr"]),
  timestamp: Timestamp.nullable(),
  /** Sanitized at the bridge: control chars stripped, secrets redacted, length capped. */
  text: Text(4096),
});
export type ContainerLogLine = z.infer<typeof ContainerLogLine>;

export const ContainerLogs = z.strictObject({
  serverId: ServerId,
  containerId: ContainerId,
  lines: z.array(ContainerLogLine).max(1000),
  /** Number of redactions applied to these lines. */
  redactions: NonNeg,
  truncated: z.boolean(),
});
export type ContainerLogs = z.infer<typeof ContainerLogs>;

/** Derived from `com.docker.compose.project` / `.service` labels. */
export const ComposeStack = z.strictObject({
  serverId: ServerId,
  name: Text(200),
  services: z
    .array(
      z.strictObject({
        name: Text(200),
        containers: z.array(z.strictObject({ id: ContainerId, state: ContainerState, health: ContainerHealth })).max(256),
      }),
    )
    .max(256),
  /** healthy: every container running and none unhealthy; degraded: some; down: none running. */
  health: z.enum(["healthy", "degraded", "down"]),
});
export type ComposeStack = z.infer<typeof ComposeStack>;

// ---- live telemetry events (SSE) -----------------------------------------
//
// Telemetry is not part of the durable project event log: it is global (not
// project-scoped), high-volume and short-retention. These are pushed on the
// SSE stream as `event: <type>` with the JSON below as data. Clients must
// treat them as hints and re-fetch the REST resource on reconnect.

export const InfraServerReachabilityEvent = z.strictObject({
  type: z.literal("infra.server.reachability"),
  serverId: ServerId,
  reachable: z.boolean(),
  observedAt: Timestamp,
  error: Text(500).nullable(),
});

export const InfraServerMetricsEvent = z.strictObject({
  type: z.literal("infra.server.metrics"),
  serverId: ServerId,
  observedAt: Timestamp,
  metrics: HostMetrics,
});

export const InfraContainerChangedEvent = z.strictObject({
  type: z.literal("infra.container.changed"),
  serverId: ServerId,
  observedAt: Timestamp,
  change: z.enum(["added", "removed", "state", "health"]),
  container: ContainerSummary,
  previous: z.strictObject({ state: ContainerState, health: ContainerHealth }).nullable(),
});

export const InfraLiveEvent = z.discriminatedUnion("type", [
  InfraServerReachabilityEvent,
  InfraServerMetricsEvent,
  InfraContainerChangedEvent,
]);
export type InfraLiveEvent = z.infer<typeof InfraLiveEvent>;
