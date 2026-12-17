import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/_chat/projects/$environmentId/$projectId/knowledge/")({
  beforeLoad: ({ params }) => {
    throw redirect({
      to: "/projects/$environmentId/$projectId/knowledge/memory",
      params: {
        environmentId: params.environmentId,
        projectId: params.projectId,
      },
      replace: true,
    });
  },
});
