# Agent 常驻安装、升级与卸载

当前推荐的 Linux 执行端方式是独立 venv + systemd 常驻轮询：不把宿主机用户执行放进特权容器；容器仍可作为容器内隔离测试用途，不能借此管理宿主机账号。

## 一键安装（推荐）

主服务与 Agent 各提供一条 curl 脚本，见 [deploy/README.md](../deploy/README.md)：

```sh
# 主服务（跑控制服务的机器）
curl -fsSL https://raw.githubusercontent.com/hewenze11/ai-ops/main/deploy/install-control.sh | sudo bash

# 执行端（要被 AI 操作的机器，用主服务打印的配对码）
curl -fsSL https://raw.githubusercontent.com/hewenze11/ai-ops/main/deploy/install-agent.sh | sudo bash -s -- --pairing-code 'aiops1-...'
```

脚本已在真机端到端验证（见下方“真机验证记录”）。

## 安装

```sh
python3 -m venv /opt/ai-ops-agent/venv
/opt/ai-ops-agent/venv/bin/pip install ./ai-ops-agent-0.1.0.dev2-py3-none-any.whl
install -d -m 700 /etc/ai-ops-agent
/opt/ai-ops-agent/venv/bin/ai-ops-agent install-systemd \
  --server-url https://control.example \
  --asset-id your-asset \
  --token REPLACE_FROM_SECURE_PROVISIONING \
  --user ops_read
```

`install-systemd` 会：

1. 生成 `/etc/ai-ops-agent/config.json`，权限 0600，属主为服务运行账号；
2. 写入 `/etc/systemd/system/ai-ops-agent.service`；
3. 执行 `systemctl daemon-reload` 并按需要 `enable --now`。

Token 通过主服务 `POST /api/v1/assets` 一次性取得：它只写入本机 0600 文件，不进入命令行历史、Git 或聊天。多个 `--user` 可重复传入。想要以 root 启动 Agent 才能切换到其他系统账号；此时允许 root 就等于把机器交给该角色，这是明确剩余风险。命令可加 `--print-only` 先看将生成的文件内容，`--no-start` 只写文件不启动。

## 升级

```sh
/opt/ai-ops-agent/venv/bin/pip install --upgrade ./ai-ops-agent-<new>.whl
systemctl restart ai-ops-agent
```

- 配置格式未变时不需重新注册。
- 升级前 journal 里 `started` 的记录按未知处理，不会重放命令。
- 协议升级后（1.0 → 1.1）旧 Agent 仍能被主服务调度，但不会获得运行中取消能力，直到完成升级。

## 卸载

```sh
systemctl disable --now ai-ops-agent
rm /etc/systemd/system/ai-ops-agent.service
systemctl daemon-reload
```

配置、journal 与 venv 目录需要自行确认后删除；`install-systemd` 不做隐式清理。已在主服务注册的资产需单独处理（当前预览未提供删除接口，属于已知缺口）。

## 运行与排障

```sh
systemctl status ai-ops-agent
journalctl -u ai-ops-agent -n 50
```

日志只包含异常类型，不含响应正文、请求头、配置或秘密。`--once` 仍是联调入口（处理待回传结果并尝试领取一个任务）。主服务上线前请先确认 `GET /api/v1/agents/{asset_id}/status` 显示在线。

## 未知执行处置

Agent 崩溃重启后，未确认的任务上报 `unknown`，主服务阻塞该角色后续任务。当前预览没有一键处置接口；应先人工核实机器实际状态，再决定是否通过数据库/后续管理接口解除。不要用取消来清除 unknown。

## 真机验证记录（一键部署）

在预览机（Docker 已装）上完整跑了一遍两条脚本：

1. **主服务**：`install-control.sh` 建目录、生成 admin_token、起容器（镜像不可拉时回退本地副本并告警、无本地副本则明确报错）、建角色 `ops` 与资产 `agent-1`、打印配对码，退出码 0。
2. **执行端**：`install-agent.sh` 解析配对码、建两个最小权限账号（只读 + 可改）、装 venv 与 systemd 单元、启动，退出码 0。
3. **端到端执行**：以 `run_as=aiops_r2` 提交 `id; whoami; echo HELLO-E2E-OK`，任务 `state=succeeded`、`exit_code=0`，标准输出为 `uid=994(aiops_r2) ... aiops_r2 / HELLO-E2E-OK`，租约正常关闭（`lease.closed=true`）。

### 关键修复：systemd 单元不能带 `NoNewPrivileges`

Agent 以 root 运行才能切换到允许的普通账号时，单元**不能**带 `NoNewPrivileges=yes`，也不能带空 `CapabilityBoundingSet`：那会让子进程的 `setgroups/setgid` 报 `PermissionError: [Errno 1] Operation not permitted`（实测症状：任务直接失败、journal 出现 `DBG_OSERROR` 回溯）。

- 单账号、非 root 运行：保留最严（`NoNewPrivileges=yes` + 空 capability）。
- root 运行以切账号：改用有界 capability 集（`CAP_SETUID CAP_SETGID CAP_CHOWN CAP_DAC_OVERRIDE CAP_KILL CAP_SETPCAP CAP_SYS_PTRACE`），最小权限由**账号白名单**保证，而非该标志。

见 `ai_ops_agent/service.py` 的 `HARDEN_ROOT` / `HARDEN_SWITCH`，以及 `tests/test_service.py` 对应用例。

## 自检：先问机器，再问人

两条入口，同一套检查、同一套人话：

- 命令行：`ai-ops-doctor`（在宿主机上跑，能看到宿主层的东西：磁盘、sudo、kdump、时钟）
- 接口：`GET /api/v1/doctor`（管理令牌；控制台「自检」页用的就是它）

检查项：Python 版本、管理员令牌（存在/权限/长度/是否用环境变量传）、数据库完整性、
磁盘空间、监听端口、时钟同步、免密 sudo、控制台静态资源、Agent 在线与版本、
TLS 叶子证书剩余有效期。
每一项都对应一次真实故障，输出末尾是「怎么改」，不是堆栈。
有失败时命令行退出码为 1，警告不影响退出码。

服务内视角与宿主视角的差别是**写明的**，不是悄悄少一行：

- 磁盘是容器的盘，不是宿主的；
- 容器里没有 `sudo`、也没有 `timedatectl`，这两项在接口里降级为警告并说明原因；
- 「端口有没有在听」由「本次请求就是从这个端口进来的」直接回答——容器里做的 bind 探测
  只会误报，因此接口把这一行替换为事实陈述。

`GET /api/v1/doctor?model=true` 会真的向模型服务发一个最小请求（消耗少量 token），
用于确认 Key/BaseURL 是否可用；默认不发。控制台里这一项在开关后面，且开启后要再点一次
「重新检查」才生效——避免有人只是点着玩就花掉额度。

证书检查读的是叶子证书（路径取 `AI_OPS_TLS_CERT`，默认 `/opt/ai-ops/tls/server.pem`；
文件不存在就跳过，不报错）。剩余 30 天内是警告，不足 7 天或已过期是失败——过期不是
“性能下降”，而是到期当天所有固定了指纹的 Agent 同时拒连，所以必须在这之前报警。

## TLS：给 Agent 的证书不需要域名

先分清两个方向，它们的答案不一样：

| 谁连过来 | 需要什么 | 为什么 |
|---|---|---|
| **Agent / 联邦成员** | 私有 CA + 证书带 IP SAN | 两端都是我们的程序。自签 CA 加指纹固定比公共 CA 更强：公共 CA 只证明“域名归你”，证明不了“这台机器就是我登记的那台” |
| **浏览器**（控制台） | 可信证书，即域名 + Let's Encrypt | 浏览器只信任内置公共 CA，而公共 CA 要验证域名所有权 |

Agent 侧一直是 fail-closed 的：`_validate_endpoint` 只接受 `https://`（例外是显式的
loopback 开发 HTTP）。所以在没有 TLS 入口之前，跨机器的 Agent 只能靠 SSH 隧道把远端
控制面映射成本机 loopback——那是权宜之计，不是设计。

### 1. 生成证书

```bash
ai-ops-tls init --host 8.140.32.209 --host controller.example.internal --dir /opt/ai-ops/tls
```

输出 `ca.key`/`ca.pem`（CA，`0600`）、`server.key`/`server.pem`/`fullchain.pem`（叶子证书，
SAN 就是给的每个 `--host`，IP 和 DNS 都行），以及一行指纹：

```
AI_OPS_TLS_PIN=sha256/usa7qG687R3wBerWC1m9+YoyE5B57KrqEOxNlUKQp7M=
```

几条规矩：

- **重复执行会拒绝覆盖**（`--force` 才改）。换 CA 会让所有 Agent 的指纹同时失效，
  这必须是显式动作，不能是“安装脚本又跑了一遍”。
- `ca.key` 不要留在控制面上，签完就该离线保存；控制面运行只需要 `server.*`。
  要再签证书时把 `ca.key` 临时拿回来。
- 私钥权限是 `0600`，且从第一个字节就是——不是先写再 chmod。
- 证书里有 SKI/AKI。少了这两个扩展，OpenSSL 客户端会报
  `Missing Authority Key Identifier`，看起来像“CA 不对”，实际是证书缺字段（本项目
  第一版就踩了，被真实客户端当场打回）。

### 2. 让控制面在 TLS 上监听

控制面本身仍是 HTTP（只监听回环/容器网络），TLS 由前置反代终止。nginx 示例：

```nginx
server {
    listen 443 ssl;
    http2 on;
    server_name _;
    ssl_certificate     /opt/ai-ops/tls/fullchain.pem;
    ssl_certificate_key /opt/ai-ops/tls/server.key;
    ssl_protocols TLSv1.2 TLSv1.3;
    ssl_session_tickets off;
    location / {
        proxy_pass http://127.0.0.1:18090;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto https;
        proxy_buffering off;          # 对话是流式返回
        proxy_read_timeout 3600s;
    }
}
```

`fullchain.pem`（叶子 + CA）而不是 `server.pem`：否则客户端会报
`unable to get local issuer certificate`。

### 3. 让 Agent 信任它

Agent 侧两个可选字段，二选一或都给（都给就同时校验链条与指纹）：

```json
{"controllers": [{
  "name": "main",
  "url": "https://8.140.32.209",
  "token": "…",
  "pin": "sha256/usa7qG687R3wBerWC1m9+YoyE5B57KrqEOxNlUKQp7M=",
  "ca_file": "/etc/aiops-controller-ca.pem"
}]}
```

- **只给 `pin`**：Agent 没有 CA 也能验——指纹本身就是信任锚。适合 Agent 分散在客户
  网络、不想分发 CA 文件的场景。
- **只给 `ca_file`**：标准链验证 + 主机名校验。`ca.pem` 可以随便分发，它不含私钥。
- **两个都给**：链条与指纹都验。

指纹校验发生在 `connect()` 里、**一个字节的请求发出之前**。顺序很重要：晚一步，
bearer token 就已经送给冒充者了。`tests/test_tls_pin.py` 用一个真实 TLS 服务断言
“指纹不对时服务端一个请求都没收到”。

### 4. 浏览器：同一个 443 上按 SNI 分两张证书

浏览器只信任公共 CA，而给 Agent 的证书是私有 CA 签的。两者不需要争 443：nginx 按
SNI（浏览器/客户端说的主机名）选 server 块。

- **不带 SNI**（Agent 连 `https://8.140.32.209`，直连 IP）：命中默认 server 块
  （`listen 443 ssl default_server`），出私有 CA 的 `fullchain.pem`，Agent 的指纹固定
  完全不受影响。
- **带 SNI**（浏览器开 `https://8-140-32-209.sslip.io`）：命中单独的 server 块，出
  Let's Encrypt 的证书，浏览器绿锁。

没有域名时的测试域名是 sslip.io：`8-140-32-209.sslip.io` 直接解析到 `8.140.32.209`，
不用买域名。

**用 TLS-ALPN-01 验证，不要用 HTTP-01。** 境内服务器上未备案的域名走 80 端口会被
网络边界重置：Let's Encrypt 的主验证节点能拿到 `200`，但多视角验证里的其他节点收到
`Connection reset by peer`，certbot 的 `--webroot` 因此连续失败。改在 443 上用
TLS-ALPN-01（经 SNI 分流出验证证书的握手，不再经过 80 的域名过滤）一次签发成功：

```bash
# 安装：apt-get install -y socat；acme.sh 从 github.com/acmesh-official/acme.sh 取
export ~/.acme.sh/acme.sh.env
acme.sh --issue --alpn --tlsport 443 -d 8-140-32-209.sslip.io \
  --server letsencrypt \
  --pre-hook "systemctl stop nginx" --post-hook "systemctl start nginx"
acme.sh --install-cert -d 8-140-32-209.sslip.io --ecc \
  --key-file /etc/nginx/tls/sslip.key \
  --fullchain-file /etc/nginx/tls/sslip.fullchain.pem \
  --reloadcmd "nginx -t && systemctl reload nginx"
```

443 上给浏览器的 server 块（与默认 443 块反代配置相同，只换证书）：

```nginx
server {
    listen 443 ssl;
    http2 on;
    server_name 8-140-32-209.sslip.io;
    ssl_certificate     /etc/nginx/tls/sslip.fullchain.pem;
    ssl_certificate_key /etc/nginx/tls/sslip.key;
    # ... 与默认 443 块相同的 location / ...
}
```

续期：acme.sh 把 `--alpn`、`pre-hook`/`post-hook` 记在域名配置里，root 的 crontab
加一行 `acme.sh --cron --home /root/.acme.sh`（每天凌晨跑，未到续期时间会直接跳过）。
TLS-ALPN 验证需要 443 空出来，所以续期那一刻 nginx 会停约 10 秒。Let's Encrypt
证书 90 天有效，acme.sh 按 ARI 建议窗口在到期前约 30 天自动续。`sslip.io` 的域名归第三方，只适合测试环境；有正式域名时
换掉 `server_name` 与证书路径即可。

不做这一步，用浏览器打开 `https://<ip>/` 会看到“不安全”——**这是预期的**：默认 443
出的是给 Agent 的私有证书，不是给浏览器背书用的。功能不受影响（页面照常工作）。

### 5. 轮换

- 换叶子证书、保留同一把私钥：`ai-ops-tls renew --dir /opt/ai-ops/tls`。**指纹不变**，
  Agent 不用动；重签后 reload 反代。
- 换私钥或换 CA：所有 Agent 必须同时更新 `pin`/`ca_file`。先加第二把（新）再删旧的
  属于后续工作；当前实现一次只认一个指纹。

### 6. 已知未做

- 证书与私钥不进备份包（`ai-ops-backup` 不打包 `/opt/ai-ops/tls`），重装要重新签，
  或者自己备份 `ca.key`。
