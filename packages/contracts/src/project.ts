import { z } from "zod";
import { DisplayText, SchemaVersion, Timestamp } from "./common";
import { ProjectId } from "./ids";

export const ProjectStatus = z.enum(["active", "paused", "archived"]);
export type ProjectStatus = z.infer<typeof ProjectStatus>;

/**
 * Pointer to where a project's authoritative instructions/source live. The
 * platform imports read-only references; it never becomes the owner of them.
 * GUESS: kinds and fields. `readOnly` is a literal so a write-capable source
 * cannot be expressed until that is deliberately designed and approved.
 */
export const SourceRef = z.strictObject({
  kind: z.enum(["git", "workspace"]),
  uri: z.string().min(1).max(2048),
  readOnly: z.literal(true),
});
export type SourceRef = z.infer<typeof SourceRef>;

export const ProjectSlug = z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/, "invalid slug");

export const Project = z.strictObject({
  schemaVersion: SchemaVersion,
  id: ProjectId,
  name: DisplayText(120),
  slug: ProjectSlug,
  description: DisplayText(2000).optional(),
  status: ProjectStatus,
  sourceRefs: z.array(SourceRef).max(16),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type Project = z.infer<typeof Project>;

/** Input accepted by the create-project command. */
export const CreateProjectInput = z.strictObject({
  name: Project.shape.name,
  slug: ProjectSlug,
  description: Project.shape.description,
  sourceRefs: z.array(SourceRef).max(16).default([]),
});
export type CreateProjectInput = z.input<typeof CreateProjectInput>;
