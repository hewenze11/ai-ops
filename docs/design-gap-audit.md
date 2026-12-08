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

### A. 设计里排期了但没做

1. **宕机应对（`host-down-resilience.md`）——设计 5 步，实现 0.5 步**
   - ❌ install.sh 无 `OOMScoreAdjust` / `CPUWeight` / `memory.min` 加固（第 1 步）
   - ❌ Agent 无遥测 spool / 重连补传 / 启动时非正常关机检测（第 2 步）。
     注：`ai_ops_agent/output.py` 的 Spool 是输出分块，不是遥测黑匣子。
   - ⚠️ 服务端只有「失联检测 + 事件外推」（`asset_lifecycle.py`，90s 防抖 / 1800s 限频），
     没有「失联前 N 条指标时间线」视图（第 3 步）
   - ❌ kdump / journald persistent 检查引导（第 4 步）
   - ❌ BMC / Redfish / 云 API 带外 connector（第 5 步，企业版）
   - 结论：**「机器濒死/死透」这条产品叙事目前没有代码支撑**，只有设计。

2. **文件变更阶段 3、4**
   - ❌ 控制台 diff 卡片（unified 查看器、上下文折叠、±统计、复制/下载 .patch）——数据已就绪，UI 未做。
   - ❌ `file.restore` 从备份回滚（走同一条审批）。
   - ❌ `file.write` 对已存在文件、`file.append` 未接入预览闸门。
   - ❌ SSH 资产上不能新建文件（`file.write` 返回 `BUILTIN_NOT_SUPPORTED_OVER_SSH`）。
   - ❌ 两条路径都还没有「以 `run_as` 身份写文件」。

3. **联邦（§13）**
   - 文档自己写明「只立方向，不宣称已有能力」。缺：Agent→主服务身份认证（证书固定 / mTLS）、
     跨域权限隔离、联邦审计拼接、成员加入/退出/撤销生命周期。多控制器代码支持≠联邦产品。

4. **TLS（§24 称「信任模型基石」）**
   - ❌ 公网仍是 HTTP 明文（80 / 3000）。管理令牌在浏览器内存里明文传输。
   - 443 安全组已开，无服务。

5. **自检与恢复（§22）**
   - ⚠️ 错误码体系很细，但没有 `doctor` / 自检命令：API Key 错、账号配错、sudo 未配置、防火墙未开
     这类 SME 头号问题仍要人肉排查。

6. **越权检测（§17 挑刺 #9「出事能知道」）**
   - ⚠️ 有 `sensitive_hits`、`authority_events`、名单校验、审计；没有主动「越权/异常行为」告警通道
     （可复用 `alert_notify`，未接）。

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

- `ai-ops` 有 3 个提交未推送，`ai-ops-agent` 有 2 个未推送（含 file.patch 与预览闸门）。
- `ai-ops-web` / `ai-ops-web-admin` **没有远端**，源码只在本地与 209。
- 发布包停在 `ai-ops v0.1.3`，不含 file.patch 与预览闸门；`ai-ops-agent` 只有 `v0.1.0` 标签。
- 209 上运行的控制面仍是旧镜像；控制台前端是旧构建。
- 安全组 `3389`（公网 RDP）、`12662`（宝塔）仍开放；`13000`/`18090` 未放通（走 3000 反代，正常）。
- GitHub token 权限过宽（含 `delete_repo` / `admin:org`）。

---

## 四、结论

主体（执行底座 + 四道闸 + 治理面 + 记忆/告警 + 官网）已经成型，**可以真机跑通并交付内测**。
原设计里还有四块硬骨头没有代码：**宕机应对、联邦、文件变更后两期、TLS**。
其中宕机应对和联邦是设计里承诺过的产品差异化，TLS 是安全底线，文件变更是正在做的线。

按「对客户叙事的重要性 × 实现成本」排序，建议顺序：

1. TLS + 域名（半天，解除「明文传令牌」的硬伤）
2. 文件变更阶段 3（前端 diff，用户已经能看到预览数据）
3. 宕机应对第 1、2、3 步（install.sh 加固 + Agent 黑匣子 + 失联时间线，纯软件零依赖）
4. 自检 `doctor`
5. 联邦（重活，且需要先定信任链）
