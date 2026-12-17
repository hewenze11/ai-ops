import { createFileRoute } from "@tanstack/react-router";

import { RunDetailPage } from "@/components/RunDetail";

export const Route = createFileRoute("/runs/$id")({
  head: () => ({
    meta: [
      { title: "执行详情 · OPS·AI" },
      { name: "description", content: "查看变更集、文件 diff 并审批这次执行" },
      { property: "og:title", content: "执行详情 · OPS·AI" },
      { property: "og:description", content: "查看变更集、文件 diff 并审批这次执行" },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: RunDetailRoute,
});

function RunDetailRoute() {
  const { id } = Route.useParams();
  return <RunDetailPage id={id} />;
}
