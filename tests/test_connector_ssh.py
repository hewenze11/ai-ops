import json
import os
import sqlite3
import time

import pytest
from fastapi.testclient import TestClient
from ai_ops.app import create_app
from ai_ops import connector_ssh
from test_control import env, submit, claim, finish, ADMIN


def ssh_asset(env, asset_id="ssh-host", secret_ref=None):
    c, h, _, _ = env
    secret_ref = secret_ref or (str(os.path.abspath(__file__)) + ".secret")
    with open(secret_ref, "w") as handle:
        handle.write("not-a-real-key")
    body = {"id": asset_id, "name": "SSH host", "allowed_users": ["reader", "operator"], "notes": "ssh",
            "connection_type": "ssh", "ssh_host": "10.0.0.9", "ssh_port": 22, "ssh_user": "root",
            "ssh_auth_kind": "key", "ssh_secret_ref": secret_ref,
            "ssh_host_key": "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJVEXyRCnfSva5S8OJcOBsqxXneRacM5thAfEH29aexe root@localhost"}
    response = c.post("/api/v1/assets", headers=h, json=body)
    assert response.status_code == 201, response.text
    return response.json()


def test_ssh_asset_requires_endpoint_fields(env):
    c, h, _, _ = env
    body = {"id": "bad", "name": "bad", "allowed_users": ["reader"], "notes": "",
            "connection_type": "ssh"}
    assert c.post("/api/v1/assets", headers=h, json=body).status_code == 422


def test_ssh_asset_metadata_never_exposes_secret_ref(env):
    c, h, _, _ = env
    provisioned = ssh_asset(env)
    assert provisioned["connection_type"] == "ssh" and "agent_token" not in provisioned
    listed = c.get("/api/v1/assets", headers=h).json()
    row = [a for a in listed if a["id"] == "ssh-host"][0]
    assert row["connection_type"] == "ssh"
    assert "ssh_secret_ref" not in json.dumps(listed)
    assert "ssh_host_key" not in json.dumps(listed)
    detail = c.get("/api/v1/assets/ssh-host/connection", headers=h).json()
    assert detail["connection_type"] == "ssh" and detail["ssh_host"] == "10.0.0.9"
    assert "ssh_secret_ref" not in detail
    # The pinned key itself is never handed back to the caller either.
    assert "ssh_host_key\"" not in json.dumps(detail)
    assert detail["ssh_host_key_pinned"] is True


def test_ssh_asset_without_pinned_key_is_rejected(env):
    c, h, _, _ = env
    body = {"id": "nopin", "name": "no pin", "allowed_users": ["reader"], "notes": "",
            "connection_type": "ssh", "ssh_host": "10.0.0.9", "ssh_port": 22, "ssh_user": "root",
            "ssh_auth_kind": "key", "ssh_secret_ref": "/tmp/x.secret"}
    assert c.post("/api/v1/assets", headers=h, json=body).status_code == 422


def test_connect_refuses_without_pinned_host_key():
    # Fail closed: no pinned key means we cannot verify the peer, so refuse.
    with pytest.raises(Exception):
        connector_ssh._connect({"ssh_host": "10.0.0.9", "ssh_port": 22, "ssh_user": "root",
                                "ssh_auth_kind": "password", "ssh_secret_ref": "/nope",
                                "ssh_host_key": None})


def test_load_secret_distinguishes_missing_file(tmp_path):
    with pytest.raises(connector_ssh.paramiko.SSHException) as exc:
        connector_ssh._load_secret(str(tmp_path / "does-not-exist"))
    assert "SECRET_NOT_FOUND" in str(exc.value)
    assert connector_ssh._classify_connect_error(exc.value) == "SECRET_NOT_FOUND"


def test_load_secret_distinguishes_unreadable_file(monkeypatch, tmp_path):
    # An unreadable secret (e.g. wrong ownership) must be a distinct, actionable
    # error, not a phantom network failure. Simulate PermissionError directly so
    # the test is meaningful even when running as root/Administrator.
    secret = tmp_path / "locked"
    secret.write_text("x")
    real_open = open

    def fake_open(path, *args, **kwargs):
        if str(path) == str(secret):
            raise PermissionError(13, "Permission denied")
        return real_open(path, *args, **kwargs)

    monkeypatch.setattr("builtins.open", fake_open)
    with pytest.raises(connector_ssh.paramiko.SSHException) as exc:
        connector_ssh._load_secret(str(secret))
    assert "SECRET_NOT_READABLE" in str(exc.value)
    assert connector_ssh._classify_connect_error(exc.value) == "SECRET_NOT_READABLE"


def test_classify_connect_error_covers_host_key_cases():
    assert connector_ssh._classify_connect_error(Exception("SSH host key is not pinned for this asset")) == "HOST_KEY_NOT_PINNED"
    assert connector_ssh._classify_connect_error(Exception("pinned SSH host key is not a valid public key")) == "HOST_KEY_INVALID"
    assert connector_ssh._classify_connect_error(Exception("boom")) == "CONNECTION_FAILED"


def test_connect_pins_operator_provided_key(monkeypatch, tmp_path):
    # The exact pinned key must be the only host key the client trusts, and the
    # client must reject anything not pinned in advance.
    secret = tmp_path / "pw.secret"
    secret.write_text("hunter2")
    captured = {}

    class Recorder:
        def __init__(self): self.keys = []
        def get_host_keys(self):
            keys = self.keys
            return type("HK", (), {"add": lambda self, host, kind, key: keys.append((host, kind, str(key)))} )()
        def set_missing_host_key_policy(self, policy): captured["policy"] = policy
        def connect(self, **kwargs): captured["kwargs"] = kwargs
        def close(self): pass

    pinned = ("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJVEXyRCnfSva5S8OJcOBsqxXneRacM5thAfEH29aexe root@localhost")
    monkeypatch.setattr(connector_ssh.paramiko, "SSHClient", Recorder)
    client = connector_ssh._connect({"ssh_host": "10.0.0.9", "ssh_port": 22, "ssh_user": "root",
                                     "ssh_auth_kind": "password", "ssh_secret_ref": str(secret),
                                     "ssh_host_key": pinned, "ssh_key_type": "ssh-ed25519"})
    assert client.keys and client.keys[0][0] == "10.0.0.9" and client.keys[0][1] == "ssh-ed25519"
    assert isinstance(captured["policy"], connector_ssh.paramiko.RejectPolicy)
    assert captured["kwargs"]["password"] == "hunter2"
    assert captured["kwargs"]["allow_agent"] is False and captured["kwargs"]["look_for_keys"] is False


class FakeChannel:
    def __init__(self, stdout=b"", stderr=b"", exit_status=0):
        self._out, self._err, self._exit = bytearray(stdout), bytearray(stderr), exit_status
        self.closed = False

    def settimeout(self, _): pass
    def exec_command(self, _): pass
    def recv_ready(self): return bool(self._out)
    def recv(self, n):
        data = bytes(self._out[:n]); del self._out[:n]; return data
    def recv_stderr_ready(self): return bool(self._err)
    def recv_stderr(self, n):
        data = bytes(self._err[:n]); del self._err[:n]; return data
    def exit_status_ready(self): return not self._out and not self._err
    def recv_exit_status(self): return self._exit
    def close(self): self.closed = True


class FakeClient:
    def __init__(self, channel): self._channel = channel
    def get_transport(self):
        channel = self._channel
        return type("T", (), {"open_session": lambda self, timeout=None: channel})()
    def close(self): pass


def test_executor_records_success_and_closes_lease(env, monkeypatch):
    c, h, tokens, path = env
    ssh_asset(env)
    channel = FakeChannel(stdout=b"hello\n", exit_status=0)
    monkeypatch.setattr(connector_ssh, "_connect", lambda info: FakeClient(channel))
    task = submit(env, asset_id="ssh-host")
    executor = connector_ssh.ConnectorExecutor(_transaction_for(path), _audit_for(path))
    claimed = executor.claim("ssh-host")
    assert claimed is not None
    result = executor.run("ssh-host", claimed, None)
    assert result["status"] == "succeeded" and result["stdout"].strip() == "hello"
    stored = c.get("/api/v1/tasks/" + claimed["id"], headers=h).json()
    assert stored["state"] == "succeeded"
    assert stored["lease"]["closed"] is True


def test_executor_reports_unknown_when_connection_drops(env, monkeypatch):
    c, h, _, path = env
    ssh_asset(env)

    class Dying(FakeChannel):
        def exit_status_ready(self):
            self.closed = True
            return False

    monkeypatch.setattr(connector_ssh, "_connect", lambda info: FakeClient(Dying(stdout=b"partial")))
    task = submit(env, asset_id="ssh-host")
    executor = connector_ssh.ConnectorExecutor(_transaction_for(path), _audit_for(path))
    claimed = executor.claim("ssh-host")
    result = executor.run("ssh-host", claimed, None)
    assert result["status"] == "unknown" and result["error_code"] == "CONNECTION_LOST_DURING_EXECUTION"
    assert c.get("/api/v1/tasks/" + claimed["id"], headers=h).json()["state"] == "unknown"


def _transaction_for(path):
    import contextlib

    @contextlib.contextmanager
    def transaction():
        db = sqlite3.connect(path, timeout=15)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA foreign_keys=ON")
        db.execute("BEGIN IMMEDIATE")
        try:
            yield db
            db.commit()
        except BaseException:
            db.rollback()
            raise
        finally:
            db.close()
    return transaction


def _audit_for(path):
    def audit(db, event, entity_id, actor, details):
        db.execute("INSERT INTO audit(event,entity_id,actor,details,created_at) VALUES(?,?,?,?,?)",
                   (event, entity_id, actor, json.dumps(details, ensure_ascii=False), time.time()))
    return audit


def test_builtin_patch_never_becomes_a_remote_command_line(monkeypatch):
    """A file body must not travel as argv: the patch goes over SFTP.

    The regression this guards against is subtle: ``__builtin_patch__`` is not
    an absolute path, so the old code path raised PROGRAM_NOT_ABSOLUTE only by
    luck. If someone later "fixes" that by quoting it into the command line,
    this test fails.
    """
    import hashlib
    from ai_ops import actions, connector_kinds, connector_ssh

    body = b'worker_processes 1;\n'
    step = actions.expand('file.patch', {
        'path': '/etc/nginx/app.conf',
        'base_sha256': hashlib.sha256(body).hexdigest(),
        'edits': [{'old_text': 'worker_processes 1;', 'new_text': 'worker_processes 4;'}]})
    payload = {'asset_id': 'ssh-host', 'run_as': 'root', 'steps': [step],
               'approval': {'payload_sha256': actions.payload_hash([step], 'ssh-host', 'root')}}

    executor = connector_ssh.ConnectorExecutor.__new__(connector_ssh.ConnectorExecutor)
    executor._connection = lambda asset_id: {'host': '127.0.0.1'}
    called = {}

    def fake_builtin(info, step_, run_as=None):
        called['action'] = step_['action']
        return {'status': 'succeeded', 'exit_code': 0, 'stdout': 'patched', 'stderr': '',
                'error_code': None, 'output_truncated': False}

    monkeypatch.setattr(executor, '_run_builtin', fake_builtin)
    monkeypatch.setattr(connector_kinds, 'remote_command',
                        lambda *a, **k: pytest.fail('a builtin must not build a remote command'))
    result = executor._run_change(payload, None)
    assert result['status'] == 'succeeded'
    assert called['action'] == 'file.patch'


def test_builtin_writes_are_named_not_obscure():
    """A builtin either runs over SFTP or fails with a name a reader can act on.

    ``file.write`` used to be refused here outright; it now goes through the
    same preview gate as a patch, so the execution path must at least reach the
    connection instead of claiming the program is unsupported.
    """
    from ai_ops import connector_ssh
    executor = connector_ssh.ConnectorExecutor.__new__(connector_ssh.ConnectorExecutor)
    result = executor._run_builtin(None, {'program': '__builtin_write__', 'params': {}})
    assert result['error_code'] == 'CONNECTION_NOT_CONFIGURED'
    result = executor._run_builtin({'host': 'x'}, {'program': '__builtin_write__', 'params': {}})
    assert result['error_code'] == 'HOST_KEY_NOT_PINNED'
    result = executor._run_builtin({'host': 'x'},
                                   {'program': '__builtin_reboot__', 'params': {}})
    assert result['error_code'].startswith('BUILTIN_NOT_SUPPORTED_OVER_SSH')


def test_a_preview_run_reads_files_and_executes_nothing(monkeypatch):
    """Preview must not run the reload/restart steps of the same change set."""
    import hashlib
    from ai_ops import actions, connector_ssh
    from test_filepatch import FakeSFTP

    body = b'worker_processes 1;\n'
    steps = [actions.expand('service.reload', {'unit': 'nginx'}),
             actions.expand('file.patch', {
                 'path': '/etc/nginx/app.conf',
                 'base_sha256': hashlib.sha256(body).hexdigest(),
                 'edits': [{'old_text': 'worker_processes 1;',
                            'new_text': 'worker_processes 4;'}]})]
    payload = {'asset_id': 'ssh-host', 'run_as': 'root', 'steps': steps, 'preview': True,
               'approval': {'payload_sha256': actions.payload_hash(steps, 'ssh-host', 'root')}}

    class FakeClient:
        def open_sftp(self):
            return FakeSFTP({'/etc/nginx/app.conf': body})

        def close(self):
            pass

    executor = connector_ssh.ConnectorExecutor.__new__(connector_ssh.ConnectorExecutor)
    executor._connection = lambda asset_id: {'host': '127.0.0.1'}
    monkeypatch.setattr(connector_ssh, '_connect', lambda info: FakeClient())
    monkeypatch.setattr(executor, '_execute',
                        lambda *a, **k: pytest.fail('a preview must not execute a step'))

    result = executor._run_change(payload, None)
    assert result['status'] == 'succeeded'
    assert [item['status'] for item in result['change_report']] == ['previewed', 'previewed']
    assert result['previews'][0]['step_index'] == 2
    assert '+worker_processes 4;' in result['previews'][0]['diff']


def test_a_preview_that_cannot_be_computed_is_a_failure_not_a_no_op(monkeypatch):
    import hashlib
    from ai_ops import actions, connector_ssh
    from test_filepatch import FakeSFTP

    body = b'worker_processes 1;\n'
    step = actions.expand('file.patch', {
        'path': '/etc/nginx/app.conf',
        'base_sha256': hashlib.sha256(b'other content\n').hexdigest(),
        'edits': [{'old_text': 'worker_processes 1;', 'new_text': 'worker_processes 4;'}]})
    payload = {'asset_id': 'ssh-host', 'run_as': 'root', 'steps': [step], 'preview': True,
               'approval': {'payload_sha256': actions.payload_hash([step], 'ssh-host', 'root')}}

    class FakeClient:
        def open_sftp(self):
            return FakeSFTP({'/etc/nginx/app.conf': body})

        def close(self):
            pass

    executor = connector_ssh.ConnectorExecutor.__new__(connector_ssh.ConnectorExecutor)
    executor._connection = lambda asset_id: {'host': '127.0.0.1'}
    monkeypatch.setattr(connector_ssh, '_connect', lambda info: FakeClient())
    result = executor._run_change(payload, None)
    assert result['status'] == 'failed'
    assert result['error_code'] == 'PATCH_BASE_MISMATCH'
    assert result['previews'] == []


def test_a_file_step_for_another_account_is_refused_over_sftp(monkeypatch):
    """SFTP writes as the login account, so run_as must be that account.

    Silently writing as root and reporting the run_as account would make the
    approval card, the receipt and the audit all describe a user that never
    touched the file. Over SFTP the bytes can only reach that account through
    ``sudo``, so the change set is stopped before any step when ``sudo -n``
    cannot do it.
    """
    from ai_ops import actions, connector_ssh
    from test_filepatch import FakeSFTP
    step = actions.expand('file.write', {'path': '/etc/nginx/app.conf', 'content': 'x\n',
                                         'base_sha256': None})
    executor = connector_ssh.ConnectorExecutor.__new__(connector_ssh.ConnectorExecutor)
    executor._connection = lambda asset_id: {'ssh_user': 'root', 'host': '127.0.0.1'}
    client = _ProbeClient({'id -u nginx && id -g nginx': (0, '101\n101\n', ''),
                           'sudo -n -u nginx -- /bin/true': (1, '', 'sudo: a password is required')},
                          FakeSFTP({}))
    monkeypatch.setattr(connector_ssh, '_connect', lambda info: client)
    monkeypatch.setattr(executor, '_execute',
                        lambda *a, **k: pytest.fail('a refused change must not execute'))

    for preview in (True, False):
        payload = {'asset_id': 'ssh-host', 'run_as': 'nginx', 'steps': [step],
                   'preview': preview,
                   'approval': {'payload_sha256': actions.payload_hash(
                       [step], 'ssh-host', 'nginx')}}
        result = executor._run_change(payload, None)
        assert result['status'] == 'failed'
        assert result['error_code'] == 'WRITE_IDENTITY_UNAVAILABLE'
        assert result['change_report'][0]['action'] == 'file.write'
    assert client.files_written == []


def test_a_file_step_for_the_login_account_is_not_refused(monkeypatch):
    """The guard must not block the ordinary case: run_as == ssh_user."""
    import hashlib
    from ai_ops import actions, connector_ssh
    from test_filepatch import FakeSFTP

    body = b'worker_processes 1;\n'
    step = actions.expand('file.patch', {
        'path': '/etc/nginx/app.conf', 'base_sha256': hashlib.sha256(body).hexdigest(),
        'edits': [{'old_text': 'worker_processes 1;', 'new_text': 'worker_processes 4;'}]})
    payload = {'asset_id': 'ssh-host', 'run_as': 'root', 'steps': [step], 'preview': True,
               'approval': {'payload_sha256': actions.payload_hash([step], 'ssh-host', 'root')}}

    class FakeClient:
        def open_sftp(self):
            return FakeSFTP({'/etc/nginx/app.conf': body})

        def close(self):
            pass

    executor = connector_ssh.ConnectorExecutor.__new__(connector_ssh.ConnectorExecutor)
    executor._connection = lambda asset_id: {'ssh_user': 'root', 'host': '127.0.0.1'}
    monkeypatch.setattr(connector_ssh, '_connect', lambda info: FakeClient())
    result = executor._run_change(payload, None)
    assert result['status'] == 'succeeded'
    assert result['previews'][0]['step_index'] == 1


# --- run_as over SSH: the rename is the only step that switches account ------

import io
import shlex


class _ProbeChannel:
    """Answers the two probes and performs the ``sudo ... mv`` on the fake SFTP."""

    def __init__(self, sftp, answers):
        self.sftp, self.answers = sftp, answers
        self._out = self._err = b''
        self._code = 127

    def settimeout(self, value):
        pass

    def exec_command(self, command):
        self.command = command
        parts = shlex.split(command)
        self._pending = None
        if parts[:5] == ['sudo', '-n', '-u', 'nginx', '--']:
            tool, args = parts[5], parts[6:]
            if tool.endswith('/tee'):
                # The bytes arrive on stdin; the file is created by nginx.
                self._pending = args[-1]
                self._out, self._err, self._code = b'', b'', 0
                return
            if tool.endswith('/chmod'):
                self.sftp.chmod(args[2], int(args[0], 8))
                self._out, self._err, self._code = b'', b'', 0
                return
            if tool.endswith('/mv'):
                self.sftp.posix_rename(args[2], args[3])
                self._out, self._err, self._code = b'', b'', 0
                return
        code, out, err = self.answers.get(command, (127, '', 'unexpected command'))
        self._out, self._err, self._code = out.encode(), err.encode(), code

    def sendall(self, data):
        if self._pending:
            from test_filepatch import stat_result
            self.sftp.files[self._pending] = data
            self.sftp.attrs[self._pending] = stat_result(0o100644, 101, 101)
            self._pending = None

    def shutdown_write(self):
        pass

    def makefile(self, mode='rb'):
        return io.BytesIO(self._out)

    def makefile_stderr(self, mode='rb'):
        return io.BytesIO(self._err)

    def recv_exit_status(self):
        return self._code

    def close(self):
        pass


class _ProbeTransport:
    def __init__(self, sftp, answers):
        self.sftp, self.answers = sftp, answers

    def open_session(self, timeout=None):
        return _ProbeChannel(self.sftp, self.answers)


class _ProbeClient:
    def __init__(self, answers, sftp):
        self.sftp, self.answers = sftp, answers
        self.files_written = []

    def get_transport(self):
        return _ProbeTransport(self.sftp, self.answers)

    def open_sftp(self):
        return self.sftp

    def close(self):
        pass


PROBES = {'id -u nginx && id -g nginx': (0, '101\n101\n', ''),
          'sudo -n -u nginx -- /bin/true': (0, '', '')}


def test_a_file_step_for_another_account_is_published_by_that_account(monkeypatch):
    """run_as != ssh_user: bytes over SFTP, rename through sudo, owner = run_as.

    The approval named an account, so the file must come out owned by it and
    only that account may put it in the directory. If SFTP alone did the rename
    the result would be a root-owned file reported as nginx's.
    """
    import hashlib
    import stat as stat_module
    from ai_ops import actions, connector_ssh
    from test_filepatch import FakeSFTP, stat_result

    body = b'worker_processes 1;\n'
    path = '/etc/nginx/app.conf'
    sftp = FakeSFTP({path: body},
                    {path: stat_result(stat_module.S_IFREG | 0o640, 101, 101)})
    client = _ProbeClient(PROBES, sftp)
    monkeypatch.setattr(connector_ssh, '_connect', lambda info: client)
    step = actions.expand('file.patch', {
        'path': path, 'base_sha256': hashlib.sha256(body).hexdigest(),
        'edits': [{'old_text': 'worker_processes 1;', 'new_text': 'worker_processes 4;'}]})
    payload = {'asset_id': 'ssh-host', 'run_as': 'nginx', 'steps': [step],
               'approval': {'payload_sha256': actions.payload_hash([step], 'ssh-host', 'nginx')}}
    executor = connector_ssh.ConnectorExecutor.__new__(connector_ssh.ConnectorExecutor)
    executor._connection = lambda asset_id: {'ssh_user': 'root', 'host': '127.0.0.1'}

    result = executor._run_change(dict(payload, preview=True), None)
    assert result['status'] == 'succeeded', result
    assert '+worker_processes 4;' in result['previews'][0]['diff']
    assert sftp.files[path] == body  # a preview writes nothing

    result = executor._run_change(payload, None)
    assert result['status'] == 'succeeded', result
    assert sftp.files[path] == b'worker_processes 4;\n'
    assert (sftp.attrs[path].st_uid, sftp.attrs[path].st_gid) == (101, 101)
    assert stat_module.S_IMODE(sftp.attrs[path].st_mode) == 0o640
    assert [name for name in sftp.files if name.endswith('.tmp')] == []
