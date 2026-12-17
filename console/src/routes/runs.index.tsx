import { createFileRoute, Link } from "@tanstack/react-router";

import { RunsPanel } from "@/components/RunsPanel";

export const Route = createFileRoute("/runs/")({
  head: () => ({
    meta: [
      { title: "执行 · OPS·AI" },
      { name: "description", content: "机器上的任务执行记录与文件变更审批入口" },
      { property: "og:title", content: "执行 · OPS·AI" },
      { property: "og:description", content: "机器上的任务执行记录与文件变更审批入口" },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: RunsPage,
});

/**
 * Kept so existing links and bookmarks to /runs keep working. The execution
 * record now lives in the 日志 page (执行记录 view); this page renders the
 * same panel with a pointer there.
 */
function RunsPage() {
  return (
    <div className="h-full overflow-auto">
      <div className="mx-auto w-full max-w-[1200px] px-4 pb-16 pt-5 sm:px-6">
        <header className="min-w-0">
          <h1 className="text-xl font-semibold tracking-tight sm:text-2xl">执行</h1>
          <p className="mt-1 max-w-2xl text-[13px] leading-5 text-muted-foreground">
            每一次在机器上真实发生的变更都落在这里。带预览的任务在批准前会先给出文件级 diff。
            执行记录已并入{" "}
            <Link to="/logs" className="text-primary hover:underline">
              日志
            </Link>{" "}
            页的「执行记录」视图，这个地址继续可用。
          </p>
        </header>
        <div className="mt-4">
          <RunsPanel />
        </div>
      </div>
    </div>
  );
}
