import type { ReactNode } from "react";

import type { Loadable } from "../lib/use-service";

/**
 * Consistent rendering for every reader-backed panel: the same spinner, the
 * same empty state, the same error text. Pages that each invented their own
 * loading treatment were the main reason demo code looked finished when it was
 * not — a page that says "暂无数据" while the request is still in flight reads
 * as "the feature is empty", not "still loading".
 */
export function Resource<T>({
  value,
  children,
  empty,
  emptyText = "暂无数据",
}: {
  value: Loadable<T>;
  children: (data: T) => ReactNode;
  empty?: (data: T) => boolean;
  emptyText?: string;
}) {
  if (value.status === "idle") {
    return <Notice>需要管理令牌。左侧输入令牌后自动加载。</Notice>;
  }
  if (value.status === "loading") {
    return <Notice>加载中…</Notice>;
  }
  if (value.status === "error") {
    return (
      <Notice tone={value.unauthorized ? "error" : "warn"}>
        {value.unauthorized ? "令牌无效或已被拒绝：" : "读取失败："}
        {value.message}
      </Notice>
    );
  }
  if (empty?.(value.data)) {
    return <Notice>{emptyText}</Notice>;
  }
  return <>{children(value.data)}</>;
}

export function Notice({ children, tone = "muted" }: { children: ReactNode; tone?: "muted" | "warn" | "error" }) {
  const color =
    tone === "error" ? "border-destructive/40 text-destructive" : tone === "warn" ? "border-warning/40 text-warning" : "border-border text-muted-foreground";
  return (
    <div className={`rounded-lg border border-dashed bg-card/50 px-4 py-6 text-center text-sm ${color}`}>
      {children}
    </div>
  );
}

export function unwrap<T>(value: Loadable<T>, fallback: T): T {
  return value.status === "ready" ? value.data : fallback;
}
