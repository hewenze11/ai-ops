# 任务租约与未知执行处置

本页描述当前实现（服务端 schema 5）。核心原则：**租约过期不重派；过期后转为明确未知执行，最终结论仍由人下。**

## 任务租约

Agent 每次领取任务都会开一条租约：

- 租约字段：`lease_id`（等于 `claim_id`）、`claimed_at`、`expires_at`、`closed_at`。
- 有效期 `LEASE_SECONDS = 300`。
- 任务查询会返回租约状态：`expired`、`closed`，以及 `claim_count`、`lease_seconds`。
- 结果回传、取消、人工处置都会关闭租约。

### 为什么过期不自动重派

自动重派意味着把一条可能已经在目标机上跑过的命令再发一次。对 `rm`、`systemctl restart` 这类操作，重派的代价远高于"卡住等人看一眼"。所以当前实现：

后台租约巡检（`AI_OPS_LEASE_WATCH_ENABLED`，默认开启）发现租约过期且任务仍为 `claimed` 时，把它转为 `unknown`：

- 写入 `result.status=unknown`、`error_code=LEASE_EXPIRED_NO_RESULT`，关闭租约；
- 关联角色轮次进入 `blocked_unknown`，后续同角色任务不会越过它；
- 在 `task_controls` 记录 `lease.expired_unknown`，并写审计事件 `task.lease_expired_unknown`；
- 旧 Agent 之后补报的结果会因任务不再是 `claimed` 而返回 409，不会覆盖未知结论，也不会被重放。

`GET /api/v1/operator/attention` 仍会展示 `stale_leases`（明确标注"未重派"）和 `unknown_executions`。管理员必须用下面的未知处置接口给出结论；没有自动重试，也没有自动释放队列。

## 未知执行处置

`GET /api/v1/operator/attention`（管理员）汇总三类需要人看的东西：

```json
{
  "unknown_executions": [{"id": "...", "asset_id": "...", "role_id": "...", "payload": {}, "updated_at": 0}],
  "stale_leases": [{"task_id": "...", "asset_id": "...", "state": "claimed", "expired_for": 12.3, "note": "..."}],
  "offline_assets": [{"asset_id": "...", "silent_for": 41.0}]
}
```

处置接口（管理员）：

```
POST /api/v1/tasks/{task_id}/resolve
{"action": "confirm_succeeded" | "confirm_failed" | "abandon",
 "note": "至少3个字符的说明", "confirm_task_id": "<同一个 task_id>"}
```

- `confirm_succeeded`：人已核实执行成功 → 任务 `succeeded`，租约关闭，角色解除阻塞。
- `confirm_failed`：人已核实执行失败 → 任务 `failed`，角色轮次 `failed` 并带 `OPERATOR_CONFIRMED_FAILED`。
- `abandon`：**不声称成功也不声称失败** → 任务 `abandoned`，`result.status` 仍是 `unknown`，角色轮次 `completed`（解除阻塞），审计记录 `EXECUTION_ABANDONED_UNVERIFIED` 的语义通过 `task_controls` 与审计体现。这是"查明不了、但不想永远卡住"时的诚实出口。

规则：

- 只有 `unknown` 状态可以处置，其它状态返回 409；
- `confirm_task_id` 必须与路径一致，否则 422；
- `note` 至少 3 个字符（题目与审计都需要人话）；
- 处置写入 `task_controls`（逐条操作流水）与 `audit`（全局审计），actor 为 `admin`；
- 资产凭据读不到处置流水与 attention 列表（403）。

查询单个任务的处置记录：`GET /api/v1/tasks/{task_id}/controls`。

## 与取消的区别

| | 取消 | 未知处置 |
| --- | --- | --- |
| 适用状态 | queued / awaiting_approval / claimed（需 Agent 确认） | 仅 unknown |
| 断连时 | 不保证已停止 | 不适用 |
| 结论 | 明确"已请求停止" | 人给结论或明确搁置 |

`unknown` 不能用取消解除：取消不能替一个结果不明的执行下结论。

## 受控文件写入的真机恢复验收

在 Linux 原生 Agent 与独立控制面之间，对隔离文件注入两种故障（不触碰真实 Nginx）：

- **执行结果已落盘，回传被拒绝（HTTP 503）**：重启 Agent 后补报本地 `result_ready`，最终记录 `VERIFIED`。不重新执行补丁。
- **文件已写入，Agent 在形成最终结果前退出**：重启时本地任务仍是 `started`，Agent 回报 `AGENT_RESTART_EXECUTION_UNKNOWN`。原轮次进入 `blocked_unknown`，同角色下一条已批准的写任务在真实领单周期仍保持排队；管理员显式 `abandon` 后才放行，原任务不被改报成功或失败。

两种场景均核对了文件字节、inode 和修改时间未在重启后变化，Agent 日志只记录一次写入意图，控制面只记录一次最终结果。验收覆盖的是 Agent 进程重启，不代表断电持久性；Agent 永久失联时，过期租约由巡检转为 `unknown`，等管理员处置，不会自动重派。

## 积压风险与恢复建议

`unknown` 会**阻塞整条角色队列**（同一角色后续任务不执行）。如果一个角色连续出现多个 `unknown`，恢复流程偏重。建议：

- 尽快用 `GET /api/v1/operator/attention` 巡一次 `unknown_executions`，逐个处置；
- 对“确实无法确认”的先 `abandon` 解除阻塞（不谎报成败），避免队列长期积压；
- 这是**有意的安全取舍**：宁可卡住等人看一眼，也不自动重跑可能已执行过的变更命令。若高可用场景对阻塞时间敏感，需要的是“显式确认未执行并重排”的新通路（尚未实现）。
