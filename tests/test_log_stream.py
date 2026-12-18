import json
from threading import Event
from unittest.mock import MagicMock

import pytest
from ai_ops import connector_ssh as ssh, connector_local as local, log_stream as ls
from ai_ops import fanout, turns

BLOCK = b'     1\tINFO ok\n' * 5000
VIEW = {'contains': 'timeout', 'tail': True, 'limit': 1}
BASE = {'status': 'succeeded', 'exit_code': 0, 'output_truncated': False}


def test_split_records_redaction_and_tail():
    scan = ls.LogStream(VIEW)
    scan.feed(BLOCK)
    for byte in 'password=timeout\ntimeout first\ntimeout 超时'.encode():
        scan.feed(bytes([byte]))
    result = scan.finish(BASE)
    assert result['stdout'] == 'timeout 超时'
    assert result['stream_view'] == {'offset': 1, 'matches': 2, 'returned': 1, 'more': False}
    assert len(scan.lines) == 1 and len(scan.pending) < ls.MAX_LINE


def test_offset_not_applied_twice():
    view = {'contains': 'timeout', 'offset': 1, 'limit': 1}
    scan = ls.LogStream(view)
    scan.feed(BLOCK + b'timeout A\ntimeout B\ntimeout C\n')
    row = {'state': 'succeeded', 'result': json.dumps(scan.finish(BASE)),
           'payload': json.dumps({'kind': 'readonly', 'tool': 'read_file', 'params': {'view': view}})}
    assert json.loads(turns._tool_output(row))['stdout'] == 'timeout B'
    info = {}
    assert fanout.child_outcome(row, info) == ('ok', None, 'timeout B')
    assert info['more'] and info['matches'] == 3


def test_local_sink_and_inline_compatibility():
    scan = ls.LogStream(VIEW)
    local.LocalExecutor._append(scan, b'small\n', False)
    assert scan.finish(BASE)['stdout'] == 'small\n'
    scan = ls.LogStream(VIEW)
    local.LocalExecutor._append(scan, BLOCK, False)
    local.LocalExecutor._append(scan, b'timeout final\n', True)
    assert scan.finish(BASE)['stdout'] == 'timeout final'


def run_ssh(monkeypatch, data, code=0, cancel=False, timeout=60):
    client = MagicMock()
    chan = client.get_transport.return_value.open_session.return_value
    blocks = [data[i:i+8192] for i in range(0, len(data), 8192)]
    chan.recv_ready.side_effect = lambda: bool(blocks)
    chan.recv.side_effect = lambda n: blocks.pop(0)
    chan.recv_stderr_ready.return_value = False
    chan.exit_status_ready.side_effect = lambda: not blocks
    chan.recv_exit_status.return_value = code
    chan.closed = False
    monkeypatch.setattr(ssh, '_connect', lambda info: client)
    executor = ssh.ConnectorExecutor(None, None)
    event = Event()
    if cancel:
        event.set()
    monkeypatch.setattr(executor, '_connection', lambda asset: {})
    result = executor._run_readonly({'kind': 'readonly', 'tool': 'read_file', 'asset_id': 'fixture',
        'timeout_seconds': timeout, 'params': {'path': '/var/log/app.log', 'view': VIEW}}, event)
    assert 'timeout' not in chan.exec_command.call_args.args[0]
    assert chan.close.called and client.close.called
    return result


def test_ssh_tail_after_inline_limit(monkeypatch):
    result = run_ssh(monkeypatch, BLOCK + b'timeout final\n')
    assert result['stdout'] == 'timeout final' and result['status'] == 'succeeded'


@pytest.mark.parametrize('suffix,reason', [(b'bad\x00\n', 'VIEW_NOT_TEXT'), (b'\xff', 'VIEW_NOT_TEXT'),
    (b'-----BEGIN PRIVATE KEY-----\n', 'VIEW_MULTILINE_UNSUPPORTED'),
    (b'password: |\n', 'VIEW_MULTILINE_UNSUPPORTED'), (b'x'*17000, 'VIEW_LINE_LIMIT')])
def test_no_partial_hits(monkeypatch, suffix, reason):
    result = run_ssh(monkeypatch, b'timeout first\n' + BLOCK + suffix)
    assert result['status'] == 'failed' and result['error_code'] == reason
    assert not result['stdout'] and 'stream_view' not in result


@pytest.mark.parametrize('kwargs', [{'cancel': True}, {'timeout': 0}, {'code': 1}])
def test_interrupted(monkeypatch, kwargs):
    result = run_ssh(monkeypatch, b'timeout first\n' + BLOCK, **kwargs)
    assert result['status'] != 'succeeded' and not result['stdout'] and 'stream_view' not in result


def test_local_readonly_dispatch(monkeypatch):
    executor = local.LocalExecutor(None, None)
    def execute(run_as, argv, timeout, event, base, scan=None):
        assert run_as == 'ops_read' and argv == ['/usr/bin/cat', '--number', '--', '/var/log/app.log']
        scan.feed(BLOCK + b'timeout final\n')
        return scan.finish(BASE)
    monkeypatch.setattr(executor, '_execute_argv', execute)
    payload = {'kind': 'readonly', 'tool': 'read_file', 'run_as': 'ops_read',
               'params': {'path': '/var/log/app.log', 'view': VIEW}}
    assert executor._run_readonly(payload, Event())['stdout'] == 'timeout final'
    assert ssh._discover({'stream_view': {}, 'stdout': 'password=[REDACTED]'}, 'readonly', payload) == []


def test_scan_and_result_limits(monkeypatch):
    monkeypatch.setattr(ls, 'MAX_RESULT', 3)
    assert run_ssh(monkeypatch, BLOCK + b'timeout\n')['error_code'] == 'VIEW_RESULT_LIMIT'
    monkeypatch.setattr(ls, 'MAX_SCAN', 100)
    assert run_ssh(monkeypatch, BLOCK)['error_code'] == 'VIEW_SCAN_LIMIT'
