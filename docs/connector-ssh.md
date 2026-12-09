# SSH Connector 设计（执行方式二选一）

资产注册时必须二选一：`agent`（本机执行 Agent）或 `ssh`（主服务直连执行）。同一资产只用一种方式，不做双路执行或自动切换。

## 与 Agent 的异同

| 维度 | Agent | SSH Connector |
| --- | --- | --- |
| 执行位置 | 目标机上的 Agent 进程 | 主服务进程内（paramiko 直连） |
| 领取模型 | Agent 主动 `claim` | 主服务连接器 worker 直接派发 |
| 凭据 | 资产 `agent_token` | SSH 主机/端口/账号/认证（密钥优先） |
| 在线判定 | 心跳（30 秒） | 连接可达性 |
| 输出/超时/取消 | 协议 1.1 | 主服务本地实现，语义对齐 |
| 任务状态机 | 与 Agent 相同 | 与 Agent 相同 |

两者共用同一套 `roles / role_turns / tasks / task_leases / audit`，因此模型轮次、租约、unknown 人工处置、审计的行为一致。

## 资产模型

`assets` 增加 `connection_type`（`agent` | `ssh`，默认 `agent`）。SSH 资产的连接信息放在独立表 `asset_connections`，不与 `task` 混合：

- `host`、`port`、`username`、`auth_kind`（`key` | `password`）。
- 主机公钥必须预置：`ssh_host_key` 存一行 OpenSSH 公钥（`ssh-ed25519 AAAA... comment`）。连接器把它作为**唯一**可信主机密钥，`RejectPolicy` 拒绝其他任何密钥；未预置则直接拒绝连接（fail closed），不做 TOFU。
- 私钥/密码**不落明文**：存 `secret_ref`（指向服务器上的密钥文件路径）或加密后的密文。凭证只在连接器进程内解密使用，绝不进入模型上下文、审计、日志或 GET 响应。公钥本身不是秘密，但 GET 响应只回 `ssh_host_key_pinned` 布尔值，不回密钥内容。

### secret 文件权限（常见坑）

连接器运行在主服务容器内（uid 10001）。`secret_ref` 指向的文件**及其每一层父目录**都必须对该用户**可读/可进入**，否则 `_load_secret` 抛 `PermissionError`，任务报 `SECRET_NOT_READABLE`、`ssh/check` 返回同码与提示：

```sh
# 目录 755、文件 600 且属主为容器用户
chmod 755 /opt/ai-ops/connector
chmod 600 /opt/ai-ops/connector/id_ed25519
chown 10001:10001 /opt/ai-ops/connector/id_ed25519
```

注意：文件本身 0600 而**父目录 0700 root** 是最隐蔽的错配——容器能“看到路径”却进不去。错误码映射：`SECRET_NOT_FOUND`（不存在）、`HOST_KEY_NOT_PINNED`（未预置主机公钥）、`HOST_KEY_INVALID`（预置公钥格式非法）、`CONNECTION_FAILED`（其余网络/认证失败）。

## 派发流程（SSH 资产）

1. 任务进入 `queued`（与 Agent 一致，`mode=direct`）。
2. 连接的 `role_turn.state='waiting_tool'` 且无更早未完成轮次时，连接器 worker 取任务。
3. 连接器开租约（`open_lease`）、置 `claimed`，通过 SSH 执行命令。
4. 执行使用：非交互 shell、`timeout`、有限输出、按 `run_as` 切换用户（`sudo -n -u`，无免密即失败，不换 root）。
5. 结果写回 `tasks.result`，关闭租约，置轮次状态，写审计——与 Agent 路径同一套校验。
6. 连接中断无法确认结果 → 上报 `unknown`，进入人工处置，绝不重放命令。

## 以 `run_as` 身份写文件（SSH 资产）

SFTP 没有“换用户”这回事，字节只能由**登录账号**写出；而 `chown` 是 root 的特权，
非 root 登录账号想把文件交给别人这条路根本走不通。所以当 `run_as != ssh_user` 时，
字节不落盘到登录账号名下，而是经 stdin 直接灌给以 `run_as` 运行的 `tee`：

1. `sudo -n -u <run_as> -- /usr/bin/tee -- <同目录 .aiops-<毫秒>.tmp>`，新内容从 stdin 写入；
2. `sudo -n -u <run_as> -- /bin/chmod <原模式> -- <临时文件>`；
3. `sudo -n -u <run_as> -- /bin/mv -f -- <临时文件> <目标>`。

每一步都真的以 `run_as` 执行，收据、审批卡片和审计里写的账号就是实际动手的账号，
文件属主天然是它，不需要也不依赖 chown。

sudoers 需要这四项（`/bin/true` 供预检）：

```
t4op ALL=(t4ops) NOPASSWD: /bin/true, /usr/bin/tee, /bin/chmod, /bin/mv
```

前置检查在**任何步骤执行之前**做：`id -u/-g <run_as>` 能解析、`sudo -n -u <run_as>
-- /bin/true` 返回 0。任一不成立→整单 `WRITE_IDENTITY_UNAVAILABLE`，一步都不跑。
执行中任何一步失败（sudoers 少 `tee`/`chmod`/`mv`、目录不可写）同样报这个码：
目标文件保持原样，临时文件由登录账号尝试删除（目录对登录账号可写时能删掉；
删不掉就留着，不会顶替目标）。

其它硬规则：目标文件必须属于 `run_as`（否则 `WRITE_IDENTITY_OWNER_MISMATCH`，
和 Agent 本地路径一致）。备份仍由登录账号写，因此**非 root 登录时备份目录必须对它可写**：
默认 `/var/lib/ai-ops/backups/files`，可用环境变量 `AI_OPS_BACKUP_DIR` 改到例如
`/home/ops/.ai-ops/backups/files`；写不进去就报 `PATCH_BACKUP_UNAVAILABLE` 并且不动目标
文件（没有备份就没有回滚，宁可不改）。

真机验证（209，2026-12-09，登录 `t4op` 非 root、`run_as=t4ops`，`/srv/t4b/app.conf`
原 `t4ops:t4ops 640`，目录 `2770 t4ops`）：

| 场景 | 结果 |
|---|---|
| 无 sudoers | 预检即 `WRITE_IDENTITY_UNAVAILABLE`，目标零变化、无临时文件 |
| `NOPASSWD: true, tee, chmod, mv` | 成功，内容更新，属主 `t4ops:t4ops`、模式 `640` 不变 |
| `NOPASSWD: true, tee`（缺 chmod/mv） | 第三步失败 → `WRITE_IDENTITY_UNAVAILABLE`，目标原样、临时文件已清理 |

登录 `root`、`run_as=t4ops`（管理员账号直连）此前的验证仍然成立。

## 取消

取消语义对齐 Agent：`queued/awaiting_approval` 直接取消；`claimed` 置 `cancel_requested_at`，连接器轮询到后终止远程进程组，回 `cancelled`；`unknown` 不可取消。

## 安全边界（不宣称的）

- 不承诺任意 SSH 端点绝对安全；只做到密钥认证优先、预置主机公钥并严格校验（拒绝未预置密钥、拒绝中途密钥变更）、拒绝明文密码回显、输出有限。
- 不承诺连接器杜绝凭据泄露（用户已明确接受剩余风险）。
- 远端命令注入面与 Agent 一致：模型只能通过受校验的 `execute_command` 工具产出命令，命令本身按用户选定账号在其目标机执行。

## 实现顺序

1. 资产模型加 `connection_type` + `asset_connections` 表（迁移到 schema 6）。
2. SSH 连接器 worker（paramiko）：租约、执行、超时、输出、结果回写。
3. 取消通路。
4. 真机验证脚本：用测试机自身当 SSH 目标，验证 direct/confirm/取消/unknown/输出归档。
