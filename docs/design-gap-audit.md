# 原设计 vs 当前实现：逐项对照（2026-12-08）

对照对象：

- `docs/readonly-and-authorization.md`（51 节，主设计）
- `docs/concurrency-and-waiting.md`、`docs/host-down-resilience.md`、`docs/file-change-preview.md`、
  `docs/impl-plan-authorization.md`、`docs/backup.md`、`docs/credentials.md`、`docs/scrubbing.md`、`docs/ROADMAP.md`
- 产品侧：`ai-ops-web`（官网）、`ai-ops-web-admin`（官网后台）、`deploy/install.sh`

判定口径：**代码 + 表 + 测试**三样都找得到才算「完成」；只有设计文档的算「未做」；
设计里写明「本期不做 / 刻意不做」的单独列出，不算欠账。

---

## 一、已完成

### 执行底座（ROADMAP P0/P1）
- 协议、任务、持久化队列、事务审计；多步骤轮次与受控工具循环（`turns.py`）。
- 心跳与在线状态（`heartbeat_telemetry.py`，`heartbeat_samples` / `agent_presence`）。
- 取消（请求 + Agent 确认，unknown 不可解除）、租约（`leases.py`，仅观测不重派）。
- 输出归档：分块、摘要、字节下载、超限标记（`output_archives` / `output_chunks`）。
- 保留与磁盘配额（`retention.py`，时间窗 + 字节预算 + 保留下限，只清 finalized）。
- cgroup v2 后代清理（`cgroup.kill`，真机验证 setsid 逃逸进程可回收，不可写时降级进程组）。
- 备份/恢复（`backup.py` + `backup_cli.py`：在线快照、integrity_check、sha256 边车、恢复前校验、`.pre-restore` 回退）。
- 脱敏（`scrubbing.py`：PEM/Authorization/URL 凭据/具名密钥/供应商令牌，入库前处理；原始归档不改写）。
- 凭据轮换（agent token 轮换 + 重叠宽限期；admin token 每次重读文件，替换即轮换）。
- systemd 安装/升级/卸载（`deploy/install.sh`）。

### 连接器
- Agent（Linux 原生用户执行）、SSH（`connector_ssh.py`，主机公钥 RejectPolicy 严格校验，不 TOFU）、
  本机（`connector_local.py`，复用同一套任务/租约/白名单/审计）。

### 四道闸（§3–§7、§39、§41–§48、§51）
- 闸1 模式锁定（`modes.py`，`execution_modes` / `mode_bindings`，内置模式不可改）。
- 闸2 只读通道（`readonly_tools.py`：模型只选**专用工具 + 结构化参数**，服务端翻译成 program+argv，
  Agent 侧 execve 时再独立校验一次；全链路无 `sh -c`；解释器/`find`/`curl` 等在 FORBIDDEN_PROGRAMS）。
- 闸3 变更集（`actions.py`，`MAX_ACTIONS`，`NEVER_AUTO`，越界拒绝）。
- 闸4 审批（`awaiting_approval` → approve → 队列；`auto_approvable` 白名单内才免审批）。
- 黑白名单与模式绑定（`namelists.py` / `namelist_checks.py` / `blocked_kinds.py`，名单有版本）。
- 账号与授权（`account_grants.py` / `authority.py` / `turn_authority.py`，本轮授权服务端固定）。
- 凭证（`connector_secrets.py` / `credential_handles.py` / `reveal_secret`：句柄化、明文唯一展示面、事件审计）。
- 敏感命中与弹卡放行（`sensitive.py`，`sensitive_hits` / `account_requests`，人工确认后可继续）。

### 并发与等待（`concurrency-and-waiting.md`）
- Agent 侧槽位（默认 4，本地配置）、`read_many` 扇出、`start_task`/`check_task` 等待原语、
  同轮次只读 FIFO。规则：只读×只读并行，其余串行。

### 控制面
- 治理控制台（`/governance`：收件箱四类卡片 / 名单与模式 / 凭证库 / 审计）——`governance-console-api.md`。
- 新前端（TanStack Start，systemd 独立进程，`/api/*` 由 `src/server.ts` 转发）：
  首页/机器/任务/凭证/文档/日志/Skills/高级。
- 旧零依赖控制台（聊天/资产/Skills/文档/日志/定制任务/AI权限/凭证库）保留可用。

### 记忆、Skill、搜索、告警
- 按天分层记忆 + 角色隔离 + 运维编辑钉住（`memory.py` / `memory_worker.py`）。
- Skills 注入与管理（数据不是代码，不授予权限）、导入（`skill_import.py`）。
- web_search / fetch_page（`search.py`，自建 SearXNG 或 Brave）。
- 告警日志 + 结论外推（`alarms.py` / `alert_notify.py`，飞书/钉钉/企微/Slack/Discord/通用，SSRF 防护，深链回指）。

### 文件变更（`file-change-preview.md`）
- 阶段 1：`file.patch`（base 哈希绑定、唯一上下文、≤20 条、单条 ≤256KB）、备份、原子写、
  属性还原失败即放弃；SSH 侧 `__builtin_*` 走 SFTP（修正了「SSH 上 file.write 从未成功」的旧 bug）。
- 阶段 2：预览闸门（`previewing` → 主机端算 diff → `awaiting_approval` → 批准后才执行；
  三条 fail-closed：路径/base 不符 409、报成功但无 diff 409、连接器侧 `PREVIEW_INVALID`）。

### 产品侧
- 官网（`ai-ops-web`）：产品/部署（教程+安装包+地区）/课程/Skills/账户，中英双语。
- 官网后台（`ai-ops-web-admin`）：目录、课程、分发包、订单与权益（`commerce.py`：不可变价格、幂等支付事件、
  权益投影；**不内置真实支付适配器**）、认证、媒体、readiness。
- 一键部署：`install.sh` + 镜像 tar.gz（v0.1.3 资产齐全，含 sha256）。

---

## 二、未完成

> 本节于 2026-12-10 重新核对过源码与真机，把「已经做完但这里还写着 ❌」的逐条改掉。
> 现在的结论：**没做完的是 TLS、BMC 带外、联邦实现三块，其中两块卡在外部条件上。**

### A. 设计里排期了但没做

1. **宕机应对（`host-down-resilience.md`）——5 步完成 4 步**
   - ✅ 第 1 步：install.sh 资源保护（容器走 cgroup：`oom_score_adj=-900`、`mem_reservation=64m`、
     `cpu_shares=2432`、blkio weight 30；宿主安装写真正的 systemd 指令；两者都有 `--no-hardening`）。
   - ✅ 第 2 步：Agent 黑匣子（SQLite spool、15 秒一条、2400 条上限、序号跨会话连续、
     只推进游标不删本地、按 boot_id 区分 `host_restarted` / `agent_killed`）。
   - ✅ 第 3 步：`GET /api/v1/assets/{id}/blackbox`（样本 + 缺口区间 + 静默时长 + 崩溃事件），
     崩溃事件走既有 webhook，控制台有黑匣子面板（含「时间空洞」与「丢数据」两种标记）。
   - ✅ 第 4 步：install.sh 检查 journald 持久化与 kdump（只读、不阻断，缺什么给对应发行版的命令）。
   - ❌ 第 5 步：BMC / Redfish / 云 API 带外 connector——**需要一台能开带外能力的机器**。

2. **文件变更阶段 3、4——已完成**
   - ✅ 控制台 diff 卡片（unified 视图、行号、上下文折叠、±统计、路径与 base 短哈希、
     复制/下载 `.patch`、批准/驳回）。
   - ✅ `file.restore` 从备份回滚，走同一条预览与审批闸门。
   - ✅ `file.write`（目标已存在）/ `file.append` 接入预览闸门。
   - ✅ SSH 资产可新建文件（SFTP create + 显式 mode/owner）。
   - ✅ 两条路径都以 `run_as` 身份写：Agent 侧子进程降权；SSH 侧非 root 登录无法 `chown`，
     改为字节经 stdin 交给以 `run_as` 运行的 `tee`，同一账号 `chmod` + `mv` 落位。
     身份拿不到就整单拒绝（`WRITE_IDENTITY_UNAVAILABLE`），不换 root 兜底。

3. **联邦（§13）——设计完成，实现未开始**
   - ✅ 设计评审（`docs/federation-design.md`，2026-12-10）：mTLS + 证书固定不降级、
     成员身份在证书 URI SAN、一个联邦一个 CA 且 root 离线、24 小时短证书 + 撤销列表随心跳只增下发
     （撤销生效 ≤15 秒）、权限是 (成员, 控制器) 二元组、v1 不做跨域只读、
     审计按 `trace_id` + 签名导出而不做中央收集器、协议 1.4 拒绝降级到 token。
   - ❌ 实现（T1–T4，5–6 日）**硬依赖传输层 TLS，但不依赖公共域名或公共 CA**：
  联邦用自建 CA（`D3`），成员证书带 IP SAN 即可，这正是 kubeadm 的做法
  （集群自签 CA + join 时用 CA 指纹固定）。真正要域名的是**浏览器访问控制台**。

4. **TLS（§24 称「信任模型基石」）**
   - ❌ 公网仍是 HTTP 明文（80 / 3000）。管理令牌在浏览器内存里明文传输。
   - 443 安全组已开，无服务。**这是当前唯一卡在「需要你拍板」的基础项。**

5. **自检（§22）——已完成**
   - ✅ `ai-ops-doctor`：Python 版本、令牌（存在/权限/长度/是否环境变量）、数据库完整性与目录可写、
     磁盘、端口、时钟、免密 sudo（容器内降级为警告并说明）、wheel 是否带 `/governance` 与
     `console/index.html`、Agent 在线与版本（按协议集合判断，不再误报）；
     模型连通放在 `--check-model` 后面（默认不发请求）。
   - ✅ 同一套检查也由服务自己回答：`GET /api/v1/doctor`，控制台「自检」页直接渲染，
     并写明「服务内视角 vs 宿主机视角」的差别。

6. **越权检测（§17 挑刺 #9「出事能知道」）——已完成**
   - ✅ `alert_signal_cursor` + `collect_signals()` 把 `sensitive_hits`、`authority_events` 按批汇总，
     复用 `alert_notify` 出站；渠道关闭时静默推进游标，开启后不瀑出旧事件。

### B. 设计里明确不做 / 本期不做（不算欠账，但要在文档写清）

- 多用户 RBAC（§19：v1 = 单主服务单信任域，多人共用同权限；**要求文档写明**——目前 README/SECURITY 未写）。
- 多租户 / 团队隔离（同上，靠部署多个主服务）。
- 商城计费真实支付（官网后台明确「No real payment adapter is shipped」）。
- 内置告警诊断策略库（策略是用户的 prompt，产品不自带）。
- 本地伪加密（§36 红线：不做「看起来加密了」的存储）。
- 合规留存（开源版可不做）。
- VPN-only 管理面、SLA 赔付（企业定制项）。

---

## 三、交付侧欠账（不是设计缺口，但影响「能不能用」）

2026-12-10 核对：

- ✅ `ai-ops` 全部提交已推 `main`；`ai-ops-agent` 无未推提交。
- ❌ `ai-ops-web` / `ai-ops-web-admin` **仍没有远端**，源码只在本地与 209（等你定仓库名与可见性）。
- ❌ 发布包停在 `ai-ops v0.1.3`，不含 file.patch 与预览闸门；`ai-ops-agent` 只有 `v0.1.0` 标签。
  （打带镜像的 release 也卡在仓库可见性上。）
- ✅ 209 上运行的控制面与前端已是最新构建（镜像 `ai-ops:20261209`，容器 healthy，`healthz 200`）。
- ❌ 安全组 `3389`（公网 RDP）、`12662`（宝塔）仍开放；GitHub token 仍含 `delete_repo` / `admin:org`。
  两条都等你决定。
- ❌ 控制台还没有 e2e / 视觉回归基线；字体已自托管（不再依赖 fonts.googleapis.com）。

---

## 四、结论

主体（执行底座 + 四道闸 + 治理面 + 记忆/告警 + 官网 + 控制台）已经成型并真机跑通，
可以交付内测。原设计里的四块硬骨头，现在只剩三块没有代码：

| 块 | 状态 | 卡在哪 |
|---|---|---|
| 宕机应对 | 5 步完成 4 步 | 第 5 步 BMC 带外要一台能开带外的机器 |
| 联邦 | 设计完成（`federation-design.md`） | 实现硬依赖 TLS |
| 文件变更后两期 | 完成（diff 卡片、restore、write/append、SSH 新建、run_as 写） | — |
| TLS | 未开始 | 机器↔控制面用私有 CA，不需要域名；浏览器访问才需要可信证书 |

按「对客户叙事的重要性 × 实现成本」排序，建议顺序：

1. TLS（半天，解除「明文传令牌」的硬伤；也是联邦的前置）。分两段：
   Agent/联邦成员侧用私有 CA（无域名即可开工）；浏览器侧用可信证书即可。
2. 打一个带镜像的 release，更新 install.sh 校验和（等你定仓库）
3. 联邦 T1–T4（TLS 之后）
4. BMC 带外（有机器再做）
