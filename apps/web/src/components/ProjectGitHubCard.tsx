import { ProjectRepoPanel } from "./GitHub";

/** Placeholder until the per-project repository binding lands: the project's repository as read today. */
export function ProjectGitHubCard({ projectId }: { projectId: string }) {
  return <ProjectRepoPanel projectId={projectId} />;
}
