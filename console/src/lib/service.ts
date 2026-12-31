// Reads the AI Ops service and hands the console plain view models.
//
// The backend's vocabulary differs from the console's demo vocabulary on
// purpose-built points, so every mapping lives here rather than in components:
//
//   base_behavior (readonly|confirm|direct)  -> the three behaviour lanes
//   name-list kind (readonly|write|deny)     -> the three list slots
//   asset.connection_type (agent|ssh)        -> executor vs connector link
//
// Nothing in this file invents a value the service did not send. Where the
// service has no data the field stays empty and the UI says so, which is the
// difference between an empty console and a lying one.

import { api, ApiError } from "./api";

export type Behavior = "readonly" | "confirm" | "direct";
export type ListKind = "readonly" | "write" | "deny";

export const behaviorLabels: Record<Behavior, string> = {
  readonly: "只读",
  confirm: "审计",
  direct: "放行",
};

export const listKindLabels: Record<ListKind, string> = {
  readonly: "只读清单",
  write: "变更清单",
  deny: "禁止清单",
};

export type Mode = {
  id: string;
  name: string;
  description: string;
  base_mode: string | null;
  base_behavior: Behavior;
  builtin: boolean;
  forkable: boolean;
  readonly_list: string | null;
  write_list: string | null;
  deny_list: string | null;
};

export type NameListRule = { rule_id: string; action: string; hosts: string[]; note: string };

export type NameList = {
  id: string;
  kind: ListKind;
  name: string;
  version: number;
  parent_id: string | null;
  created_at: number;
  retired_at: number | null;
  rules: NameListRule[];
};

export type Bindings = Record<
  string,
  { readonly_list: string | null; write_list: string | null; deny_list: string | null }
>;

export type Health = {
  asset_id: string;
  connection_type: string;
  online: boolean;
  health_state: string;
  // The service sends a number (1 idle / 2 busy here / 3 busy elsewhere / 4 stale);
  // older builds sent words. Both are accepted, so the comparison never silently
  // fails the way `=== "busy"` did against numeric payloads.
  execution_state: number | string | null;
  state_history?: { at: number; state: string | null; source: string }[];
  // "ssh_on_demand" for SSH connectors: no heartbeat exists, so online/health_state
  // carry no meaning for them. Heartbeat-backed assets omit it or use another value.
  health_source?: string;
  // Seconds since the last heartbeat, measured by the service. Null/absent means
  // "no heartbeat to measure" (fresh asset, SSH, local) — which is not zero.
  // The console displays this number instead of subtracting from Date.now():
  // the operator's clock can be minutes off, and then the counter would
  // contradict the 在线/离线 badge right next to it.
  silent_for?: number | null;
  offline_ttl_seconds?: number;
  // The detector's own thresholds. The empty state states them, so it reads
  // them instead of repeating 90/300: retuning detection must not leave the
  // console claiming a window that is no longer in effect.
  offline_tiers_seconds?: { reminder: number; event: number };
};

/**
 * One vocabulary for machine kinds, shared by /machines and /machines/$id so a
 * host is never called one thing in the list and another in its detail.
 */
export const connectionTypeLabels: Record<string, string> = {
  ssh: "SSH 宿主机",
  agent: "执行器",
  local: "本机环境",
};

export function connectionTypeLabel(type: string): string {
  return connectionTypeLabels[type] ?? type;
}

/** SSH connectors are dialled on demand and never send heartbeats. */
export function isOnDemandSsh(health: Health | null | undefined, connectionType?: string): boolean {
  return (
    connectionType === "ssh" ||
    health?.connection_type === "ssh" ||
    health?.health_source === "ssh_on_demand"
  );
}

/**
 * 注册了、但从未上报过心跳的 Agent。
 *
 * `silent_for === null` 在 agent 上只有一种含义：服务端没有 `last_seen` 可以相减
 * —— 它一次都没有连上来。这和"静默 0 秒"是两件事，也和"刚刚失联"不同：
 * 失联至少有一个可以计时的起点，而它没有。页面不能把两种情况都说成「离线」，
 * 否则运维查不到到底是掉线了还是根本没配置通。
 */
export function neverReportedHeartbeat(health: Health | null | undefined): boolean {
  if (!health) return false;
  if (health.health_source !== "agent_heartbeat") return false;
  if (health.online) return false;
  return health.silent_for === null || health.silent_for === undefined;
}

/** 健康状态的中文说法。服务端给枚举，页面不能把 `offline` 直接摊到用户面前。 */
const healthStateLabels: Record<string, string> = {
  healthy: "正常",
  degraded: "告警",
  offline: "离线",
  disabled: "已停用",
  unknown: "未知",
};

export function healthText(health: Health | null | undefined, connectionType?: string): string {
  if (isOnDemandSsh(health, connectionType)) return "按需连接";
  if (!health) return "无数据";
  if (neverReportedHeartbeat(health)) return "从未上报心跳";
  return healthStateLabels[health.health_state ?? ""] ?? health.health_state ?? "—";
}

/**
 * 执行状态的编码是服务端定义的：1 空闲、2 本控制器正在工作、3 另一控制器在工作、
 * 4 心跳超过 30 秒没有更新、null 协议 1.2 之前不上报。页面以前把它们当字符串比
 * 对（`execution_state === "busy"`），永远不成立，于是任何机器都显示「空闲」。
 */
export function executionText(health: Health | null | undefined): string {
  if (!health) return "—";
  if (neverReportedHeartbeat(health)) return "—";
  switch (health.execution_state) {
    case 1:
    case "idle":
      return "空闲";
    case 2:
    case "busy":
      return "工作";
    case 3:
    case "waiting":
      return "被其他控制器占用";
    case 4:
    case "stale":
      return "状态已过期";
    default:
      return "—";
  }
}

/** Result of `POST /api/v1/assets/{id}/ssh/check`. */
export type SshCheck = { reachable: boolean };

export type Asset = {
  id: string;
  name: string;
  allowed_users: string[];
  notes: string;
  // "local" is the host the service itself runs on (connector_local). Any
  // other value the service may add later is still rendered, never dropped.
  connection_type: "agent" | "ssh" | "local" | (string & {});
  retired_at: number | null;
  account_notes: Record<string, string>;
  tags: string[];
  local_enabled: boolean | null;
  health: Health | null;
  // 当前这段沉默的账本（服务端在机器恢复心跳时清空），不是历史。
  // 历史看审计流，见 lib/offline.ts。
  offline_events?: import("./offline").OfflineEvent[];
};

export type Role = {
  id: string;
  name: string;
  prompt: string;
  has_prompt: boolean;
  retired_at: number | null;
};

export type RoleModel = {
  enabled: boolean;
  model: string;
  provider_mode: "inherit" | "independent";
  vision_enabled: boolean;
  base_url: string;
  max_model_steps: number | null;
  max_output_tokens: number;
  max_context_chars: number;
  api_key_configured: boolean;
};

export type TurnStep = { kind: string; text?: string; [key: string]: unknown };

export type Turn = {
  seq: number;
  id: string;
  role_id: string;
  source: string;
  mode: string;
  prompt: string;
  state: string;
  messages: { role: string; content: string }[];
  steps: TurnStep[];
  final_text: string | null;
  error_code: string | null;
  created_at: number;
  updated_at: number;
  model_steps: number;
  readonly_list: string | null;
  write_list: string | null;
  deny_list: string | null;
  wait: { handle: string; task_id: string; state: string; reason: string; deadline: number } | null;
  questions: unknown[];
  account_requests: unknown[];
  authorization_events: unknown[];
};

export type Inbox = {
  approvals: unknown[];
  questions: unknown[];
  account_requests: unknown[];
  sensitive_hits: unknown[];
  total: number;
  note: string;
};

export type Skill = {
  id: string;
  name: string;
  description?: string;
  format?: string;
  spec?: unknown;
  [key: string]: unknown;
};

export type Document = {
  id: string;
  name: string;
  intro?: string;
  content?: string;
  roles?: string[];
  readable?: boolean;
  writable?: boolean;
  trigger?: string;
  [key: string]: unknown;
};

export type CustomTask = {
  id: string;
  name: string;
  role_id: string;
  cron?: string;
  trigger?: string;
  prompt?: string;
  enabled: boolean;
  kind?: string;
  [key: string]: unknown;
};

export type Overview = {
  counts: Record<string, number>;
  notices: string[];
};

export type AuditEvent = {
  seq: number;
  event: string;
  entity_id: string;
  actor: string;
  details: Record<string, unknown>;
  created_at: number;
};

// ---------------------------------------------------------------- execution runs
//
// An execution run is one concrete machine change: the payload says what will
// happen and the previews carry the real before/after diff read off the target
// host. Nothing here is renamed: the console shows the service's own state
// names, error codes and sha256 values so an operator can cross-check them
// against the host.

export const RUN_STATES = [
  "queued",
  "claimed",
  "previewing",
  "awaiting_approval",
  "succeeded",
  "failed",
  "cancelled",
  "unknown",
] as const;

export type RunState = (typeof RUN_STATES)[number];

/** One entry of `payload.steps`; `params` is whatever the action needs. */
export type RunStep = {
  action: string;
  program?: string | null;
  args?: string[] | null;
  params?: Record<string, unknown> | null;
  [key: string]: unknown;
};

export type RunPayload = {
  asset_id?: string | null;
  run_as?: string | null;
  reason?: string | null;
  preview?: boolean;
  steps?: RunStep[] | null;
  /** The hash the service binds an approval to; verified patches need it verbatim. */
  approval?: { payload_sha256?: string | null; result_sha256?: string | null } | null;
  [key: string]: unknown;
};

export type ChangeReportEntry = {
  step?: number | string;
  action?: string;
  status?: string;
  exit_code?: number | null;
  output?: string;
  [key: string]: unknown;
};

export type RunResult = {
  status?: string;
  exit_code?: number | null;
  stdout?: string;
  stderr?: string;
  error_code?: string | null;
  change_report?: ChangeReportEntry[] | null;
  [key: string]: unknown;
};

export type RunTask = {
  id: string;
  role_id: string;
  asset_id: string;
  state: RunState | (string & {});
  payload: RunPayload | null;
  result: RunResult | null;
  previewed: boolean;
  turn_id: string | null;
  created_at: number;
  updated_at: number;
};

/** A real before/after file read from the target host, in unified diff form. */
export type RunPreview = {
  step_index: number;
  path: string;
  base_sha256: string | null;
  result_sha256: string | null;
  diff: string;
  added: number | null;
  removed: number | null;
  file_mode: string | null;
  file_size: number | null;
  truncated: boolean;
};

export type RunTaskDetail = RunTask & { previews?: RunPreview[] | null };

// ---------------------------------------------------------------- readers

export const readModes = () => api.get<Mode[]>("/api/v1/modes");
export const readMode = (id: string) => api.get<Mode>(`/api/v1/modes/${encodeURIComponent(id)}`);
export const readNameLists = () => api.get<NameList[]>("/api/v1/name-lists");
export const readBindings = () => api.get<Bindings>("/api/v1/name-list-bindings");
export const readAssets = () => api.get<Asset[]>("/api/v1/assets");
/** Live and archived assets together: name lookups in logs and the archived section of /machines. */
export const readAllAssets = () => api.get<Asset[]>("/api/v1/assets", { include_retired: true });
export const readAsset = (id: string) => api.get<Asset>(`/api/v1/assets/${encodeURIComponent(id)}`);
export const readRoles = () => api.get<Role[]>("/api/v1/roles");
/** Live and archived roles together, so the chat sidebar can list what was archived. */
export const readAllRoles = () => api.get<Role[]>("/api/v1/roles", { include_retired: true });
export const readRole = (id: string) => api.get<Role>(`/api/v1/roles/${encodeURIComponent(id)}`);
export const readRoleModel = (id: string) =>
  api.get<RoleModel>(`/api/v1/roles/${encodeURIComponent(id)}/model`);
export const readTurns = (roleId: string, limit = 50) =>
  api.get<Turn[]>(`/api/v1/roles/${encodeURIComponent(roleId)}/turns`, { limit });
export const readTurn = (id: string) => api.get<Turn>(`/api/v1/turns/${encodeURIComponent(id)}`);
export const readInbox = () => api.get<Inbox>("/api/v1/inbox");
export const readSkills = () => api.get<Skill[]>("/api/v1/skills");
export const readDocuments = () => api.get<Document[]>("/api/v1/documents");
export const readCustomTasks = () => api.get<CustomTask[]>("/api/v1/custom-tasks");
export const readOverview = () => api.get<Overview>("/api/v1/console/overview");
export const readAudit = (limit = 100) => api.get<AuditEvent[]>("/api/v1/audit", { limit });

export const readRuns = () => api.get<RunTask[]>("/api/v1/console/tasks");
export const readRun = (id: string) =>
  api.get<RunTaskDetail>(`/api/v1/tasks/${encodeURIComponent(id)}`);

export type RuntimeModel = {
  worker_running: boolean;
  provider_configured: boolean;
  default_model: string;
  provider_scope: string;
  configuration_help: string;
};

export const readRuntimeModel = () => api.get<RuntimeModel>("/api/v1/runtime/model");

// ---------------------------------------------------------------- writers

export const createRole = (body: { id: string; name: string; prompt?: string }) =>
  api.post<Role>("/api/v1/roles", body);

/**
 * Console role creation: the role and its own provider (base_url / model /
 * api_key) commit in one transaction. New roles are always
 * `provider_mode: "independent"`; there is no inherit-the-global path here.
 */
export type IndependentModel = {
  provider_mode: "independent";
  enabled: boolean;
  base_url: string;
  model: string;
  api_key?: string;
};

export const createConsoleRole = (body: { id: string; name: string; model: IndependentModel }) =>
  api.post<{ id: string; name: string }>("/api/v1/console/roles", body);

export const updateRole = (id: string, body: { name?: string; prompt?: string }) =>
  api.put<Role>(`/api/v1/roles/${encodeURIComponent(id)}`, body);

export const retireRole = (id: string) =>
  api.del<unknown>(`/api/v1/roles/${encodeURIComponent(id)}`);

/**
 * One machine's lifecycle record. `retire` is null for an asset that was never
 * archived; the service keeps the note and actor of the last archive there.
 */
export type AssetLifecycle = {
  asset_id: string;
  retired: boolean;
  retired_at: number | null;
  retire: {
    asset_id: string;
    retired_at: number | null;
    retired_by: string | null;
    retire_note: string | null;
    purge_after: number | null;
  } | null;
  offline_events: {
    id: string;
    asset_id: string;
    silent_for: number;
    last_seen: number | null;
    emitted_at: number;
    delivered: number;
    tier: string;
  }[];
};

export const readAssetLifecycle = (id: string) =>
  api.get<AssetLifecycle>(`/api/v1/assets/${encodeURIComponent(id)}/lifecycle`);

/** Archive a machine: hidden from the inventory, every historical fact kept, undoable. */
export const retireAsset = (id: string, note = "") =>
  api.post<{ asset_id: string; retired: boolean; history_retained: boolean }>(
    `/api/v1/assets/${encodeURIComponent(id)}/retire`,
    { note },
  );

/** Undo an archive. 409 when the asset is not retired. */
export const unretireAsset = (id: string) =>
  api.post<{ asset_id: string; retired: boolean }>(
    `/api/v1/assets/${encodeURIComponent(id)}/unretire`,
  );

/**
 * Permanently delete a machine and its dependent rows. The service requires
 * `confirm_asset_id` to echo the path id, and refuses with 409 while the asset
 * still has unresolved executions.
 */
export const purgeAsset = (id: string, confirmAssetId: string) =>
  api.post<{ asset_id: string; purged: boolean; counts: Record<string, number> }>(
    `/api/v1/assets/${encodeURIComponent(id)}/purge`,
    { confirm_asset_id: confirmAssetId },
  );

export const saveRoleModel = (
  id: string,
  body: Partial<RoleModel> & { api_key?: string; clear_api_key?: boolean },
) => api.put<RoleModel>(`/api/v1/roles/${encodeURIComponent(id)}/model`, body);

export const forkMode = (
  id: string,
  body: {
    name: string;
    description?: string;
    readonly_list?: string | null;
    write_list?: string | null;
    deny_list?: string | null;
  },
) => api.post<Mode>(`/api/v1/modes/${encodeURIComponent(id)}/fork`, body);

export const deleteMode = (id: string) =>
  api.del<unknown>(`/api/v1/modes/${encodeURIComponent(id)}`);

/** Built-in modes only: the binding table the engine snapshots per turn. */
export const saveBinding = (
  mode: string,
  body: { readonly_list?: string | null; write_list?: string | null; deny_list?: string | null },
) => api.put<Bindings>(`/api/v1/name-list-bindings/${encodeURIComponent(mode)}`, body);

/**
 * Derived modes: PUT /modes/{id} replaces name, description AND the three list
 * slots together (absent slot = null), so callers must always send the full
 * triple or they unbind lists by accident.
 */
export const saveDerivedMode = (
  id: string,
  body: {
    name: string;
    description: string;
    readonly_list: string | null;
    write_list: string | null;
    deny_list: string | null;
  },
) => api.put<Mode>(`/api/v1/modes/${encodeURIComponent(id)}`, body);

// ---------------------------------------------------------------- name lists

export type RuleDraft = { rule_id: string; action: string; hosts: string[]; note: string };

export const createNameList = (body: { kind: ListKind; name: string; rules: RuleDraft[] }) =>
  api.post<NameList>("/api/v1/name-lists", body);

/** Edit = fork: the old version stays readable, the new one gets version+1. */
export const forkNameList = (id: string, body: { name?: string; rules?: RuleDraft[] }) =>
  api.post<NameList>(`/api/v1/name-lists/${encodeURIComponent(id)}/fork`, body);

export type ListCheck = {
  list_id: string;
  deny_list: string | null;
  rule_count: number;
  dead_rules: {
    rule_id: string;
    action: string;
    scope: string;
    covered_by: string;
    [k: string]: unknown;
  }[];
  overlaps: {
    action: string;
    allow_rule: string;
    deny_rule: string;
    hosts_affected: string[];
    [k: string]: unknown;
  }[];
  [key: string]: unknown;
};

export const checkNameList = (id: string) =>
  api.post<ListCheck>(`/api/v1/name-lists/${encodeURIComponent(id)}/check`, {});

export type BindingImpact = {
  mode: string;
  affected_trigger_count: number;
  running_turns_unaffected: number;
  warning: string | null;
  [key: string]: unknown;
};

export const readBindingImpact = (mode: string) =>
  api.get<BindingImpact>("/api/v1/name-list-bindings/impact", { mode });

// ---------------------------------------------------------------- logs

export const LOG_KINDS = ["task", "trigger", "alarm", "audit", "output", "heartbeat"] as const;
export type LogKind = (typeof LOG_KINDS)[number];

export const logKindLabels: Record<LogKind, string> = {
  task: "任务",
  trigger: "触发",
  alarm: "告警",
  audit: "审计",
  output: "命令输出",
  heartbeat: "心跳",
};

export type LogItem = {
  id: string;
  kind: LogKind;
  timestamp: number;
  role_id: string | null;
  asset_id: string | null;
  entity_id: string | null;
  event: string;
  summary: string;
  details: Record<string, unknown>;
};

export type LogPage = { items: LogItem[]; next_before: string | null };

export const readLogs = (query: {
  kind?: string;
  role_id?: string;
  asset_id?: string;
  before?: string;
  limit?: number;
}) =>
  api.get<LogPage>("/api/v1/logs", {
    kind: query.kind || "all",
    role_id: query.role_id || undefined,
    asset_id: query.asset_id || undefined,
    before: query.before,
    limit: query.limit ?? 200,
  });

export type HeartbeatItem = {
  id: string;
  asset_id: string;
  asset_name: string | null;
  timestamp: number;
  observed_at: number;
  state_code: number | null;
  state_label: string;
  state_known: boolean;
  derived: boolean;
  controller: string | null;
  busy_by: string | null;
  protocol: string | null;
  source: string;
};

export type HeartbeatPage = {
  items: HeartbeatItem[];
  next_before: string | null;
  retention_hours: number;
  ttl_seconds: number;
};

export const readHeartbeatLogs = (query: { asset_id?: string; before?: string; limit?: number }) =>
  api.get<HeartbeatPage>("/api/v1/logs/heartbeats", {
    asset_id: query.asset_id || undefined,
    before: query.before,
    limit: query.limit ?? 200,
  });

export type LogGroup = {
  id: string;
  last_seq: number;
  started_at: number;
  updated_at: number;
  event_count: number;
  turn_id: string | null;
  task_id: string | null;
  role_id: string | null;
  day: string;
  error_events: number;
  summary: string;
  state?: string | null;
};

export type LogGroupPage = {
  items: LogGroup[];
  next_before: string | null;
  timezone: string;
  snapshot_seq: number;
};

export const readLogGroups = (query: {
  role_id?: string;
  day?: string;
  before?: string;
  limit?: number;
}) =>
  api.get<LogGroupPage>("/api/v1/logs/groups", {
    role_id: query.role_id || undefined,
    day: query.day || undefined,
    before: query.before,
    limit: query.limit ?? 30,
  });

export type GroupEvent = AuditEvent & {
  turn_id: string | null;
  role_id: string | null;
  task_id: string | null;
  day: string;
};

export const readLogGroupEvents = (groupId: string, after = 0) =>
  api.get<{ items: GroupEvent[]; next_after: number | null }>(
    `/api/v1/logs/groups/${encodeURIComponent(groupId)}/events`,
    { after, limit: 200 },
  );

// ---------------------------------------------------------------- credentials

export type CredentialHandle = {
  id: string;
  asset_id: string;
  name: string;
  note: string;
  source: string;
  kind: string;
  created_at: number;
  last_seen_at: number;
  dismissed: number | boolean;
  dismissed_reason: string | null;
};

export const credentialKindLabels: Record<string, string> = {
  connector: "登录凭证",
  pattern: "内容匹配",
  path: "路径规则",
  file: "文件",
};

/** Detail route id: a handle is keyed by (asset, id), so both go in the URL. */
export const credentialRouteId = (item: Pick<CredentialHandle, "asset_id" | "id">) =>
  `${item.asset_id}~${item.id}`;

export const readCredentials = () =>
  api.get<{ items: CredentialHandle[]; counts_by_asset: Record<string, number>; note: string }>(
    "/api/v1/credentials",
  );

export const readAssetCredentials = (assetId: string) =>
  api.get<{ items: CredentialHandle[] }>(
    `/api/v1/assets/${encodeURIComponent(assetId)}/credentials`,
    { include_dismissed: true },
  );

export const annotateCredential = (
  assetId: string,
  id: string,
  body: { name?: string; note?: string },
) =>
  api.put<CredentialHandle>(
    `/api/v1/assets/${encodeURIComponent(assetId)}/credentials/${encodeURIComponent(id)}`,
    body,
  );

export const readCredentialHistory = (assetId: string, id: string) =>
  api.get<{ seq: number; event: string; actor: string; detail: string; created_at: number }[]>(
    `/api/v1/assets/${encodeURIComponent(assetId)}/credentials/${encodeURIComponent(id)}/history`,
  );

export type AssetConnection = {
  connection_type: string;
  ssh_host?: string;
  ssh_port?: number;
  ssh_user?: string;
  ssh_auth_kind?: string;
  ssh_host_key_pinned?: boolean;
};

export const readAssetConnection = (assetId: string) =>
  api.get<AssetConnection>(`/api/v1/assets/${encodeURIComponent(assetId)}/connection`);

/**
 * Dials the SSH connector's host right now. On-demand connectors have no
 * heartbeat, so this is the only truthful signal about reachability — the
 * operator asks, we try, and we report what happened.
 */
export const checkAssetSsh = (assetId: string) =>
  api.post<SshCheck>(`/api/v1/assets/${encodeURIComponent(assetId)}/ssh/check`);

// ---------------------------------------------------------------- black box
//
// The agent keeps a short spool of what the machine was doing, so the control
// plane can still answer "what happened right before it went silent" after the
// fact. Samples are keyed by the agent's own `seq`; a missing seq is a real
// hole in the record and is sent back verbatim in `gap_ranges`, so the UI can
// break the line instead of drawing a straight one across it.

export type BlackBoxSample = {
  seq: number;
  /** Machine clock (epoch seconds). */
  at: number;
  /** When the control plane actually received it; back-fill can be much later. */
  received_at: number;
  load1: number;
  mem_used_pct: number;
  uptime_s: number;
  /** "idle" or "account:task" (e.g. "root:build"). */
  activity: string;
};

/** The snapshot attached to a crash event; absent when the host restarted. */
export type BlackBoxLastSample = {
  load1: number;
  mem_used_pct: number;
  uptime_s: number;
  activity: string;
};

export type BlackBoxEventDetail = {
  boot_id_changed?: boolean;
  last_sample?: BlackBoxLastSample | null;
  /** dmesg tail; may be missing or empty. */
  kernel_tail?: string[];
  [key: string]: unknown;
};

/** "agent_killed" (process died, host still alive) or "host_restarted". */
export type BlackBoxEvent = {
  seq: number;
  at: number;
  received_at: number;
  kind: string;
  detail?: BlackBoxEventDetail | null;
};

export type BlackBoxCrash = {
  kind: string;
  crashed_at: number;
  received_at: number;
  delivered: number;
};

export type BlackBoxView = {
  spool_id?: string;
  samples: BlackBoxSample[];
  events: BlackBoxEvent[];
  /** Crash records; absent (not empty) in the no-data shape. */
  crashes?: BlackBoxCrash[];
  samples_seen: number;
  /** Inclusive `[from, to]` seq ranges that never arrived. */
  gap_ranges?: [number, number][];
  oldest_seq?: number;
  newest_seq?: number;
  /** Seconds since the last sample was received — computed server-side. */
  silent_for?: number;
  last_sample_at?: number | null;
};

/**
 * One asset's spool tail. Read-only: the console never writes here, and an
 * empty body means "no record", never "all good".
 */
export const readAssetBlackbox = (id: string) =>
  api.get<BlackBoxView>(`/api/v1/assets/${encodeURIComponent(id)}/blackbox`, { limit: 60 });

export const sendMessage = (
  roleId: string,
  body: {
    text: string;
    idempotency_key: string;
    mode: string;
    execution_users?: string[];
  },
) =>
  api.post<{ turn_id: string; state: string; duplicate: boolean }>(
    `/api/v1/roles/${encodeURIComponent(roleId)}/messages`,
    body,
  );

export const cancelTurn = (id: string) =>
  api.post<unknown>(`/api/v1/turns/${encodeURIComponent(id)}/cancel`);

export const answerQuestion = (turnId: string, questionId: string, answer: unknown) =>
  api.post<unknown>(
    `/api/v1/turns/${encodeURIComponent(turnId)}/questions/${encodeURIComponent(questionId)}/answer`,
    answer,
  );

export type ApproveTaskBody = {
  reason?: string;
  payload_sha256?: string;
  result_sha256?: string;
};

export const approveTask = (taskId: string, body: ApproveTaskBody = {}) =>
  api.post<unknown>(`/api/v1/tasks/${encodeURIComponent(taskId)}/approve`, body);

export const rejectTask = (taskId: string, reason: string) =>
  api.post<unknown>(`/api/v1/tasks/${encodeURIComponent(taskId)}/reject`, { reason });

export const answerAccountRequest = (turnId: string, requestId: string, body: unknown) =>
  api.post<unknown>(
    `/api/v1/turns/${encodeURIComponent(turnId)}/account-requests/${encodeURIComponent(requestId)}/answer`,
    body,
  );

export const unlockSensitiveHit = (hitId: string) =>
  api.post<unknown>(`/api/v1/sensitive-hits/${encodeURIComponent(hitId)}/unlock`);

// ---------------------------------------------------------------- helpers

export function isUnauthorized(error: unknown): boolean {
  return error instanceof ApiError && error.kind === "unauthorized";
}

export function errorText(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  return String(error);
}

/** Behaviour of a turn's mode, for the "this turn ran as X" line. */
export function behaviorOfTurn(modes: Mode[], modeId: string): Behavior {
  const found = modes.find((mode) => mode.id === modeId);
  return found?.base_behavior ?? "readonly";
}

export function modeLabel(modes: Mode[], modeId: string): string {
  return modes.find((mode) => mode.id === modeId)?.name ?? modeId;
}

/** List ids currently bound to a mode, resolved to list objects. */
export function listsForMode(lists: NameList[], bindings: Bindings, modeId: string) {
  const bound = bindings[modeId];
  const pick = (id: string | null | undefined) =>
    id ? (lists.find((l) => l.id === id) ?? null) : null;
  return {
    readonly: pick(bound?.readonly_list),
    write: pick(bound?.write_list),
    deny: pick(bound?.deny_list),
  };
}

export function formatTime(value: number | null | undefined): string {
  if (!value) return "—";
  const date = new Date(value * 1000);
  if (Number.isNaN(date.getTime())) return "—";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function relativeTime(value: number | null | undefined): string {
  if (!value) return "—";
  const seconds = Math.floor(Date.now() / 1000 - value);
  if (seconds < 5) return "刚刚";
  if (seconds < 60) return `${seconds} 秒前`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟前`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} 小时前`;
  return `${Math.floor(seconds / 86400)} 天前`;
}
