import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/_chat/projects/$environmentId/$projectId/knowledge/")({
  beforeLoad: ({ params }) => {
    throw redirect({
      to: "/projects/$environmentId/$projectId/knowledge/wiki",
      params: {
        environmentId: params.environmentId,
        projectId: params.projectId,
      },
      replace: true,
    });
  },
});
