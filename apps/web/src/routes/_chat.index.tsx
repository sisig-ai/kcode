import { createFileRoute } from "@tanstack/react-router";

import { HomePage } from "../components/home/HomePage";
import { HostedEmptyState } from "../components/HostedEmptyState";
import { NoProjectsHero } from "../components/NoProjectsHero";
import { useAllEnvironmentShellsBootstrapped, useProjects } from "../state/entities";
import { useEnvironments } from "../state/environments";

function ChatIndexRouteView() {
  const { authGateState } = Route.useRouteContext();
  const { environments, isReady } = useEnvironments();

  if (authGateState.status === "hosted-static") {
    if (!isReady) return null;
    if (environments.length === 0) return <HostedEmptyState />;
  }

  return <IndexHome />;
}

function IndexHome() {
  const projects = useProjects();
  const bootstrapped = useAllEnvironmentShellsBootstrapped();
  const hasActiveProject = projects.some((project) => project.archivedAt == null);

  // A pending environment cannot prove the workspace is empty.
  if (!hasActiveProject) return bootstrapped ? <NoProjectsHero /> : null;
  return <HomePage />;
}

export const Route = createFileRoute("/_chat/")({
  component: ChatIndexRouteView,
});
