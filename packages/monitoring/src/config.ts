import { readFile, stat } from "node:fs/promises";
import { z } from "zod";
import { ServerId } from "@aicommander/contracts";
import type { MonitoredServer } from "./monitor";

/**
 * Backend monitoring config, a JSON file referenced by AICOMMANDER_INFRA_CONFIG:
 *
 *   { "servers": [ { "id": "main", "displayName": "Main host",
 *                    "bridge": "unix:/run/aicommander-bridge/bridge.sock",
 *                    "tokenFile": "/run/secrets/bridge_token" } ] }
 *
 * The file holds a token *reference* (path), never the token itself.
 */
const ServerCfg = z.strictObject({
  id: ServerId,
  displayName: z.string().min(1).max(100),
  bridge: z.string().regex(/^(unix:\/\S+|tcp:[A-Za-z0-9.\-[\]:]+:\d{1,5})$/),
  tokenFile: z.string().startsWith("/"),
});
export const InfraConfig = z.strictObject({ servers: z.array(ServerCfg).max(64) });

export function parseBridgeAddress(a: string): MonitoredServer["endpoint"] {
  if (a.startsWith("unix:")) return { socketPath: a.slice(5) };
  const m = /^tcp:(.+):(\d+)$/.exec(a);
  if (!m) throw new Error("invalid bridge address");
  return { host: m[1]!.replace(/^\[|\]$/g, ""), port: Number(m[2]) };
}

export async function loadInfraConfig(file: string): Promise<MonitoredServer[]> {
  const cfg = InfraConfig.parse(JSON.parse(await readFile(file, "utf8")));
  const out: MonitoredServer[] = [];
  for (const s of cfg.servers) {
    const st = await stat(s.tokenFile);
    if ((st.mode & 0o027) !== 0) throw new Error(`token file for ${s.id} must not be world-readable or group-writable`);
    out.push({ id: s.id, displayName: s.displayName, endpoint: parseBridgeAddress(s.bridge), token: (await readFile(s.tokenFile, "utf8")).trim() });
  }
  return out;
}
