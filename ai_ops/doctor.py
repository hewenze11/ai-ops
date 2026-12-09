"""ai-ops doctor: one pass over the things that break a fresh install.

Every check here exists because it has already gone wrong once, on a real host,
in a way that looked like "the product does not work" rather than "one file is
wrong". The output is meant for the person who runs ``curl ... | bash`` and
does not know what a wheel or a journal is, so each line ends with what to do
about it, not just what is wrong.

Exit code is 1 when anything must be fixed, 0 otherwise (warnings included):
it is used by scripts, and a warning is not a reason to block a start.
"""
from __future__ import annotations

import argparse
import os
import shutil
import socket
import sqlite3
import subprocess
import sys
import time
from pathlib import Path

OK, WARN, FAIL = 'ok', 'warn', 'fail'
MIN_TOKEN_LENGTH = 32
MIN_DISK_FREE = 1024 ** 3          # 1 GiB: below this SQLite and backups start failing
WARN_DISK_FREE = 5 * 1024 ** 3


class Report:
    """One finding: what was checked, how it came out, and what to do next."""

    __slots__ = ('name', 'level', 'message', 'hint')

    def __init__(self, name, level, message, hint=''):
        self.name = name
        self.level = level
        self.message = message
        self.hint = hint

    def line(self):
        return '[%-4s] %s: %s' % (self.level, self.name, self.message)


# --- individual checks ------------------------------------------------------

def assess_token(mode, length, path=''):
    """Decide on a readable token: mode first, then length.

    Pure so every rule can be tested on a filesystem that does not enforce
    modes (Windows ignores chmod for this purpose).
    """
    if mode & 0o007:
        return Report('管理员令牌', FAIL, '权限 %04o，其他账号可读' % mode,
                      'chmod 600 %s' % path)
    if mode & 0o070:
        return Report('管理员令牌', WARN, '权限 %04o，同组账号可读' % mode,
                      'chmod 600 %s' % path)
    if length < MIN_TOKEN_LENGTH:
        return Report('管理员令牌', FAIL, '长度 %d，短于 %d 位' % (length, MIN_TOKEN_LENGTH),
                      '用它当密码相当于没有密码；执行 ai-ops-admin-token 重新生成')
    return Report('管理员令牌', OK, '存在，权限 %04o，长度 %d' % (mode, length))


def check_token_file(path):
    """The admin token is the only thing between the internet and the console."""
    if not path:
        return Report('管理员令牌', FAIL, '没有配置 AI_OPS_ADMIN_TOKEN_FILE',
                      '在启动配置里指定一个只读的令牌文件路径；不要用环境变量传令牌')
    target = Path(path)
    if not target.exists():
        return Report('管理员令牌', FAIL, '文件不存在：%s' % path,
                      '执行 ai-ops-admin-token --path %s 生成一个' % path)
    try:
        mode = target.stat().st_mode & 0o777
        token = target.read_text(encoding='utf-8').strip()
    except OSError as error:
        return Report('管理员令牌', FAIL, '读不了：%s' % type(error).__name__,
                      '检查文件权限与所属用户（服务进程要能读）')
    # Windows 不用 chmod 控制读取权限，只检查存在与长度。
    return assess_token(0o600 if os.name == 'nt' else mode, len(token), path)


def check_token_env(environ):
    """A token in the environment is readable from /proc by every local user."""
    if environ.get('AI_OPS_ADMIN_TOKEN') and not environ.get('AI_OPS_ADMIN_TOKEN_FILE'):
        return Report('令牌传递方式', WARN, '令牌走环境变量 AI_OPS_ADMIN_TOKEN',
                      '环境变量对本机其他账号可见，改用 AI_OPS_ADMIN_TOKEN_FILE')
    return None


def check_database(path):
    """Integrity, not existence: a truncated SQLite file looks like an empty one."""
    target = Path(path or 'data/control.db')
    if not target.exists():
        return Report('数据库', WARN, '还不存在：%s' % target,
                      '首次启动会创建；如果服务已经跑过，说明路径配错了')
    directory = target.parent
    if not os.access(str(directory), os.W_OK):
        return Report('数据库', FAIL, '目录不可写：%s' % directory,
                      '服务进程没有写权限，第一次写入就会失败；检查目录属主')
    try:
        connection = sqlite3.connect('file:%s?mode=ro' % target.as_posix(), uri=True)
        try:
            verdict = connection.execute('PRAGMA integrity_check').fetchone()[0]
            tables = connection.execute(
                "SELECT count(*) FROM sqlite_master WHERE type='table'").fetchone()[0]
        finally:
            connection.close()
    except sqlite3.Error as error:
        return Report('数据库', FAIL, '打不开：%s' % error,
                      '文件损坏或被别的进程锁住；从最近的备份恢复（ai-ops-restore）')
    if verdict != 'ok':
        return Report('数据库', FAIL, '完整性检查未通过：%s' % verdict[:60],
                      '从最近的备份恢复（ai-ops-restore），不要继续写')
    size = target.stat().st_size / 1024 ** 2
    return Report('数据库', OK, '完整，%d 张表，%.1f MB' % (tables, size))


def check_disk(path):
    """Full disks fail as "任务一直失败", which reads like a product bug."""
    target = Path(path or '.').resolve()
    while not target.exists() and target != target.parent:
        target = target.parent
    try:
        usage = shutil.disk_usage(str(target))
    except OSError as error:
        return Report('磁盘空间', WARN, '算不出来：%s' % type(error).__name__)
    free = usage.free
    text = '%s 剩余 %.1f GB' % (target, free / 1024 ** 3)
    if free < MIN_DISK_FREE:
        return Report('磁盘空间', FAIL, text + '，低于 1 GB',
                      '清理日志/旧备份，否则新任务无法落盘')
    if free < WARN_DISK_FREE:
        return Report('磁盘空间', WARN, text + '，低于 5 GB',
                      '清一下旧备份（/var/lib/ai-ops/backups）或扩容')
    return Report('磁盘空间', OK, text)


def check_port(host, port, timeout=1.0):
    """An occupied port is normal when the service is already up."""
    probe = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        probe.bind((host, port))
        return Report('监听端口', OK, '%s:%d 可绑定' % (host, port))
    except OSError:
        pass
    finally:
        probe.close()
    probe = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    probe.settimeout(timeout)
    try:
        probe.connect((host if host not in ('0.0.0.0', '::') else '127.0.0.1', port))
        return Report('监听端口', OK, '%s:%d 已有服务在监听（若就是本服务则正常）' % (host, port))
    except OSError:
        return Report('监听端口', FAIL, '%s:%d 被别的进程占用，且连不上' % (host, port),
                      'ss -lntp | grep %d 找出占用者，或换一个 AI_OPS_PORT' % port)
    finally:
        probe.close()


def check_clock(runner=None):
    """A skewed clock makes leases expire early and logs interleave wrongly."""
    run = runner or _run
    if not shutil.which('timedatectl'):
        return Report('时钟同步', WARN, '没有 timedatectl，无法判断是否开启 NTP',
                      '确认 chrony/ntpd 在跑；时间偏差会让租约和日志时间线错乱')
    code, out = run(['timedatectl', 'show', '--property=NTPSynchronized', '--value'])
    if code != 0:
        return Report('时钟同步', WARN, 'timedatectl 调用失败')
    if out.strip().lower() == 'yes':
        return Report('时钟同步', OK, 'NTP 已同步')
    return Report('时钟同步', WARN, 'NTP 未同步',
                  'systemctl enable --now systemd-timesyncd 或 chronyd')


def check_sudo_for_account(runner=None, in_container=None):
    """run_as switching needs passwordless sudo unless the service is root."""
    run = runner or _run
    if not hasattr(os, 'geteuid') or os.geteuid() == 0:
        return Report('sudo 免密', OK, '以 root 运行，不需要 sudo')
    container = Path('/.dockerenv').exists() if in_container is None else in_container
    if not shutil.which('sudo'):
        if container:
            # Inside the container there is no second account to switch to, so
            # this is a configuration choice to state, not a broken install.
            return Report('sudo 免密', WARN, '容器内没有 sudo，无法切换到其他账号执行',
                          '容器部署下 run_as 只能等于容器用户（uid 10001）；需要切换账号请用 Agent 方式部署在宿主机上')
        return Report('sudo 免密', FAIL, '没有 sudo，无法以其他账号执行命令或写文件',
                      '要么以 root 运行，要么给这个账号装 sudo 并配置 NOPASSWD')
    code, _ = run(['sudo', '-n', 'true'])
    if code == 0:
        return Report('sudo 免密', OK, '当前账号可以免密 sudo')
    return Report('sudo 免密', FAIL, '当前账号没有免密 sudo',
                  '以 run_as 身份执行命令、写文件都会失败；配置 /etc/sudoers.d 的 NOPASSWD')


def check_console_assets(package_dir=None):
    """The wheel once shipped the workbench but not the permission console.

    Every source checkout hid it; only a real install answered 503. This check
    exists so that never again takes a deploy to notice.
    """
    base = Path(package_dir) if package_dir else Path(__file__).parent
    for relative in ('console/index.html', 'console/governance/index.html'):
        if not (base / relative).exists():
            return Report('控制台静态资源', FAIL, '缺 %s' % relative,
                          '安装包不完整：这是 wheel 打包问题，不是配置问题；重装官方安装包')
    return Report('控制台静态资源', OK, '两个页面的静态资源都在')


def check_python():
    version = sys.version_info
    text = '%d.%d.%d' % (version.major, version.minor, version.micro)
    if version < (3, 10):
        return Report('Python 版本', FAIL, text + '，低于 3.10',
                      '升级 Python；低于 3.10 时类型标注会在启动时直接报错')
    return Report('Python 版本', OK, text)


def _run(argv):
    """Run a helper command, never raising: doctor must finish all checks."""
    try:
        result = subprocess.run(argv, capture_output=True, text=True, timeout=10)
    except (OSError, subprocess.SubprocessError):
        return 1, ''
    return result.returncode, (result.stdout or '') + (result.stderr or '')


# --- assembling the report ---------------------------------------------------

def collect(environ=None, db_path=None, host=None, port=None,
            token_path=None, package_dir=None):
    environ = os.environ if environ is None else environ
    reports = [
        check_python(),
        check_token_file(token_path if token_path is not None
                         else environ.get('AI_OPS_ADMIN_TOKEN_FILE', '')),
        check_database(db_path if db_path is not None
                       else environ.get('AI_OPS_DB', 'data/control.db')),
        check_disk(db_path if db_path is not None else environ.get('AI_OPS_DB', '.')),
        check_port(host if host is not None else environ.get('AI_OPS_HOST', '127.0.0.1'),
                   int(port if port is not None else environ.get('AI_OPS_PORT', '8765'))),
        check_clock(),
        check_sudo_for_account(),
        check_console_assets(package_dir),
    ]
    extra = [check_token_env(environ)]
    reports.extend(item for item in extra if item is not None)
    return reports


def summarise(reports):
    failures = sum(1 for item in reports if item.level == FAIL)
    warnings = sum(1 for item in reports if item.level == WARN)
    if failures:
        verdict = '有 %d 项必须修复' % failures
    elif warnings:
        verdict = '没有阻塞问题，%d 项建议处理' % warnings
    else:
        verdict = '全部正常'
    return failures, warnings, verdict


def main(argv=None):
    parser = argparse.ArgumentParser(
        prog='ai-ops-doctor',
        description='检查这台机器上的 ai-ops 是否能正常工作（只读，不改任何东西）')
    parser.add_argument('--db', default=None, help='数据库路径（默认取 AI_OPS_DB）')
    parser.add_argument('--host', default=None, help='监听地址（默认取 AI_OPS_HOST）')
    parser.add_argument('--port', default=None, help='监听端口（默认取 AI_OPS_PORT）')
    parser.add_argument('--token-file', default=None, help='管理员令牌文件')
    args = parser.parse_args(argv)
    reports = collect(db_path=args.db, host=args.host, port=args.port,
                      token_path=args.token_file)
    print('ai-ops doctor  %s' % time.strftime('%Y-%m-%d %H:%M:%S %z'))
    print('')
    for item in reports:
        print(item.line())
        if item.hint:
            print('        怎么改：%s' % item.hint)
    failures, warnings, verdict = summarise(reports)
    print('')
    print('%s（%d 项检查，%d 项失败，%d 项警告）' % (verdict, len(reports), failures, warnings))
    return 1 if failures else 0


if __name__ == '__main__':
    sys.exit(main())
