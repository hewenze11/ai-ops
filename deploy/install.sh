#!/usr/bin/env bash
# AI Ops 主服务 · 一条命令部署脚本（傻瓜版）
#
# 用法（在目标 Linux 上，一条命令）：
#   curl -fsSL https://github.com/hewenze11/ai-ops/releases/latest/download/install.sh | sudo bash
#
# 也可以先下载再执行（能传参数）：
#   curl -fsLO https://github.com/hewenze11/ai-ops/releases/latest/download/install.sh
#   sudo bash install.sh --port 8765 --bind 0.0.0.0
#
# 它做什么：
#   1. 检查 docker / compose / curl；缺了会问你，同意后自动装
#   2. 建专属目录（默认 /opt/ai-ops），写一个带注释的配置文件
#   3. 生成管理员 Token（0600，容器内以 10001 用户读取）
#   4. 拉镜像启动；镜像仓库拉不到时，自动改用发布包里的镜像文件
#   5. 等 /healthz 通过，打印访问地址和 Token
#
# 它不做什么：不装 Nginx、不配 TLS、不自动对公网开放、不写模型 Key。
#
# 参数：
#   --port 8765          对外端口（默认 8765）
#   --bind 0.0.0.0       监听地址（默认 0.0.0.0；只想本机访问填 127.0.0.1）
#   --dir /opt/ai-ops    安装目录
#   --image <ref>        指定镜像（默认 ghcr.io/hewenze11/ai-ops:latest）
#   --no-hardening       不写资源保护（OOM 优先级/CPU/IO 权重）
#   -y, --yes            不交互，缺环境时直接装
set -euo pipefail

APP="ai-ops"
# Release CI replaces this with the tag of the assets served alongside the script.
RELEASE_TAG=""
IMAGE_REPO="ghcr.io/hewenze11/ai-ops"
DEFAULT_IMAGE="$IMAGE_REPO:${RELEASE_TAG:-latest}"
IMAGE="${AI_OPS_IMAGE:-$DEFAULT_IMAGE}"
DIR="${AI_OPS_DIR:-/opt/ai-ops}"
PORT="8765"
BIND="0.0.0.0"
ASSUME_YES=0
HARDENING=1
if [ -n "$RELEASE_TAG" ]; then
  RELEASE_URL="https://github.com/hewenze11/ai-ops/releases/download/$RELEASE_TAG"
else
  RELEASE_URL="https://github.com/hewenze11/ai-ops/releases/latest/download"
fi
RELEASE_BASE="${AI_OPS_RELEASE_BASE:-$RELEASE_URL}"

while [ $# -gt 0 ]; do
  case "$1" in
    --port) PORT="$2"; shift 2 ;;
    --bind) BIND="$2"; shift 2 ;;
    --dir) DIR="$2"; shift 2 ;;
    --image) IMAGE="$2"; shift 2 ;;
    --no-hardening) HARDENING=0; shift ;;
    -y|--yes) ASSUME_YES=1; shift ;;
    -h|--help) sed -n '2,30p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) printf '未知参数：%s（用 --help 看用法）\n' "$1" >&2; exit 2 ;;
  esac
done

if [ -t 1 ]; then
  C_OK=$'\033[32m'; C_WARN=$'\033[33m'; C_ERR=$'\033[31m'; C_STEP=$'\033[36m'; C_OFF=$'\033[0m'
else
  C_OK=; C_WARN=; C_ERR=; C_STEP=; C_OFF=
fi
ok()   { printf '%s✓%s %s\n' "$C_OK" "$C_OFF" "$*"; }
warn() { printf '%s!%s %s\n' "$C_WARN" "$C_OFF" "$*" >&2; }
die()  { printf '%s✗%s %s\n' "$C_ERR" "$C_OFF" "$*" >&2; exit 1; }
step() { printf '\n%s==> %s%s\n' "$C_STEP" "$*" "$C_OFF"; }

ask() { # $1 问题；返回 0 表示同意
  [ "$ASSUME_YES" -eq 1 ] && return 0
  local reply tty_fd
  if ! { exec {tty_fd}</dev/tty; } 2>/dev/null; then
    warn "非交互环境，不自动安装：$1"; return 1
  fi
  printf '%s [y/N] ' "$1" >&2
  read -r reply <&"$tty_fd" || true
  exec {tty_fd}<&-
  case "$reply" in [yY]|[yY][eE][sS]) return 0 ;; *) return 1 ;; esac
}

# ---------------------------------------------------------------- 0. 基本检查
[ "$(id -u)" -eq 0 ] || die "需要 root 权限。请用：curl -fsSL <地址> | sudo bash"

if [ -r /etc/os-release ]; then
  # shellcheck disable=SC1091
  . /etc/os-release
  ok "系统：${PRETTY_NAME:-$ID}"
fi

# ---------------------------------------------------------------- 1. Docker
if ! command -v docker >/dev/null 2>&1; then
  warn "没有安装 Docker"
  if ask "现在自动安装 Docker 吗？（官方脚本，会加 Docker 的软件源）"; then
    step "安装 Docker"
    if ! curl -fsSL --max-time 60 https://get.docker.com -o /tmp/get-docker.sh; then
      warn "拉不到官方安装脚本，改用系统软件源"
      if command -v apt-get >/dev/null 2>&1; then
        apt-get update -qq && apt-get install -y -qq docker.io docker-compose-v2
      elif command -v dnf >/dev/null 2>&1; then
        dnf install -y docker docker-compose-plugin
      elif command -v yum >/dev/null 2>&1; then
        yum install -y docker docker-compose-plugin
      else
        die "没有可用的软件包管理器，请手动安装 Docker + Compose v2 后重跑"
      fi
    else
      sh /tmp/get-docker.sh || die "Docker 安装失败；可手动安装后重跑"
    fi
    systemctl enable --now docker >/dev/null 2>&1 || true
    command -v docker >/dev/null 2>&1 || die "Docker 安装后仍不可用，请手动安装"
  else
    die "需要 Docker Engine 与 Compose v2：https://docs.docker.com/engine/install/"
  fi
fi

if docker compose version >/dev/null 2>&1; then
  COMPOSE="docker compose"
elif command -v docker-compose >/dev/null 2>&1; then
  COMPOSE="docker-compose"
else
  die "缺少 docker compose v2。Debian/Ubuntu：apt install docker-compose-v2"
fi
docker info >/dev/null 2>&1 || die "Docker 守护进程没在运行：systemctl start docker"
ok "Docker 可用（$($COMPOSE version --short 2>/dev/null || echo compose)）"

command -v curl >/dev/null 2>&1 || die "缺少 curl，请先安装：apt install curl"

# ---------------------------------------- 1.5 宕机取证能力（只检查，不阻断）
# 主服务的黑匣子能证明「机器什么时候死的」，但死因只存在于这台机器自己身上：
# 内核崩溃要看 kdump，重启前的日志要看 journald 是否持久化。缺了不影响安装，
# 但真出事时你手上只有一半证据，所以这里逐项检查并给出可执行的做法。
step "宕机取证能力检查（可选，不影响安装）"
FORENSIC_MISSING=0

journal_storage=""
for conf in /etc/systemd/journald.conf /etc/systemd/journald.conf.d/*.conf; do
  [ -f "$conf" ] || continue
  line="$(grep -hEs '^[[:space:]]*Storage[[:space:]]*=' "$conf" | tail -n 1 || true)"
  [ -n "$line" ] && journal_storage="$(printf '%s' "$line" | sed 's/.*=[[:space:]]*//')"
done
case "$journal_storage" in
  persistent) journal_persistent=1 ;;
  volatile|runtime) journal_persistent=0 ;;
  *) [ -d /var/log/journal ] && journal_persistent=1 || journal_persistent=0 ;;
esac
if [ "$journal_persistent" -eq 1 ]; then
  ok "日志持久化：重启后 journalctl 仍能看到重启前的记录"
else
  FORENSIC_MISSING=$((FORENSIC_MISSING + 1))
  warn "日志没持久化（Storage=${journal_storage:-auto}，/var/log/journal 不存在）：重启前的日志会丢"
  printf '    开启：sudo mkdir -p /var/log/journal && sudo systemctl restart systemd-journald
'
fi

crash_loaded="$(cat /sys/kernel/kexec_crash_loaded 2>/dev/null || echo 0)"
crash_size="$(cat /sys/kernel/kexec_crash_size 2>/dev/null || echo 0)"
if [ "$crash_loaded" = "1" ] && [ "${crash_size:-0}" != "0" ]; then
  ok "崩溃转储：kdump 已加载（crashkernel 预留 ${crash_size} 字节）"
else
  FORENSIC_MISSING=$((FORENSIC_MISSING + 1))
  warn "内核崩溃转储（kdump）没准备好：内核 panic 时不会留下 vmcore"
  if command -v apt-get >/dev/null 2>&1; then
    printf '    Debian/Ubuntu：sudo apt install kdump-tools，确认 /etc/default/grub 里有\n'
    printf '    crashkernel=256M（或发行版默认的 crashkernel=auto），然后 sudo update-grub && sudo reboot\n'
  elif command -v dnf >/dev/null 2>&1 || command -v yum >/dev/null 2>&1; then
    printf '    RHEL/CentOS：sudo dnf install kexec-tools && sudo systemctl enable --now kdump\n'
    printf '    并确认 /proc/cmdline 里有 crashkernel= 参数（没有就改 grub 后重启）\n'
  else
    printf '    装 kexec-tools/kdump-tools，并在内核命令行加 crashkernel= 参数后重启\n'
  fi
fi

if [ "$FORENSIC_MISSING" -eq 0 ]; then
  ok "两项都就绪：重启前的日志和内核崩溃转储都留得住"
else
  printf '  （缺 %d 项，不影响使用；补齐只影响出事之后能查到多少）\n' "$FORENSIC_MISSING"
fi


# ---------------------------------------------------------- 2. 目录与配置
step "准备安装目录 $DIR"
if [ -e "$DIR" ] && [ -n "$(ls -A "$DIR" 2>/dev/null || true)" ]; then
  if [ -f "$DIR/compose.yaml" ] || [ -f "$DIR/docker-compose.yml" ]; then
    warn "$DIR 里已经有部署文件，本次只补齐缺失部分，不覆盖已有配置与 Token"
  else
    die "$DIR 已存在且非空，但看不到部署文件。换个 --dir，或先自行清理"
  fi
fi
mkdir -p "$DIR"/{state,secrets,connector,logs,memory}
chmod 700 "$DIR/secrets"

if [ ! -s "$DIR/secrets/admin_token" ]; then
  umask 077
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 32 >"$DIR/secrets/admin_token"
  else
    head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' >"$DIR/secrets/admin_token"
  fi
  chmod 600 "$DIR/secrets/admin_token"
  ok "已生成管理员 Token"
else
  ok "沿用已有管理员 Token"
fi
# 容器内以 uid 10001 运行
chown -R 10001:10001 "$DIR/state" "$DIR/secrets" "$DIR/logs" "$DIR/memory" 2>/dev/null || true
chmod 600 "$DIR/secrets/admin_token"

ENV_FILE="$DIR/ai-ops.env"
if [ ! -f "$ENV_FILE" ]; then
  cat >"$ENV_FILE" <<EOF
# AI Ops 主服务配置 —— 纯文本，直接改，改完执行：
#   cd $DIR && docker compose --env-file ai-ops.env up -d
#
# 镜像地址（升级时把 latest 改成具体版本号更稳）
AI_OPS_IMAGE=$IMAGE
# 监听地址与端口：0.0.0.0 允许外部访问；只想本机用就填 127.0.0.1
AI_OPS_BIND=$BIND
AI_OPS_PORT=$PORT
#
# 可选后台能力，需要再改 1
AI_OPS_LOCAL_CONNECTOR_ENABLED=0
AI_OPS_ALERT_NOTIFY_ENABLED=0
AI_OPS_MEMORY_ARCHIVER_ENABLED=0
#
# ===== 模型（也可以进控制台里填）=====
# OPENAI_BASE_URL=https://api.openai.com/v1
# OPENAI_MODEL=gpt-4o-mini
# OPENAI_API_KEY=
EOF
  chmod 600 "$ENV_FILE"
  ok "已写入配置文件 $ENV_FILE"
else
  ok "保留已有配置文件 $ENV_FILE"
fi

cat >"$DIR/compose.yaml" <<'EOF'
services:
  control:
    image: ${AI_OPS_IMAGE:-ghcr.io/hewenze11/ai-ops:latest}
    # No container_name on purpose: a fixed name makes the container a host-wide
    # singleton, so a second install (another --dir, a staging copy) fails with
    # "name is already in use". Compose derives a per-directory name instead.
    restart: unless-stopped
    ports:
      - "${AI_OPS_BIND:-0.0.0.0}:${AI_OPS_PORT:-8765}:8765"
    environment:
      AI_OPS_ADMIN_TOKEN_FILE: /run/secrets/admin_token
      AI_OPS_LOCAL_CONNECTOR_ENABLED: "${AI_OPS_LOCAL_CONNECTOR_ENABLED:-0}"
      AI_OPS_ALERT_NOTIFY_ENABLED: "${AI_OPS_ALERT_NOTIFY_ENABLED:-0}"
      AI_OPS_MEMORY_ARCHIVER_ENABLED: "${AI_OPS_MEMORY_ARCHIVER_ENABLED:-0}"
    volumes:
      - ./state:/data
      - ./secrets/admin_token:/run/secrets/admin_token:ro
      - ./connector:/run/connector:ro
      - ./logs:/var/log/ai-ops
      - ./memory:/var/lib/ai-ops/memory
    read_only: true
    tmpfs:
      - /tmp:rw,noexec,nosuid,size=32m
    cap_drop: [ALL]
    security_opt: [no-new-privileges:true]
    logging:
      driver: json-file
      options: { max-size: "10m", max-file: "3" }
EOF
ok "已写入 $DIR/compose.yaml"

# Resource protection lives in an override file on purpose: Compose loads
# compose.override.yaml automatically, so a later `docker compose up -d` keeps it
# without anyone remembering an extra -f flag.
OVERRIDE="$DIR/compose.override.yaml"
if [ "$HARDENING" -eq 1 ]; then
  cat >"$OVERRIDE" <<'EOF'
# Weights, not quotas: when the machine is idle the control plane may still use
# all of it; when the machine is starving, it is reclaimed last and is the last
# thing the OOM killer looks at. A control plane that dies first cannot tell you
# the machine died — which is the entire point of running one.
services:
  control:
    oom_score_adj: -900
    # Docker exposes only the soft floor (memory.low).
    mem_reservation: 64m
    # Docker converts shares to cgroup v2 cpu.weight non-linearly
    # (1024 -> 100, 2048 -> 174); 2432 is what actually lands on 2x.
    cpu_shares: 2432
    blkio_config:
      weight: 30        # -> io.weight ~203 on cgroup v2
EOF
  # An unknown key aborts `up` instead of being ignored, and older Docker or
  # python docker-compose rejects some of these. Prove it parses first, then fall
  # back to a plain start rather than leaving the user with a broken install.
  if ( cd "$DIR" && $COMPOSE --env-file ai-ops.env config -q >/dev/null 2>&1 ); then
    ok "已启用资源保护：OOM 优先级 -900、CPU/IO 权重 2 倍、内存软下限 64M"
  else
    mv "$OVERRIDE" "$OVERRIDE.unsupported"
    warn "当前 Docker/Compose 版本不支持这些参数，已跳过资源保护（不影响使用）"
    warn "升级 Docker 后可重跑本脚本，或手工把 $OVERRIDE.unsupported 改回 .yaml 再验证"
  fi
else
  rm -f "$OVERRIDE"
  ok "已按 --no-hardening 跳过资源保护"
fi

# ------------------------------------------------------------ 3. 拿到镜像
# 优先走镜像仓库。拉不到（网络受限、仓库需要登录）时改用发布包里的镜像
# 文件，这是国内网络最常见的失败点，所以必须有这条退路。
step "准备镜像 $IMAGE"
have_image=0
if docker image inspect "$IMAGE" >/dev/null 2>&1; then
  ok "本机已有该镜像"
  have_image=1
fi

if [ "$have_image" -eq 0 ]; then
  printf '正在从镜像仓库拉取（首次约 300MB，慢是正常的）…\n'
  if timeout 900 docker pull "$IMAGE"; then
    ok "镜像拉取完成"
    have_image=1
  else
    warn "从镜像仓库拉取失败（常见原因：仓库未公开 / 网络受限）"
  fi
fi

if [ "$have_image" -eq 0 ] && [ "$IMAGE" = "$DEFAULT_IMAGE" ]; then
  step "改用发布包里的镜像文件"
  FALLBACK_DIR="$(mktemp -d)" || die "无法创建镜像下载临时目录"
  trap 'rm -rf -- "$FALLBACK_DIR"' EXIT
  asset=ai-ops-image.tar.gz
  printf '正在下载 %s/%s …\n' "$RELEASE_BASE" "$asset" >&2
  if curl -fL --retry 3 --retry-delay 2 -# -o "$FALLBACK_DIR/$asset" "$RELEASE_BASE/$asset" &&
     curl -fsSL --retry 3 -o "$FALLBACK_DIR/$asset.sha256" "$RELEASE_BASE/$asset.sha256"; then
    read -r expected _ < "$FALLBACK_DIR/$asset.sha256" || die "发布包校验文件无效"
    [[ "$expected" =~ ^[0-9a-fA-F]{64}$ ]] || die "发布包校验文件无效"
    (cd "$FALLBACK_DIR" && printf '%s  %s\n' "$expected" "$asset" | sha256sum --check --status) || die "发布包镜像 SHA-256 校验失败"
    printf '正在导入镜像…\n' >&2
    load_out="$(docker load -i "$FALLBACK_DIR/$asset")" || die "镜像导入失败"
    loaded="$(printf '%s\n' "$load_out" | awk '/^Loaded image: /{print $3}')"
    if [ -n "$RELEASE_TAG" ]; then
      [ "$loaded" = "$IMAGE" ] || die "发布包内镜像不匹配：应为 $IMAGE"
    else
      [[ "$loaded" == "$IMAGE_REPO":v* && "$loaded" =~ ^[a-zA-Z0-9./:_-]+$ ]] || die "发布包内镜像不是主服务的版本标签"
      IMAGE="$loaded"
      sed -i "s#^AI_OPS_IMAGE=.*#AI_OPS_IMAGE=$loaded#" "$ENV_FILE"
    fi
    docker image inspect "$IMAGE" >/dev/null 2>&1 || die "导入后找不到镜像 $IMAGE"
    ok "镜像已导入（$IMAGE）"
    have_image=1
  else
    warn "镜像文件或校验文件下载失败"
  fi
fi
[ "$have_image" -eq 1 ] || die "拿不到镜像。可手动 docker pull 后加 --image 指定，或检查网络"

# ------------------------------------------------------------ 4. 启动
step "启动服务"
cd "$DIR"
$COMPOSE --env-file ai-ops.env up -d --no-build --pull never || die "启动失败：cd $DIR && $COMPOSE logs control 查看原因"

step "等待服务就绪"
ready=0
for _ in $(seq 1 30); do
  if curl -fsS --max-time 3 "http://127.0.0.1:${PORT}/healthz" >/dev/null 2>&1; then ready=1; break; fi
  sleep 2
done

[ "$ready" -eq 1 ] || die "服务未通过健康检查：cd $DIR && $COMPOSE --env-file ai-ops.env logs control"

TOKEN="$(cat "$DIR/secrets/admin_token")"
# A VPC box reports its private address first, which is useless to a human on the
# internet, and the common echo services are partly blocked in mainland China, so
# try several and ignore anything that comes back private.
PUBLIC_IP=""
if [ "$BIND" != "127.0.0.1" ]; then
for svc in https://ip.3322.net https://ipinfo.io/ip https://myip.ipip.net https://api.ipify.org; do
  raw="$(curl -fsS --max-time 4 "$svc" 2>/dev/null || true)"
  cand="$(printf '%s' "$raw" | grep -om1 -E '([0-9]{1,3}\.){3}[0-9]{1,3}' | sed -n '1p' || true)"
  case "$cand" in
    ""|127.*|10.*|192.168.*|172.1[6-9].*|172.2[0-9].*|172.3[01].*) continue ;;
  esac
  PUBLIC_IP="$cand"
  break
done
fi
IP="$PUBLIC_IP"
ADDRESS_NOTE=""
if [ "$BIND" = "127.0.0.1" ]; then
  IP="$BIND"
  ADDRESS_NOTE="（仅本机可访问）"
elif [ -z "$IP" ]; then
  IP="$(hostname -I 2>/dev/null | awk '{print $1}')"
  ADDRESS_NOTE="（这是本机地址；从别的机器访问请换成服务器公网 IP）"
fi
[ -n "$IP" ] || IP="<你的服务器IP>"

printf '\n'
ok "服务已就绪"

# The closing text must match what actually happened, not what we intended:
# a "protected" note after a --no-hardening install is worse than no note.
if [ -f "$DIR/compose.override.yaml" ]; then
  HARDEN_NOTE="资源保护（$DIR/compose.override.yaml）：OOM 优先级 -900、CPU/IO 权重 2 倍、内存软下限 64M。
不需要就删掉这个文件（或在安装时加 --no-hardening），不影响功能，只影响压力下谁先死。"
else
  HARDEN_NOTE="资源保护未启用（安装时用了 --no-hardening，或当前 Docker 不支持这些参数）。"
fi

cat <<EOF

────────────────────────────────────────────
部署完成

控制台地址   http://${IP}:${PORT}/${ADDRESS_NOTE}
管理员 Token ${TOKEN}

配置文件     $DIR/ai-ops.env
数据目录     $DIR/state
日志         $DIR/logs
────────────────────────────────────────────

下一步
  1. 浏览器打开上面的地址，把 Token 粘贴进去
  2. 建一个角色（填模型接口，或先关掉模型）
  3. 注册一台机器，让 AI 连上去

常用命令
  看日志   cd $DIR && $COMPOSE logs -f control
  重启     cd $DIR && $COMPOSE --env-file ai-ops.env restart
  升级     cd $DIR && $COMPOSE --env-file ai-ops.env pull && $COMPOSE --env-file ai-ops.env up -d
  停止     cd $DIR && $COMPOSE down     （不要加 -v，会删数据）

$HARDEN_NOTE

提示：当前监听 ${BIND}:${PORT}，请确认云安全组已放通该端口；
     长期对外使用请在前面加 HTTPS 反向代理，别把 Token 走明文网络。
EOF

printf '\n管理员 Token 只显示这一次，已同时保存在 %s/secrets/admin_token\n' "$DIR"
