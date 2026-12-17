"""doctor 的检查项逐条验证。

每一条都不是为了覆盖率：这些检查各自对应一次真实故障（令牌别的账号能读、
数据库损坏时看着像空库、磁盘满了表现成任务一直失败、wheel 少打了一个目录
导致 /governance 503）。测试用真实的文件、真实的 SQLite、真实的 socket。
"""
import os
import socket
import sqlite3

import pytest

from ai_ops import doctor


def _token(tmp_path, mode=0o600, body='x' * 48):
    path = tmp_path / 'admin_token'
    path.write_text(body, encoding='utf-8')
    os.chmod(path, mode)
    return str(path)


def test_a_missing_token_file_says_how_to_make_one(tmp_path):
    report = doctor.check_token_file(str(tmp_path / 'nope'))
    assert report.level == doctor.FAIL
    assert 'ai-ops-admin-token' in report.hint


def test_an_unset_token_is_a_failure_not_a_default():
    report = doctor.check_token_file('')
    assert report.level == doctor.FAIL
    assert 'AI_OPS_ADMIN_TOKEN_FILE' in report.message


posix_only = pytest.mark.skipif(os.name == 'nt', reason='chmod 在 Windows 上不控制读取权限')


@posix_only
def test_a_world_readable_token_is_a_failure(tmp_path):
    report = doctor.check_token_file(_token(tmp_path, mode=0o644))
    assert report.level == doctor.FAIL
    assert 'chmod 600' in report.hint


def test_the_mode_rules_are_platform_independent():
    assert doctor.assess_token(0o600, 48).level == doctor.OK
    assert doctor.assess_token(0o640, 48).level == doctor.WARN
    assert doctor.assess_token(0o604, 48).level == doctor.FAIL
    assert doctor.assess_token(0o644, 48).level == doctor.FAIL


def test_a_short_token_is_refused(tmp_path):
    report = doctor.assess_token(0o600, 5, '/run/secrets/admin_token')
    assert report.level == doctor.FAIL
    assert '重新生成' in report.hint


@posix_only
def test_a_proper_token_passes(tmp_path):
    report = doctor.check_token_file(_token(tmp_path))
    assert report.level == doctor.OK
    assert '0600' in report.message


def test_a_proper_token_is_readable_without_checking_its_mode(tmp_path):
    report = doctor.check_token_file(_token(tmp_path))
    assert report.level in (doctor.OK, doctor.WARN)


def test_a_long_token_with_a_tight_mode_passes_the_rules():
    assert doctor.assess_token(0o600, 48, '/run/x').level == doctor.OK


def test_a_token_in_the_environment_is_a_warning():
    report = doctor.check_token_env({'AI_OPS_ADMIN_TOKEN': 'x' * 48})
    assert report.level == doctor.WARN
    assert doctor.check_token_env({'AI_OPS_ADMIN_TOKEN_FILE': '/run/x'}) is None


def test_a_missing_database_is_not_an_error_on_a_fresh_install(tmp_path):
    report = doctor.check_database(str(tmp_path / 'control.db'))
    assert report.level == doctor.WARN
    assert '首次启动' in report.hint


def test_a_real_database_reports_its_tables(tmp_path):
    path = tmp_path / 'control.db'
    connection = sqlite3.connect(str(path))
    connection.execute('CREATE TABLE assets(id TEXT)')
    connection.commit()
    connection.close()
    report = doctor.check_database(str(path))
    assert report.level == doctor.OK
    assert '1 张表' in report.message


def test_a_corrupted_database_is_a_failure_with_a_way_back(tmp_path):
    path = tmp_path / 'control.db'
    path.write_bytes(b'this is not sqlite\n' * 100)
    report = doctor.check_database(str(path))
    assert report.level == doctor.FAIL
    assert 'ai-ops-restore' in report.hint


def test_a_full_disk_is_a_failure(tmp_path, monkeypatch):
    monkeypatch.setattr(doctor.shutil, 'disk_usage',
                        lambda path: type('U', (), {'total': 10 ** 9, 'used': 10 ** 9,
                                                    'free': 100 * 1024 ** 2})())
    report = doctor.check_disk(str(tmp_path))
    assert report.level == doctor.FAIL
    assert '1 GB' in report.message


def test_a_tight_disk_is_a_warning(tmp_path, monkeypatch):
    monkeypatch.setattr(doctor.shutil, 'disk_usage',
                        lambda path: type('U', (), {'total': 10 ** 11, 'used': 10 ** 11,
                                                    'free': 3 * 1024 ** 3})())
    assert doctor.check_disk(str(tmp_path)).level == doctor.WARN


def test_plenty_of_disk_passes(tmp_path, monkeypatch):
    monkeypatch.setattr(doctor.shutil, 'disk_usage',
                        lambda path: type('U', (), {'total': 10 ** 12, 'used': 0,
                                                    'free': 500 * 1024 ** 3})())
    assert doctor.check_disk(str(tmp_path)).level == doctor.OK


def test_an_occupied_port_that_answers_is_fine():
    listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    listener.bind(('127.0.0.1', 0))
    listener.listen(1)
    port = listener.getsockname()[1]
    try:
        report = doctor.check_port('127.0.0.1', port)
        assert report.level == doctor.OK
        assert '已有服务' in report.message
    finally:
        listener.close()


def test_a_free_port_passes():
    probe = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    probe.bind(('127.0.0.1', 0))
    port = probe.getsockname()[1]
    probe.close()
    assert doctor.check_port('127.0.0.1', port).level == doctor.OK


def test_a_wheel_without_the_console_bundle_is_caught(tmp_path):
    (tmp_path / 'console_web').mkdir()
    (tmp_path / 'console_web' / 'index.html').write_text('x')
    report = doctor.check_console_assets(str(tmp_path))
    assert report.level == doctor.FAIL
    assert 'governance' in report.message


def test_a_shell_without_its_hashed_bundles_is_caught(tmp_path):
    """The shell naming bundles that did not ship renders a blank page."""
    for relative in ('console_web/index.html', 'console/governance/index.html'):
        path = tmp_path / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text('x')
    report = doctor.check_console_assets(str(tmp_path))
    assert report.level == doctor.FAIL
    assert 'assets' in report.message


def test_a_complete_bundle_passes(tmp_path):
    for relative in ('console_web/index.html', 'console/governance/index.html'):
        path = tmp_path / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text('x')
    (tmp_path / 'console_web' / 'assets').mkdir()
    (tmp_path / 'console_web' / 'assets' / 'index-abc123.js').write_text('x')
    assert doctor.check_console_assets(str(tmp_path)).level == doctor.OK


def test_the_real_package_ships_both_pages(tmp_path):
    """Runs against the installed tree, not a fake: this is the 503 regression."""
    assert doctor.check_console_assets().level == doctor.OK


def test_sudo_without_root_is_reported_from_the_run_not_assumed(monkeypatch):
    monkeypatch.setattr(doctor, 'check_sudo_for_account', doctor.check_sudo_for_account)
    monkeypatch.setattr(os, 'geteuid', lambda: 1000) if hasattr(os, 'geteuid') else None
    if not hasattr(os, 'geteuid'):
        pytest.skip('POSIX only')
    monkeypatch.setattr(doctor.shutil, 'which', lambda name: '/usr/bin/sudo')
    report = doctor.check_sudo_for_account(runner=lambda argv: (0, ''))
    assert report.level == doctor.OK
    report = doctor.check_sudo_for_account(runner=lambda argv: (1, 'password is required'))
    assert report.level == doctor.FAIL


def test_the_summary_counts_failures_over_warnings():
    reports = [doctor.Report('a', doctor.OK, ''), doctor.Report('b', doctor.WARN, ''),
               doctor.Report('c', doctor.FAIL, '')]
    failures, warnings, verdict = doctor.summarise(reports)
    assert (failures, warnings) == (1, 1)
    assert '必须修复' in verdict


def test_main_exits_nonzero_only_when_something_must_be_fixed(tmp_path, monkeypatch, capsys):
    monkeypatch.setattr(doctor, 'collect', lambda **kwargs: [doctor.Report('a', doctor.WARN, 'w')])
    assert doctor.main([]) == 0
    monkeypatch.setattr(doctor, 'collect', lambda **kwargs: [doctor.Report('a', doctor.FAIL, 'f', 'hint')])
    assert doctor.main([]) == 1
    out = capsys.readouterr().out
    assert '怎么改：hint' in out




def test_inside_a_container_without_sudo_is_a_warning_not_a_failure(monkeypatch):
    """容器里只有容器用户，切不了身份是部署形态，不是坏安装。"""
    if not hasattr(os, 'geteuid'):
        pytest.skip('POSIX only')
    monkeypatch.setattr(os, 'geteuid', lambda: 10001)
    monkeypatch.setattr(doctor.shutil, 'which', lambda name: None)
    report = doctor.check_sudo_for_account(in_container=True)
    assert report.level == doctor.WARN
    assert '容器' in report.message
    report = doctor.check_sudo_for_account(in_container=False)
    assert report.level == doctor.FAIL


# ---- Agent 在线 / 版本 / 模型连通 -------------------------------------------

def _agents_db(tmp_path, rows):
    import sqlite3
    path = tmp_path / "control.db"
    connection = sqlite3.connect(str(path))
    connection.executescript(
        "CREATE TABLE assets(id TEXT PRIMARY KEY, name TEXT);"
        "CREATE TABLE agent_presence(asset_id TEXT PRIMARY KEY, instance_id TEXT,"
        " agent_version TEXT, protocol_version TEXT, last_seen REAL);")
    for asset_id, name, version, protocol, last_seen in rows:
        connection.execute("INSERT INTO assets VALUES(?,?)", (asset_id, name))
        connection.execute("INSERT INTO agent_presence VALUES(?,?,?,?,?)",
                           (asset_id, "i1", version, protocol, last_seen))
    connection.commit()
    connection.close()
    return str(path)


def test_an_agent_that_stopped_heartbeating_is_a_failure_with_names(tmp_path):
    now = 1_000_000.0
    path = _agents_db(tmp_path, [("a1", "web-01", "1.0", "1.1", now - 10),
                                 ("a2", "db-01", "1.0", "1.1", now - 500)])
    report = doctor.check_agents(now=now, db_path=path, ttl=90)
    assert report.level == doctor.FAIL
    assert "1/2" in report.message and "db-01" in report.message
    assert "ai-ops-agent" in report.hint


def test_all_agents_fresh_is_ok(tmp_path):
    now = 1_000_000.0
    path = _agents_db(tmp_path, [("a1", "web-01", "1.0", "1.1", now - 5)])
    assert doctor.check_agents(now=now, db_path=path).level == doctor.OK


def test_no_agents_at_all_is_not_a_failure(tmp_path):
    path = _agents_db(tmp_path, [])
    report = doctor.check_agents(db_path=path)
    assert report.level == doctor.OK
    assert "没有登记任何 Agent" in report.message


def test_an_agent_on_a_different_protocol_is_a_warning(tmp_path):
    path = _agents_db(tmp_path, [("a1", "web-01", "1.0", "1.0", 0)])
    report = doctor.check_agent_versions(db_path=path, expected=("1.1", "1.2", "1.3"))
    assert report.level == doctor.WARN and "1.0" in report.message
    assert doctor.check_agent_versions(db_path=path, expected=("1.0",)) is None


def test_a_newer_agent_version_is_not_reported_as_wrong(tmp_path):
    """1.3 against a 1.0 service is the normal combination; flagging it would
    send the operator to downgrade an agent that is working fine."""
    path = _agents_db(tmp_path, [("a1", "web-01", "1.0", "1.3", 0)])
    assert doctor.check_agent_versions(db_path=path) is None


def test_model_not_configured_is_a_warning_not_a_failure():
    report = doctor.check_model(None, None, None)
    assert report.level == doctor.WARN
    assert "不配模型" in report.hint


def test_a_rejected_key_says_the_key_is_the_problem():
    """三种失败对操作者的处置不同，不能都报成“模型不可用”。"""
    from ai_ops.model_client import ModelFailure
    assert "Key" in doctor._classify_model_failure(ModelFailure("MODEL_HTTP_401")).message
    assert doctor._classify_model_failure(ModelFailure("MODEL_HTTP_403")).level == doctor.FAIL
    assert "模型" in doctor._classify_model_failure(ModelFailure("MODEL_HTTP_404")).message
    assert "Key" in doctor._classify_model_failure(ModelFailure("MODEL_CREDENTIAL_EMPTY")).message
    assert doctor._classify_model_failure(ModelFailure("MODEL_TRANSPORT_OR_JSON_ERROR")).level == doctor.FAIL




# --- TLS 证书有效期 ---------------------------------------------------------

def _cert(tmp_path, days=400):
    from ai_ops.tls import init
    init(str(tmp_path / 'tls'), ['10.0.0.5'], days=days)
    return tmp_path / 'tls' / 'server.pem'


def test_a_certificate_with_time_left_is_ok(tmp_path):
    report = doctor.check_certificate(str(_cert(tmp_path, days=400)))
    assert report.level == doctor.OK
    assert '到期' in report.message


def test_a_certificate_expiring_within_a_month_is_a_warning(tmp_path):
    report = doctor.check_certificate(str(_cert(tmp_path, days=20)))
    assert report.level == doctor.WARN
    assert 'ai-ops-tls renew' in report.hint


def test_a_certificate_expiring_within_a_week_is_a_failure(tmp_path):
    report = doctor.check_certificate(str(_cert(tmp_path, days=3)))
    assert report.level == doctor.FAIL


def test_an_expired_certificate_is_a_failure(tmp_path):
    import datetime as dt
    path = _cert(tmp_path, days=3)
    future = dt.datetime.now(dt.timezone.utc) + dt.timedelta(days=10)
    report = doctor.check_certificate(str(path), now=future)
    assert report.level == doctor.FAIL
    assert '已过期' in report.message


def test_no_certificate_file_is_not_a_finding(tmp_path):
    assert doctor.check_certificate(str(tmp_path / 'missing.pem')) is None


def test_a_corrupt_certificate_file_is_reported_not_crashed(tmp_path):
    path = tmp_path / 'server.pem'
    path.write_text('not a certificate', encoding='utf-8')
    report = doctor.check_certificate(str(path))
    assert report.level == doctor.FAIL
