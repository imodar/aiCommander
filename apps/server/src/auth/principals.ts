import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { type ActorRef, ActorRef as ActorRefSchema, ProjectId, type ProjectId as ProjectIdT } from "@aicommander/contracts";
import { z } from "zod";

export type Scope = "read" | "write" | "admin";

/** The authenticated identity attached to a request. */
export interface Principal {
  actor: ActorRef;
  /** "*" = every project. */
  projects: "*" | ReadonlySet<ProjectIdT>;
  scopes: ReadonlySet<Scope>;
  via: "cookie" | "bearer";
}

export function canAccessProject(p: Principal, projectId: ProjectIdT): boolean {
  return p.projects === "*" || p.projects.has(projectId);
}

export function ownerPrincipal(actor: ActorRef): Principal {
  return { actor, projects: "*", scopes: new Set<Scope>(["read", "write", "admin"]), via: "cookie" };
}

/*
 * Service principals: non-human callers (the agent bridge, the MCP endpoint).
 * The file holds only SHA-256 digests of high-entropy bearer tokens, never
 * tokens. It must be a regular file not readable by group/other.
 *
 * [{ "actor": {"kind":"service","id":"agent-bridge"}, "tokenSha256": "<hex>",
 *    "projects": "*" | ["prj_..."], "scopes": ["read","write"] }]
 */
const ServicePrincipalEntry = z.strictObject({
  actor: ActorRefSchema.refine((a) => a.kind !== "owner", "service principals cannot be owners"),
  tokenSha256: z.string().regex(/^[0-9a-f]{64}$/),
  projects: z.union([z.literal("*"), z.array(ProjectId).max(256)]),
  // "admin" is reserved for the owner.
  scopes: z.array(z.enum(["read", "write"])).min(1).max(2),
});
const ServicePrincipalsFile = z.array(ServicePrincipalEntry).max(64);

export const TOKEN_PREFIX = "aic_";

export function newServiceToken(): { token: string; sha256: string } {
  const token = TOKEN_PREFIX + randomBytes(32).toString("base64url");
  return { token, sha256: sha256Hex(token) };
}

function sha256Hex(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

export class ServicePrincipals {
  private constructor(private readonly entries: Array<{ digest: Buffer; principal: Principal }>) {}

  static empty(): ServicePrincipals {
    return new ServicePrincipals([]);
  }

  static async load(file: string): Promise<ServicePrincipals> {
    const st = await stat(file);
    if (!st.isFile()) throw new Error("service principals file is not a regular file");
    if ((st.mode & 0o077) !== 0) throw new Error("service principals file must not be readable by group or others (chmod 600)");
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new Error("service principals file must be owned by the server user");
    return ServicePrincipals.fromJson(JSON.parse(await readFile(file, "utf8")));
  }

  static fromJson(json: unknown): ServicePrincipals {
    const parsed = ServicePrincipalsFile.parse(json);
    const ids = new Set<string>();
    const entries = parsed.map((e) => {
      if (ids.has(e.actor.id)) throw new Error(`duplicate service principal id ${e.actor.id}`);
      ids.add(e.actor.id);
      return {
        digest: Buffer.from(e.tokenSha256, "hex"),
        principal: {
          actor: e.actor,
          projects: e.projects === "*" ? ("*" as const) : new Set(e.projects as ProjectIdT[]),
          scopes: new Set<Scope>(e.scopes),
          via: "bearer" as const,
        },
      };
    });
    return new ServicePrincipals(entries);
  }

  /** Configured principals without their digests, for display. */
  list(): Principal[] {
    return this.entries.map((e) => e.principal);
  }

  authenticate(token: string): Principal | null {
    if (!token.startsWith(TOKEN_PREFIX) || token.length > 200) return null;
    const digest = Buffer.from(sha256Hex(token), "hex");
    let found: Principal | null = null;
    // Compare against every entry so timing does not reveal which one matched.
    for (const e of this.entries) if (timingSafeEqual(e.digest, digest)) found = e.principal;
    return found;
  }
}
