# 运维工具集：完备性与安全性（2026-12-17）

用户给工具集定的两个目标，二者冲突时**安全优先，但不以牺牲常用运维能力为借口**：

1. **完备性**：运维现场要做的事，工具集要有对应的结构化动作，尽量不把 AI 逼到
   `shell.run`；无人值守场景只靠白名单里 `auto_approvable` 的动作也能形成闭环。
2. **安全性**：AI 只能从工具表里选动作和结构化参数，**不能通过工具绕过权限预设**
   （模式、只读名单、写名单、黑名单、主机标签、账号授权、资产状态）。

## 1. 安全不变量（所有新工具必须满足）

1. **封闭工具表**：读工具只有 `ai_ops/readonly_tools.py` 的 `PROGRAMS` 表；写动作只有
   `ai_ops/actions.py` 的 `ACTIONS` 表。模型参数里没有 `command` / `args` / `program`
   这类逃生口。
2. **固定 argv，无 shell**：每个工具把结构化参数映射成唯一 argv；只读通道以 argv 直
   `execve`（Agent 侧 `readonly.py` 独立复算并复验），SSH 连接器也重新从 params 推导，
   任何与工具表不一致的载荷一律拒绝，不会退回 `sh -c`。
3. **双端校验**：控制面校验一次，Agent 在 execve 前用自己的副本再校验一次；
   `tests/test_cross_repo_parity.py` 保证两边的程序表、推导逻辑、动作表不会悄悄漂移。
4. **运行时名单**：每轮开始时固化 `(mode, readonly_list, write_list, deny_list)`。
   - 读工具调用必须同时在代码表内、被本轮只读名单允许、未被黑名单命中，且按目标
     主机标签匹配规则作用域（`namelists.permits`）。
   - 同一规则也决定**下发给模型的工具菜单**；名单外的读工具不会出现在请求里，连
     `read_many` 的 `tool` 枚举也同步收窄（`readonly_offered_tools`）。
   - `read_many` 对每台目标主机逐台做同样的名单与标签校验。
   - 写动作继续走 `write_list` + 触发器动作子集 + `decide()`；名单缺失时回退到平台
     默认名单，绝不解释为“全部允许”。
5. **身份与 OS 权限是第二道边界**：读通道拒绝 root（除非显式 `allow_root_readonly`），
   以本轮选中的受限账号执行；文件读取仍受目标机属主/ACL 约束、软链接被拒；
   Agent 写文件要求目标文件属主就是 `run_as`，避免越权替换 root 拥有的文件。
6. **脱敏先于模型**：只读输出在 Agent 侧或连接器出口先打码/凭证化再回传；现有读工具
   都是“整段返回”而不是内容谓词，因此不存在用谓词逐字符猜密钥的预言机。
   **一旦要加 grep / head / tail / wc 这类 AI 可控谓词，必须先实现 §45.1 的
   `read_sanitized` 中间层（先整读脱敏，谓词只作用于脱敏后的文本），否则不许加。**
7. **外联是独立能力档**：任何会向目标外发起网络请求的工具（HTTP 探测、DNS 查询等）
   不能混进“只读即自动放行”的集合，必须先按 §51.3 标注 `capability: egress` 并走
   静态出站白名单；模型无法在运行时申请。
8. **新增工具三问**：是否只读/最少副作用？输入输出会不会带出内网数据？能否被外部内容
   操纵？三问不过，不进表；过不了就留到有对应控制手段时再做。

## 2. 现有工具清单（2026-12-17）

### 2.1 只读工具（13 个，任何模式可用，免审批；受本轮只读名单约束）

| 工具 | 固定程序/形态 | 用途 |
|---|---|---|
| `read_file` | `cat --number` | 读取文本文件（输出前脱敏） |
| `list_dir` | `ls -a` / `ls -la` | 列目录（可看长格式） |
| `file_stat` | `stat` | 文件元数据 |
| `disk_usage` | `df -h` | 文件系统用量 |
| `memory_info` | `free -m` | 内存概况 |
| `host_load` | `/proc/loadavg` | 1/5/15 分钟负载均值，不是 CPU 百分比 |
| `host_uptime` | `/proc/uptime` | 运行时长和累计空闲秒数；跨核累计空闲可高于运行时长 |
| `disk_io_counters` | `/proc/diskstats` | 各设备累计 I/O，不是瞬时速率；设备与分区、映射层不能直接求和 |
| `process_list` | `ps -eo pid,ppid,user,pcpu,pmem,etime,args` | 进程列表 |
| `service_status` | `systemctl status`（只读动词） | 单个 unit 状态 |
| `journal_logs` | `journalctl -n N [-u unit] [-p 级别] [--since N分钟前]` | 系统日志，可按时间窗与级别过滤 |
| `k8s_get` | `kubectl get [-n ns] [-o wide]` | K8s 查询 |
| `k8s_logs` | `kubectl logs --tail N` | Pod 日志 |
| `k8s_events` | `kubectl get events` | 单命名空间当前仍保留的 Events，不做 watch |
| `k8s_rollout_status` | `kubectl get deployment.apps/<name>` 固定列 | 当前 Deployment 状态快照，不等待发布完成 |
| `k8s_rollout_history` | `kubectl rollout history deployment.apps/<name>` | 保留的修订号和变更原因，不展开指定 revision 的 Pod 模板 |
| `listening_ports` | `ss -lntup` | 监听中的 TCP/UDP 端口 |
| `network_info` | `ip -br addr / route show / -br link / neigh show` | 地址、路由、链路、邻居表（不发包） |
| `package_version` | `dpkg-query --show` 固定格式 | Debian/Ubuntu 本机包名、状态、版本；仅 `installed` 表示已安装，不查仓库、不支持 RPM |
| `tls_certificate_expiry` | Agent 预配置 `health_checks` | 返回已验证服务端叶证书的到期时间；不验证通过就不给日期，不读取本地证书文件或私钥 |
| `systemd_service_details` | `systemctl show` 固定属性 | 加载与运行状态、退出码、重启次数；结合 `journal_logs` 诊断失败，不读取环境和启动命令 |
| `systemd_service_dependencies` | `systemctl show` 固定属性 | 直接依赖及顺序关系；`After`/`Before` 不代表强依赖 |
| `systemd_overview` | `systemctl --failed / list-timers / list-units --type=service` | 失败单元、定时器、服务概览 |

三个主机快照不接受路径或过滤参数，使用目标 Linux 环境中 `/usr/bin/head` 和固定的 `/proc` 文件。支持原生 Agent、Linux SSH/本机连接器；容器版 Agent 看到的是其执行环境的 `/proc` 视图，不代表完整宿主机。若 `output_truncated` 为真，不要用返回的部分设备计算全机汇总。已绑定的旧只读名单需显式加入新工具或更新平台默认名单。

新增 K8s 诊断显式要求 `namespace`，只使用执行账号预设的 Kubernetes 上下文。不接收集群地址、context、kubeconfig 或任意 kubectl 参数。集群授权仍由 Kubernetes RBAC 强制执行：Events 需目标命名空间的 list 权限，状态需 get Deployment，历史还需 list ReplicaSets。不要给只读账号配置 admin kubeconfig。`generation` 与 `observedGeneration` 未对齐时，状态可能仍是上一版本；查询成功不表示发布成功。Events 有保留期，发布历史也可能被清理；若结果截断，不应将它当作完整列表。事件消息和 change-cause 是集群提供的文本，常规脱敏不保证识别所有敏感内容，应限制只读账号可见范围。

多机同项只读走 `read_many`：一次最多 50 台，按结果分组（ok/unreachable/timeout/…），
每台独立过名单与标签校验。

### 2.2 写动作（12 个，走 `propose_change` / `start_task` 与策略引擎）

| 动作 | 说明 | direct 自动 | 可由触发器无人值守 |
|---|---|---|---|
| `service.restart` / `service.reload` | 指定 unit 重启/重载 | 是 | 是（需配进 trigger_actions） |
| `service.start` / `service.stop` | 启停 unit | 否 | 否 |
| `file.write` / `file.append` / `file.patch` / `file.restore` | 整写/追加/片段替换/从备份恢复 | 否 | 否 |
| `log.rotate` | 截断日志文件 | 是 | 是 |
| `disk.clean_temp` | 删目录下 N 天前临时文件（仅一层） | 是 | 是 |
| `k8s.rollout_restart` | K8s Deployment/StatefulSet/DaemonSet 滚动重启 | 是 | 是 |
| `shell.run` | 任意 shell 命令 | 否 | 否（永不无人值守） |

文件类动作带 `base_sha256` 绑定、diff 预览与审批哈希；禁止路径基线始终生效。

## 3. 当前完备性盘点

| 运维域 | 已能通过白名单完成 | 缺口（只能靠 `shell.run` 或做不到） |
|---|---|---|
| 主机概况 | 内存、磁盘、进程、负载、运行时长、磁盘 I/O 累计计数、监听端口、地址/路由/链路/邻居、失败服务/定时器/服务列表、journal 时间窗与级别过滤 | I/O 速率与历史、SMART、证书到期 |
| 服务管理 | 查状态、重启、重载、启停 | `daemon-reload`、enable/disable、timer 触发、包安装/升级 |
| 日志排障 | journal 按 unit、行数、时间、级别；完整采集窗口内的脱敏字面检索、分页与末尾选行 | GB 级日志扫描性能、容器日志分页和长窗口检索、应用日志目录权限（默认 ACL 只覆盖 `/var/log`、`/etc/nginx`、`/etc/systemd/system`、`/etc/ai-ops-agent`） |
| 网络连通性 | 看本机地址、路由、监听端口、邻居；Agent 可检查预配置端点的解析、TCP、HTTP、TLS（默认关闭） | 防火墙规则查看；不开放任意目标、跳转或批量探测 |
| 容器 | Linux 原生 Agent：`docker_list/status/inspect/stats/logs`，默认关闭；本地按账号、完整容器 ID 授权，日志单独开启 | Compose 项目视图、长日志窗口及容器变更。普通账号不加入 `docker` 组，不支持 SSH、本机连接器或批量读取。 |
| K8s | get/describe/logs/top/version、单命名空间 Events、Deployment 发布状态与历史、rollout restart | 全 namespace、label selector、其他工作负载发布诊断、rollout undo、scale、配置对象查看 |
| 配置变更 | 文本文件整写/片段替换/追加/恢复；服务重载 | 改 root 拥有文件时 Agent 的 ops 账号被属主检查拦住；无 chmod/chown/mkdir/rm/mv；无二进制/脚本传输；无包、用户、证书、防火墙、cron 管理 |
| 验证闭环 | 原生 Agent 单个受控文件补丁可在审批绑定后检查 HTTP 就绪，并在明确条件下恢复文件；也可单独检查预配置 HTTP 端点 | 其他变更动作的自动验证与回滚、恢复后的服务复验、指标时序查询 |

## 4. 已落地（2026-12-17）

- **修掉一个权限绕过**：此前 `readonly_list` 与 `deny_list` 只写入轮次快照，对读工具调用
  从未生效——名单收窄后模型仍能按工具名调用被移除的读工具。现在在运行时强制：
  菜单过滤、单工具调用拒绝、`read_many` 逐主机校验（`tests/test_readonly_name_list.py`）。
- **只读工具从 10 个扩到 13 个**：`listening_ports`、`network_info`、`systemd_overview`。
- **`journal_logs` 支持 `since_minutes` 与 `priority`**（结构化参数，模型文本不进
  journalctl 参数解析）。
- 两仓测试：主服务 899 passed / 5 skipped，Agent 201 passed / 37 skipped；跨仓一致性
  用例覆盖新工具。209 部署后需执行一次平台默认名单 drift apply，让已有绑定拿到新规则。

## 5. 下一批（按优先级，仍需逐个可独立验收）

1. **大文件检索：Agent、SSH 和 POSIX local 支持有界扫描，GB 级性能待实测**。
   新主服务只在领取带 `view` 的 `read_file` 时附带 `stream_policy: masked-lines-v1`。
   新 Agent 对此类请求不分文件大小，在本机按行脱敏（含本地已知凭证）后筛选，只回传一页和 `stream_view`，不登记新凭证。
   主服务校验退出状态、分页计数、字节数及每行匹配条件，不二次分页；匹配总数仍依赖执行端报告。
   任一端未升级时沿用旧的整段采集路径，不保证大文件可检索。扫描规则由 Agent 仓库 `tools/sync_log_rules.py` 同步，发布前用 `--check` 对比两仓。
   SSH 和 POSIX local 对 `read_file.view` 超过 64 KiB 的输出按完整 UTF-8 行处理，先脱敏后筛选，
   不改变命令或账号。仅保留当前行和最多 200 条候选，正常 EOF、退出成功后才返回；不存整份文件，
   不从筛选结果登记凭证。SSH 仍传输全文，tail 也要完整扫描，不等于随机定位文件尾。
   适合单行应用日志，不适用于任意多行配置。识别到 PEM 标记或部分多行敏感字段时整次拒绝，
   规则并非覆盖所有格式。单行上限 16 KiB，结果 64 KiB，扫描上限 2 GiB（均按带行号的输出），
   仍受任务超时限制，扫描上限不代表性能承诺。超限、取消、断连及非正常退出不交付部分匹配。
   Linux 原生 Agent 隔离基准（Python 3.14.4、256 字节合成记录、以 `nobody` 读取）：1 GiB 普通样本在 34.1 秒完成（30.0 MiB/s），返回 1,024 个匹配中的最后 3 条；Agent 进程峰值 RSS 为 26.3 MiB，比扫描前记录的峰值高约 1.1 MiB（不含 OS 页缓存）。执行中取消约 1.3 ms 返回空结果，计时从进程内取消信号发出开始，不含平台链路延迟。128 MiB 每行触发脱敏的压力样本用时 142 秒（约 0.90 MiB/s；与另一轮扫描部分重叠，仅代表该次压力测试），说明密集脱敏不能按普通样本吞吐估算，应优先缩小或轮转日志范围。基准入口见 Agent 仓库 `tools/bench_file_view.py`；不代表 SSH、本机连接器或控制面端到端实测。
   隔离端到端实测：协议 1.3 的 Linux 原生 Agent 真实领取 `read_file.view`，以 `nobody` 执行，控制面向测试模型返回经过脱敏的分页。运行中从浏览器控制台点击「终止」，控制面先请求取消，收到 Agent 回执后才显示「已取消」；Linux 读取进程退出、不返回部分结果，下一条只读任务可正常领单。此用例使用独立实例和模拟模型，不等同于发布包或真实模型验证。
   SSH/local 小文件、旧协议路径和 journal/K8s 日志仍使用完整采集窗口内的 `read_sanitized`：
   `read_file`、`journal_logs`、`k8s_logs` 及其 `read_many` 复用原权限与 argv，
   不另设 `file.search`。可传 `view: {"contains":"timeout","limit":10,"tail":true}`。
   主服务只读已有脱敏内联结果，整段再次脱敏后按行做区分大小写的字面匹配（1–128 字符），
   再从第 0 个匹配起跳过 `offset` 条或取末尾 `tail`（互斥），`limit` 默认 50、最大 200。
   返回 `view.matches/offset/returned/more`；批量输出还须检查各主机的 `truncated`。
   `output_truncated` 非明确 false 时拒绝检索（`VIEW_SOURCE_INCOMPLETE`），可缩小日志窗口。
   不读原始归档；不改变未指定 view 的正常读取。脱敏仍受现有规则覆盖范围限制。
   `tail` 指本次完整输入的最后若干匹配行；不同请求不共享快照。
2. **容器只读**：单独设计安全形态（受控助手或显式开 root 只读），不要用“把账号加进
   docker 组”换功能。
3. **受控的写权限模型**：用 sudoers 精确授权文件/命令（如只允许写某几个配置文件、
   `systemctl daemon-reload`），而不是给 Agent ops 账号 root。
4. **受控外联探测**：在 §51.3 的静态出站白名单下提供 DNS/TCP/HTTP 状态探测（不回
   应正文），默认关闭、按主机开启。
5. **K8s 与主机管理补齐**：events、rollout 历史/回滚、配置查看；包版本查询、证书
   到期、`systemd-analyze` 等只读项优先。
6. **验证闭环**：改动后的健康检查动作（只读）与失败回滚策略，作为变更集的配套。
