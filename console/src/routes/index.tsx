import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/")({
  beforeLoad: () => {
    throw redirect({ to: "/machines" });
  },
  head: () => ({
    meta: [
      { title: "OPS·AI 运维平台" },
      { name: "description", content: "公司内部 AI 运维控制台" },
      { property: "og:title", content: "OPS·AI 运维平台" },
      { property: "og:description", content: "公司内部 AI 运维控制台" },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
});
