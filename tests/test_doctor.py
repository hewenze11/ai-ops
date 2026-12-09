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


def test_a_wheel_without_the_governance_bundle_is_caught(tmp_path):
    (tmp_path / 'console').mkdir()
    (tmp_path / 'console' / 'index.html').write_text('x')
    report = doctor.check_console_assets(str(tmp_path))
    assert report.level == doctor.FAIL
    assert 'governance' in report.message


def test_a_complete_bundle_passes(tmp_path):
    for relative in ('console/index.html', 'console/governance/index.html'):
        path = tmp_path / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text('x')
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
