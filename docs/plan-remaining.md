# 剩余功能：里程碑计划（2026-12-08）

范围：`docs/design-gap-audit.md` 里判定「未完成」的部分。
**不含域名 / TLS / HTTPS**——按用户决定，那是上线前的事。

排序原则：先做「已经有数据、只差界面」的，再做「有明确工程边界」的，
最后做「需要先重新设计」的。每个里程碑内部按「互相独立可验收」切小任务，
一个任务做完报告改动 + 验证 + 剩余问题，确认后再进下一个。

---

## M1 变更可视化（file-change 阶段 3）

目标：让人能看着 diff 点批准，而不是看着 JSON 猜。

- **T0 后端契约（已完成 2026-12-08）**：`GET /api/v1/tasks/{id}` 增加 `previews[]`
  （`step_index`/`path`/`base_sha256`/`result_sha256`/`diff`/`added`/`removed`/
  `file_mode`/`file_size`/`truncated`）；`GET /api/v1/console/tasks` 每条只加
  `previewed` 布尔（列表不带 diff，避免一页百条 × 512KB）。
- **T1 前端：任务详情页 diff 查看器**（交 Opus，从零设计）
  unified 视图、行号、上下文折叠、±统计、路径与 base 短哈希、`truncated` 如实标注、
  复制 / 下载 `.patch`、批准（可填备注）/ 驳回（必填理由）。
- **T2 真机联调**：209 重建后端 + 前端构建部署，用真实 patch 走一遍。

验收（缺一不可）：
1. 真机上模型提 `file.patch` → 页面出现 diff，`+1/−1` 与行内容正确；
2. 点批准 → 任务进 `queued` → 执行完成，文件内容与 diff 一致；
3. 点驳回 → 模型收到理由，任务不执行，文件未变；
4. `truncated=true` 的样本显示「已截断」，不冒充完整。

工作量：前端 1 轮 + 我 0.5 日（联调）。

---

## M2 变更闭环（阶段 4 + 补齐）

目标：改、预览、回滚都走同一条链，不留「只有一部分动作受管」的空子。

- **T1 `file.restore`**：按备份（`backup_id` + `sha256`）回滚到原内容，走同一预览闸门——
  回滚本身也要先看 diff，因为「恢复」同样是在改线上文件。✅ 已完成（`5647bbd` / `ee5697d`）
- **T2 `file.write`（目标已存在）/ `file.append` 接入预览闸门**：目前只有 `file.patch` 会被预览。
  ✅ 已完成（`1998ac0` / `005ff0c`）
- **T3 SSH 资产新建文件**：SFTP create + 显式 mode/owner，仍保留「属性还原失败即放弃」。
  ✅ 已完成（同上两笔）
- **T4 以 `run_as` 身份写文件**：Agent 侧子进程降权、SSH 侧 `sudo -n -u <run_as>` 装临时文件再 rename。
  完成后「AI 改文件」与「AI 执行命令」的身份语义才一致。
  ◐ Agent 侧已完成（只有 rename 在以该账号运行的子进程中执行，属主/目录权限真实生效）。
  SSH 侧（2026-12-09 完成）：非 root 登录无法 `chown`，改为字节经 stdin 交给以
  `run_as` 运行的 `tee`，同一账号 `chmod` + `mv` 落位；执行前先探测 `id` 与 `sudo -n`，
  不成立则整单 `WRITE_IDENTITY_UNAVAILABLE`、一步不跑；目标文件不属于 `run_as` 时
  `WRITE_IDENTITY_OWNER_MISMATCH`。备份目录对非 root 登录不可写时报
  `PATCH_BACKUP_UNAVAILABLE`（可用 `AI_OPS_BACKUP_DIR` 指到可写位置）。真机：`root`
  登录建/改文件；`t4op`（非 root）三分支——无 sudoers 预检拒绝、`true+tee+chmod+mv`
  成功且属主 `t4ops:640` 不变、缺 `chmod/mv` 时目标原样且临时文件清理。

验收：8 个场景回归（新建/修改/追加/删除/回滚/权限不符/目标为符号链接/非 UTF-8）
+ 真机 root 与非 root 账号各一次；全量测试不得低于 787 passed。

工作量：2 日。依赖：M1 的卡片要能显示「新增文件」的 diff。

---

## M3 自检与告警收口

目标：把「配错了」这类 SME 头号问题变成机器能回答的问题。

- **T1 `ai-ops doctor`**：模型连通与 Key 有效性、`sudo -n` 是否免密、端口与监听、
  磁盘与 inode、SQLite `integrity_check`、admin token 文件权限、时钟偏差、Agent 在线与版本。
  输出必须是人话（「sudo 需要密码，AI 无法以 ops 身份执行」），不是堆栈。
  ✅ 已实现（2026-12-09 补全）：Python 版本、令牌（存在/权限/长度/环境变量）、数据库完整性与目录可写、
  磁盘、端口、时钟、免密 sudo（容器内降为警告并说明原因）、wheel 是否带 `/governance`
  与 `console/index.html`；Agent 在线与版本（读 `agent_presence`，TTL 与控制台同一值，超时点名主机，
  协议按接口接受的集合 1.1/1.2/1.3 判断，不再误报「升级 Agent」）；
  模型连通性放在 `--check-model` 显式开关后面（默认不发请求、不花 token），1 个 token 的 ping，
  失败分类为 401/403、404（Base URL 缺 `/v1`）、凭据读不到、传输/非 JSON。
- **T2 越权/异常外推**：`sensitive_hits`、`authority_events` 达阈值时复用 `alert_notify` 出站，
  让「出事能知道」成立，而不只是「事后能查」。
  ✅ 已实现：游标表 `alert_signal_cursor` + `collect_signals()`，按批汇总（前 5 条样本），
  渠道关闭时静默推进游标，开启后不瀑出旧事件；已接进通知线程。
- **T3 文档口径**：README / SECURITY 写明「多人共用同一主服务 = 同权限，无 RBAC」，
  并说明隔离手段是部署多个主服务。
  ✅ README「安全与恢复边界」第 12 条已写。

验收：209 上制造 3 个故障（改错 Key、撤掉 sudo 免密、关掉 Agent），doctor 各给出正确人话；
一次越权事件能推到飞书。

工作量：1 日。

---

## M4 宕机应对第 1–3 步（开源版，纯软件）

目标：让「机器濒死 / 网络断 / 重启后」都有据可查。

- **T1 install.sh 加固**：systemd drop-in `OOMScoreAdjust=-900`、`CPUWeight=200`、
  `IOWeight=200`、`memory.min=64M`；提供 `--no-hardening` 关闭。
  用竞争规则保护，不划死 5% 配额。
  *完成（2026-12-09）*：容器部署没有 systemd 单元，所以落在 cgroup 参数上——
  `oom_score_adj=-900`、`mem_reservation=64m`（cgroup v2 的 memory.low，Docker 不暴露 memory.min）、
  `cpu_shares=2432`（实测 cgroup v2 落到 weight 199；1024 才是 100）、`blkio weight=30`（io.weight 203）。
  写成 `compose.override.yaml`，后续 `docker compose up -d` 自动带上，不用记 `-f`。
  Host 安装（`ai_ops_agent/service.py` 生成的 systemd 单元）里是真正的四个 systemd 指令。
  两个 install.sh 都有 `--no-hardening`；参数不被支持时先用 `compose config -q` 验证再回退，不让安装直接失败。
- **T2 Agent 黑匣子**：轻量心跳（load1/mem%/最近采集）、内存环形缓冲 + 落盘 spool（配额丢最旧）、
  按序号补传、启动时检测非正常关机并生成宕机事件。
  *完成（2026-12-09）*：SQLite spool（不是内存环形缓冲——进程被杀时内存里的东西正好没了），
  15 秒一条，2400 条上限丢最旧；序号跨会话连续；ack 只推进游标不删本地记录
  （删了就会出现「刚同步完就崩，报不出最后一条指标」）；崩溃按 boot_id 区分 `host_restarted` 与 `agent_killed`，
  带 dmesg 尾部。真机验证：kill -9 → 重启后事件到达且样本无缺口；
  控制面停 70 秒 → 恢复后补传无重复；
  控制面停 5 分钟（14:55:35→15:00:35）→ 期间 seq 42..61 全部在 15:00:38 一个批次补齐，
  seq 1..68 连续、`gap_ranges` 为空、`silent_for` 回到 5 秒。
- **T3 服务端**：失联前 N 条指标时间线、分级告警（1 周期提醒 / 3 周期事件）、控制台可见。
  *部分完成（2026-12-09）*：`GET /api/v1/assets/{id}/blackbox` 返回样本、缺口区间、静默时长、崩溃事件；
  崩溃事件落 `asset_crash_events` 并走既有 webhook（按 kind+时间去重，重发不重复推送），正文带最后一条指标。
  时间线按 seq 排序（晚到的重发会落到正确位置），按 seq 计算缺口区间。
  分级告警的「1 周期提醒」层已完成（`asset_lifecycle.detect_offline` 的 `tier='reminder'`，90 秒；
  300 秒升级为 `tier='event'`，每层每段沉默只发一次，`tests/test_asset_lifecycle.py` 覆盖）。
  控制台目前只显示在线/失联与最近心跳，没有把两个分级展示出来——数据已在 `/api/v1/assets/{id}`
  的 `offline_events[].tier` 里，缺的是界面（待前端）。

验收：
1. ✔ 真机内存打满（OOM）抓到最后心跳与恢复后的补传，数据不缺号（2026-12-09：
   `stress-ng` 把宿主推到 93% 不触发，改用逐页写满 + 把测试 Agent 的 `oom_score_adj` 调到 1000
   定向命中，内核日志 `Killed process … oom_score_adj:1000`；样本 seq 5→206 连续、`gap_ranges` 为空）；
2. ✔ 强杀 / 重启机器，重启后上报宕机事件（`kill -9` 与 `sysrq-trigger` 硬复位均验证过）；
3. ✔ 拔网线式断网 5 分钟，恢复后补传不重复不丢（`iptables` 挡出站，seq 42–61 一次补齐）。

工作量：3–4 日（含真机实验）。

---

## M5 宕机应对第 4–5 步（企业版）

- **T1** install.sh 检查 kdump / `crashkernel` / journald `Storage=persistent`，缺失时给出可执行建议。
  ✔ 2026-12-09：安装流程里新增「宕机取证能力检查」段（只读、不阻断）：按
  `/etc/systemd/journald.conf` 及其 `conf.d` 的最后一条 `Storage=` 判断持久化（未配置时看
  `/var/log/journal` 是否存在），用 `/sys/kernel/kexec_crash_loaded` + `kexec_crash_size`
  判断 kdump 是否真的加载，缺哪项就给对应发行版的可执行命令。209 实测两项均通过
  （`crashkernel=...128M`、`/var/log/journal` 存在）；把配置换成 `Storage=volatile`、
  crash 文件换到不存在的路径后，两条告警与建议均按预期输出（`MISSING=2`）。
- **T2** BMC / Redfish / 云 API connector：读类（传感器、串口日志、控制台截图）走只读工具，
  电源操作走审批——四道闸的直接应用。

验收：mock BMC 全链路 + 一台真实云主机的串口日志读取。
工作量：3 日，需要一台能开带外能力的机器。

---

## M6 联邦（§13）

必须先设计再实现，否则会做出「能连但不可信」的东西。

- **T0 设计评审 0.5 日**：Agent→主服务身份认证（证书固定 → mTLS）、成员加入/退出/撤销、
  跨域权限隔离、跨主服务审计拼接。
  ✔ 2026-12-10：`docs/federation-design.md`。结论：现在的多控制器只是「多个主服务轮流用一个 Agent」，
  缺的是可签发/可撤销/可跨域验证的成员身份。定了 8 条决策：mTLS + 证书固定且不降级；
  成员 ID 在证书 URI SAN；一个联邦一个 CA、root 离线；24h 短证书 + 撤销列表随心跳下发（撤销生效 ≤15s，
  Agent 侧只增不能清空）；权限是 (成员, 控制器) 二元组，v1 不做跨域只读；审计按 `trace_id` + 签名导出，
  不做中央收集器；协议 1.4 不允许降级到 token。实现 5–6 日，前置 TLS。
- **T1** Agent 侧主服务证书固定（与 SSH `RejectPolicy` 同一思路）。
- **T2** 成员生命周期与跨域权限。
- **T3** 审计拼接。

验收：两台主服务 + 一个 Agent 双归属，权限不串、审计可拼、撤销后立即失效。
工作量：0.5 日设计 + 5 日以上实现。**依赖传输层 TLS**（mTLS 的前提），但不需要公共域名：
联邦用自己的 CA，证书带 IP SAN 就能签。浏览器侧才需要可信证书。

---

## M0 交付卫生（每轮发布前做，0.5 小时）

- push `ai-ops` / `ai-ops-agent` 未推提交。
- 给 `ai-ops-web` / `ai-ops-web-admin` 建远端并推（仓库名与可见性待定）。
- 打新 release（含镜像）并更新 `install.sh` 校验和。
- 209 重建后端与控制台前端。

---

## 推荐执行顺序

```
M1（T0 已完成）→ M2 → M3 → M4 → M5 → M6
                 ↑ 每轮发布前插入 M0
```

理由：M1 的数据已经在接口里，投入产出最高，也是对外演示最能说明
「AI 不能乱改文件」的一屏；M2 是把同一套闸门补齐，趁热做成本最低；
M3 是 1 日的小活但能挡住最多支持工单；M4 需要真机实验，放在演示之后；
M5/M6 依赖外部条件（带外机器、TLS）。
