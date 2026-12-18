"""SSH Connector: execute tasks on assets that are reached directly over SSH.

An asset chooses exactly one connection type at registration (agent or ssh).
For ssh assets the server itself connects and runs the command; there is no
agent on the target. This module keeps the connection metadata out of the
assets row and the secret out of every response, audit record and log.
"""
import base64
import hashlib
import io
import json
import os
import shlex
import threading
import time
import uuid
from typing import Literal

import paramiko
from fastapi import Depends, HTTPException
from pydantic import BaseModel, ConfigDict, Field, SecretStr, model_validator

PROTOCOL = "1.1"
CHUNK = 65536
ARCHIVE_LIMIT = 64 * 1024 * 1024
CONNECT_TIMEOUT = 15
LEASE_SECONDS = 300

# Builtins that can be previewed over SFTP: the connector reads the real file
# and returns a diff instead of writing. Everything else in a change set is
# reported as previewed without running.
PREVIEWABLE_BUILTINS = frozenset({'__builtin_patch__', '__builtin_restore__',
                                 '__builtin_write__', '__builtin_append__'})


def _preview_call(program, sftp, params, identity=None):
    from . import filepatch
    return {'__builtin_patch__': filepatch.preview,
            '__builtin_restore__': filepatch.preview_restore,
            '__builtin_write__': filepatch.preview_write,
            '__builtin_append__': filepatch.preview_append}[program](sftp, params, identity)


def _apply_call(program, sftp, params, identity=None):
    from . import filepatch
    return {'__builtin_patch__': filepatch.apply,
            '__builtin_restore__': filepatch.apply_restore,
            '__builtin_write__': filepatch.apply_write,
            '__builtin_append__': filepatch.apply_append}[program](sftp, params, identity)


def _short_run(client, command, timeout=20, data=None):
    """Run one short command as the login account: (exit_code, out, err).

    Used only for looking up an account's ids and checking that ``sudo -n`` can
    take the rename; nothing here is part of a change set. ``data``, when given,
    is fed to the command's stdin — that is how the bytes reach a ``tee``
    running as the approved account without ever being written under ours.
    """
    channel = client.get_transport().open_session(timeout=CONNECT_TIMEOUT)
    channel.settimeout(timeout)
    try:
        channel.exec_command(command)
        if data is not None:
            channel.sendall(data)
        try:
            channel.shutdown_write()
        except Exception:
            pass
        out = channel.makefile('rb').read()
        err = channel.makefile_stderr('rb').read()
        code = channel.recv_exit_status()
    finally:
        try:
            channel.close()
        except Exception:
            pass
    return code, out.decode('utf-8', 'replace'), err.decode('utf-8', 'replace')


def _identity(client, info, run_as):
    """Build the write identity for a file step.

    Raises ``PatchRejected`` (from filepatch) when the approved account cannot
    be looked up at all; whether ``sudo -n`` may publish is checked by the
    caller before anything runs.
    """
    from . import filepatch
    login = (info or {}).get('ssh_user')
    if not run_as or not login or run_as == login:
        return filepatch.Identity(login)
    code, out, _ = _short_run(client, 'id -u %s && id -g %s' % (
        shlex.quote(run_as), shlex.quote(run_as)))
    fields = out.split()
    if code != 0 or len(fields) != 2 or not all(field.isdigit() for field in fields):
        raise filepatch.PatchRejected('WRITE_IDENTITY_UNAVAILABLE')
    return filepatch.Identity(login, run_as, uid=int(fields[0]), gid=int(fields[1]),
                              run=lambda command, data=None: _short_run(client, command, data=data))


def _apply_call(program, sftp, params, identity=None):
    from . import filepatch
    return {'__builtin_patch__': filepatch.apply,
            '__builtin_restore__': filepatch.apply_restore,
            '__builtin_write__': filepatch.apply_write,
            '__builtin_append__': filepatch.apply_append}[program](sftp, params, identity)

SCHEMA = """
CREATE TABLE IF NOT EXISTS asset_connections(
 asset_id TEXT PRIMARY KEY REFERENCES assets(id),
 connection_type TEXT NOT NULL DEFAULT 'agent',
 ssh_host TEXT, ssh_port INTEGER NOT NULL DEFAULT 22, ssh_user TEXT,
 ssh_auth_kind TEXT, ssh_secret_ref TEXT, ssh_host_key TEXT);
"""


def migrate(db):
    columns = {r[1] for r in db.execute('PRAGMA table_info(assets)')}
    # Older databases only ever had agent assets; the row default covers them.
    if 'connection_type' not in columns:
        db.execute("ALTER TABLE assets ADD COLUMN connection_type TEXT NOT NULL DEFAULT 'agent'")
    conn_cols = {r[1] for r in db.execute('PRAGMA table_info(asset_connections)')}
    if 'ssh_host_key' not in conn_cols:
        db.execute("ALTER TABLE asset_connections ADD COLUMN ssh_host_key TEXT")


def save_connection(db, asset):
    db.execute(
        "INSERT INTO asset_connections(asset_id,connection_type,ssh_host,ssh_port,ssh_user,ssh_auth_kind,ssh_secret_ref,ssh_host_key) "
        "VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(asset_id) DO UPDATE SET connection_type=excluded.connection_type,"
        "ssh_host=excluded.ssh_host,ssh_port=excluded.ssh_port,ssh_user=excluded.ssh_user,"
        "ssh_auth_kind=excluded.ssh_auth_kind,ssh_secret_ref=excluded.ssh_secret_ref,ssh_host_key=excluded.ssh_host_key",
        (asset.id, asset.connection_type, asset.ssh_host, asset.ssh_port, asset.ssh_user,
         asset.ssh_auth_kind, asset.ssh_secret_ref, asset.ssh_host_key))
    db.execute("UPDATE assets SET connection_type=? WHERE id=?", (asset.connection_type, asset.id))
    sync_login_credential(db, asset.id)


def sync_login_credential(db, asset_id):
    """Index the real connector credential without exposing its value or path."""
    from .credential_handles import register
    row = db.execute('SELECT * FROM asset_connections WHERE asset_id=?', (asset_id,)).fetchone()
    if row is None or row['connection_type'] != 'ssh' or not row['ssh_secret_ref']:
        return
    source = 'ssh://%s@%s:%s' % (row['ssh_user'], row['ssh_host'], row['ssh_port'])
    handle_id = 'connector-login'
    register(db, asset_id, [{'id': handle_id, 'name': 'SSH 登录凭证',
                            'note': '由连接器保存，仅用于该机器的 SSH 登录；不向模型返回密钥。',
                            'source': source, 'kind': 'connector'}], actor='admin')
    # The source is connection metadata, not a user annotation. Repointing the
    # connector must not leave the credential inventory describing the old host.
    db.execute('UPDATE credential_handles SET source=?,dismissed=0,dismissed_reason=NULL '
               'WHERE asset_id=? AND id=?', (source, asset_id, handle_id))


def connection_view(db, asset_id):
    row = db.execute("SELECT * FROM asset_connections WHERE asset_id=?", (asset_id,)).fetchone()
    if row is None:
        legacy = db.execute("SELECT connection_type FROM assets WHERE id=?", (asset_id,)).fetchone()
        return {"connection_type": (legacy["connection_type"] if legacy else "agent")}
    return {"connection_type": row["connection_type"], "ssh_host": row["ssh_host"],
            "ssh_port": row["ssh_port"], "ssh_user": row["ssh_user"], "ssh_auth_kind": row["ssh_auth_kind"],
            "ssh_host_key_pinned": bool(row["ssh_host_key"])}


def _load_secret(secret_ref):
    """Read the SSH secret from a server-side file. Never return it upward.

    The file AND every parent directory must be traversable by the service user
    (uid 10001); otherwise this raises PermissionError, which we surface as a
    distinct error code so operators do not chase a phantom network problem.
    """
    try:
        with open(secret_ref, "rb") as handle:
            data = handle.read()
        from pathlib import Path
        import re
        from .connector_secrets import MAGIC, decrypt_file, InvalidToken
        if data.startswith(MAGIC) or re.fullmatch(r'[0-9a-f]{32}\.enc', Path(secret_ref).name):
            try:
                return decrypt_file(secret_ref, data)
            except (OSError, ValueError, InvalidToken):
                raise paramiko.SSHException(
                    'SECRET_DECRYPT_FAILED: managed SSH credential or master key is unavailable or invalid') from None
        return data
    except PermissionError as error:
        raise paramiko.SSHException(
            "SECRET_NOT_READABLE: %s is not readable by the service user; "
            "the file and all its parent directories must be readable/traversable "
            "(e.g. dir 755, file 600 owned by the container user 10001)" % secret_ref) from error
    except FileNotFoundError as error:
        raise paramiko.SSHException(
            "SECRET_NOT_FOUND: %s does not exist; check ssh_secret_ref and the "
            "connector mount" % secret_ref) from error


def _shell_quote(value):
    return "'" + value.replace("'", "'\\''") + "'"


def _load_pinned_key(host, line):
    """Parse an OpenSSH public-key line into a Key so we can pin it.

    paramiko dropped ``PKey.from_openssh_public_key`` in 5.x, so we round-trip
    through ``HostKeys`` (known_hosts format), which is stable across majors.
    """
    import tempfile
    text = '%s %s\n' % (host, line.strip())
    handle, path = tempfile.mkstemp(prefix='aiops-hk-')
    try:
        os.write(handle, text.encode())
        os.close(handle)
        keys = paramiko.HostKeys(path)
        entry = keys.lookup(host)
        if entry is None:
            raise paramiko.SSHException('pinned SSH host key is not a valid public key')
        for key_type, key in entry.items():
            return key_type, key
        raise paramiko.SSHException('pinned SSH host key is not a valid public key')
    finally:
        try:
            os.unlink(path)
        except OSError:
            pass


def _classify_connect_error(error):
    """Map a connect-time failure to an operator-actionable error code."""
    text = str(error)
    if text.startswith('SECRET_NOT_READABLE'):
        return 'SECRET_NOT_READABLE'
    if text.startswith('SECRET_NOT_FOUND'):
        return 'SECRET_NOT_FOUND'
    if text.startswith('SECRET_DECRYPT_FAILED'):
        return 'SECRET_DECRYPT_FAILED'
    if 'SSH host key is not pinned' in text:
        return 'HOST_KEY_NOT_PINNED'
    if 'pinned SSH host key is not a valid public key' in text:
        return 'HOST_KEY_INVALID'
    return 'CONNECTION_FAILED'


def _connect(info):
    if not info.get('ssh_host_key'):
        # Fail closed: without a pinned host key we would be trusting whatever
        # answers, which is exactly the man-in-the-middle we refuse to accept.
        raise paramiko.SSHException('SSH host key is not pinned for this asset')
    secret = _load_secret(info['ssh_secret_ref'])
    key_type, pinned = _load_pinned_key(info['ssh_host'], info['ssh_host_key'])
    client = paramiko.SSHClient()
    # Pin the operator-provided public key and reject anything else.
    client.get_host_keys().add(info['ssh_host'], key_type, pinned)
    client.set_missing_host_key_policy(paramiko.RejectPolicy())
    kwargs = {'hostname': info['ssh_host'], 'port': info['ssh_port'], 'username': info['ssh_user'],
              'timeout': CONNECT_TIMEOUT, 'banner_timeout': CONNECT_TIMEOUT,
              'auth_timeout': CONNECT_TIMEOUT, 'allow_agent': False, 'look_for_keys': False}
    if info['ssh_auth_kind'] == 'key':
        kwargs['pkey'] = paramiko.Ed25519Key.from_private_key(io.StringIO(secret.decode()))
    else:
        kwargs['password'] = secret.decode()
    client.connect(**kwargs)
    return client


class Strict(BaseModel):
    model_config = ConfigDict(extra='forbid')


class ConnectionUpdate(Strict):
    ssh_host: str | None = Field(default=None, max_length=255)
    ssh_port: int | None = Field(default=None, ge=1, le=65535)
    ssh_user: str | None = Field(default=None, max_length=64)
    ssh_auth_kind: str | None = Field(default=None, pattern='^(key|password)$')
    ssh_secret_ref: str | None = Field(default=None, max_length=512)
    ssh_secret: SecretStr | None = Field(default=None, min_length=1, max_length=65536)
    ssh_host_key: str | None = Field(default=None, max_length=2000)

    @model_validator(mode='after')
    def one_credential_source(self):
        if self.ssh_secret is not None and self.ssh_secret_ref:
            raise ValueError('Provide either a secret or an existing file reference, not both')
        return self


def install_connector(app, transaction, audit, admin):
    @app.get('/api/v1/assets/{asset_id}/connection', dependencies=[Depends(admin)])
    def get_connection(asset_id: str):
        with transaction() as db:
            if not db.execute('SELECT 1 FROM assets WHERE id=?', (asset_id,)).fetchone():
                raise HTTPException(404, 'Asset not found')
            # Never include ssh_secret_ref here.
            return connection_view(db, asset_id)

    @app.put('/api/v1/assets/{asset_id}/connection', dependencies=[Depends(admin)])
    def update_connection(asset_id: str, body: ConnectionUpdate):
        from .app import Asset
        with app.state.connector_secrets.mutation(body) as prepared, transaction() as db:
            asset = db.execute('SELECT * FROM assets WHERE id=?', (asset_id,)).fetchone()
            if not asset:
                raise HTTPException(404, 'Asset not found')
            if asset['connection_type'] != 'ssh':
                raise HTTPException(409, 'Only SSH connection settings can be edited; Agent uses token pairing')
            if db.execute("SELECT 1 FROM tasks WHERE asset_id=? AND state IN ('claimed','unknown')", (asset_id,)).fetchone():
                raise HTTPException(409, 'An active/unknown execution prevents connection changes')
            before = db.execute('SELECT * FROM asset_connections WHERE asset_id=?', (asset_id,)).fetchone()
            values = dict(before) if before else {}
            for key, value in prepared.model_dump(exclude_unset=True, exclude={'ssh_secret'}).items():
                if value not in (None, ''):
                    values[key] = value
            try:
                updated = Asset(id=asset_id, name=asset['name'], allowed_users=json.loads(asset['allowed_users']), connection_type='ssh',
                                **{key: value for key, value in values.items() if key.startswith('ssh_')})
            except ValueError:
                raise HTTPException(422, 'SSH host/user/auth/secret file reference/pinned host key are required')
            save_connection(db, updated)
            audit(db, 'asset.connection_updated', asset_id, 'admin', {'connection_type': 'ssh'})
            return connection_view(db, asset_id)

    @app.post('/api/v1/assets/{asset_id}/ssh/check', dependencies=[Depends(admin)])
    def check_ssh(asset_id: str):
        with transaction() as db:
            row = db.execute('SELECT * FROM asset_connections WHERE asset_id=?', (asset_id,)).fetchone()
            if row is None or row['connection_type'] != 'ssh':
                raise HTTPException(409, 'Asset is not an SSH connector')
            info = dict(row)
        try:
            client = _connect(info)
            transport = client.get_transport()
            reachable = transport is not None and transport.is_active()
            client.close()
        except Exception as error:
            with transaction() as db:
                audit(db, 'ssh.check_failed', asset_id, 'admin', {'error_type': type(error).__name__})
            return {'reachable': False, 'error_type': type(error).__name__, 'error': str(error)[:300]}
        with transaction() as db:
            audit(db, 'ssh.checked', asset_id, 'admin', {'reachable': True})
        return {'reachable': True}


def _discover(result, kind, payload):
    """Turn secret-shaped output into handles, before masking destroys the value.

    A handle is ``sha256(asset_id + value)`` truncated: it must be stable so the
    same secret found twice is one entry, and it must not be reversible, because
    the id travels into the console, the audit trail and the model's context.

    Scoping the hash by asset is deliberate: a handle is only meaningful on the
    host that reported it (§46.3), so the same value on two hosts produces two
    handles rather than one shared entry that would look like a cross-host
    licence.
    """
    import hashlib
    from .baseline import apply as baseline_apply
    if 'stream_view' in result:
        # A projected, already masked line is not discovery evidence.
        return []
    if kind != 'readonly':
        # A shell task's output is not a file read whose path we can cite, so a
        # handle from it would have no evidence trail. Refusing here keeps the
        # rule in one place instead of relying on every caller.
        return []
    asset_id = str(payload.get('asset_id') or '')
    source = next((a for a in (payload.get('args') or []) if isinstance(a, str)
                   and a.startswith('/')), '')
    found: dict[str, dict] = {}
    for field in ('stdout', 'stderr'):
        text = result.get(field) or ''
        if not text:
            continue
        _masked, rule_ids = baseline_apply(text)
        if not rule_ids:
            continue
        for rule_id in rule_ids:
            digest = hashlib.sha256(('%s\x00%s\x00%s' % (asset_id, rule_id, text[:4096])).encode()).hexdigest()
            handle_id = 'cred-' + digest[:32]
            found.setdefault(handle_id, {
                'id': handle_id,
                'name': '%s @ %s' % (rule_id, source or 'output'),
                'note': 'Discovered in connector output; value not stored on the control plane.',
                'source': source,
                # 'pattern' keeps the console's existing false-positive veto
                # working: an operator can dismiss a git sha that looked like a
                # token without disabling discovery.
                'kind': 'pattern',
            })
    return list(found.values())


class ConnectorExecutor:
    """Executes queued tasks for ssh assets, mirroring the agent result contract."""

    def __init__(self, transaction, audit):
        self.transaction = transaction
        self.audit = audit

    def targets(self):
        with self.transaction() as db:
            return [r['id'] for r in db.execute(
                "SELECT id FROM assets WHERE connection_type='ssh' ORDER BY id")]

    def claim(self, asset_id):
        """Take the head-of-role queued task for an ssh asset, opening a lease."""
        from .leases import open_lease
        with self.transaction() as db:
            row = db.execute("""SELECT t.* FROM tasks t JOIN role_turns rt ON rt.id=t.turn_id
                WHERE t.state='queued' AND t.asset_id=? AND rt.state='waiting_tool'
                AND NOT EXISTS (SELECT 1 FROM role_turns p WHERE p.role_id=rt.role_id AND p.seq<rt.seq
                  AND p.state NOT IN ('completed','failed','cancelled'))
                AND NOT EXISTS (SELECT 1 FROM tasks prior WHERE prior.turn_id=t.turn_id AND prior.seq<t.seq
                  AND prior.state IN ('queued','awaiting_approval','claimed','unknown'))
                ORDER BY rt.seq,t.seq LIMIT 1""", (asset_id,)).fetchone()
            from .authority import claim_allowed
            if row is None or not claim_allowed(db, row):
                return None
            claim_id = 'connector-' + uuid.uuid4().hex
            db.execute("UPDATE tasks SET state='claimed',claim_id=?,claimed_protocol=?,lease_seconds=?,claim_count=claim_count+1,updated_at=? WHERE id=?",
                       (claim_id, PROTOCOL, LEASE_SECONDS, time.time(), row['id']))
            open_lease(db, row['id'], asset_id, claim_id)
            self.audit(db, 'task.claimed', row['id'], 'connector:' + asset_id, {'claim_id': claim_id})
            return {'id': row['id'], 'claim_id': claim_id, 'payload': json.loads(row['payload'])}

    def _connection(self, asset_id):
        with self.transaction() as db:
            row = db.execute('SELECT * FROM asset_connections WHERE asset_id=?', (asset_id,)).fetchone()
            return dict(row) if row else None

    def run(self, asset_id, task, cancel_event):
        """Execute one claimed task and record its result. Returns the result dict."""
        from .leases import close_lease
        payload = task['payload']
        kind = payload.get('kind') or 'shell'
        if kind == 'readonly':
            result = self._run_readonly(payload, cancel_event)
        elif kind == 'change':
            result = self._run_change(payload, cancel_event)
        elif kind == 'shell':
            # Legacy shell path: this one does need the connection up front.
            info = self._connection(asset_id)
            result = self._execute(info, payload['run_as'], payload['command'],
                                   payload.get('timeout_seconds', 60), cancel_event)
        else:
            # Unknown kinds are a protocol mismatch, not a reason to guess. An
            # older control plane should never send one; if it does, refusing is
            # the only behaviour that cannot execute something unexpected.
            result = {'claim_id': None, 'exit_code': None, 'stdout': '', 'stderr': '',
                      'error_code': 'KIND_UNKNOWN:' + str(kind)[:32],
                      'output_truncated': False, 'status': 'failed'}
        # Discovery happens BEFORE masking, because masking destroys the value
        # (§42): once the line reads [REDACTED] there is nothing left to key a
        # handle on. The connector path holds no local credential store, so the
        # control plane is the only place these can be inventoried -- which is
        # also why it must never store the value itself.
        credentials_found = _discover(result, kind, payload) if kind == 'readonly' else []
        # Scrub inline output before it becomes durable or model-visible. The raw
        # archive streamed during execution remains byte-exact operator evidence.
        from . import scrubbing
        result = scrubbing.redact_result(result)
        if credentials_found:
            result['credentials'] = credentials_found
        with self.transaction() as db:
            close_lease(db, task['id'])
            # A preview parks the task for a human instead of completing it. The
            # model is still waiting, so nothing here may resume its turn.
            from . import previews as preview_store
            if payload.get('preview'):
                if result.get('previews'):
                    try:
                        if preview_store.absorb(db, task['id'], payload, result,
                                                audit=self.audit, actor='connector:' + asset_id):
                            return result
                    except preview_store.PreviewMismatch:
                        pass
                # A preview was required and none arrived usable: never fall
                # through to "succeeded", which would tell the model a file was
                # changed without a human ever seeing a diff.
                if result.get('status') == 'succeeded':
                    result = {**result, 'status': 'failed', 'exit_code': None,
                              'error_code': 'PREVIEW_INVALID', 'previews': []}
            db.execute("UPDATE tasks SET state=?,result=?,updated_at=? WHERE id=?",
                       (result['status'], json.dumps(result), time.time(), task['id']))
            parent = db.execute("SELECT * FROM role_turns WHERE id=(SELECT turn_id FROM tasks WHERE id=?)", (task['id'],)).fetchone()
            from .turns import set_turn_state
            if result['status'] == 'unknown':
                set_turn_state(db, parent['id'], 'blocked_unknown', 'EXECUTION_UNKNOWN')
            elif result['status'] == 'cancelled' or payload.get('_cancel'):
                set_turn_state(db, parent['id'], 'cancelled')
            elif parent['source'] == 'command':
                set_turn_state(db, parent['id'], 'completed' if result['status'] == 'succeeded' else 'failed')
            self.audit(db, 'task.result', task['id'], 'connector:' + asset_id, result)
            # Handles only; the values were consumed above and are never stored.
            if credentials_found:
                from .credential_handles import register as register_handles
                fresh = register_handles(db, asset_id, credentials_found, actor='connector:' + asset_id)
                if fresh:
                    self.audit(db, 'credential.discovered', asset_id,
                               'connector:' + asset_id,
                               {'credential_ids': fresh, 'count': len(fresh)})
        return result

    def _run_readonly(self, payload, cancel_event):
        """Readonly task over SSH: re-derive argv from params, never a shell.

        Reads run as the SSH login account (no sudo): elevating a read is
        exactly the escalation this channel forbids.
        """
        from . import connector_kinds
        base = {'claim_id': None, 'exit_code': None, 'stdout': '', 'stderr': '',
                'error_code': None, 'output_truncated': False, 'status': 'failed'}
        try:
            program, argv = connector_kinds.readonly_command(payload)
            remote = connector_kinds.remote_command(program, argv, run_as=None)
        except connector_kinds.KindRejected as error:
            base['error_code'] = 'READONLY_REJECTED:' + str(error)[:80]
            return base
        # Validate first, connect second: an invalid task must not even cause a
        # connection attempt.
        info = self._connection(payload.get('asset_id'))
        from .log_stream import for_payload
        scan = for_payload(payload)
        result = self._execute(info, None, None, payload.get('timeout_seconds', 60),
                               cancel_event, remote=remote, **({'scan': scan} if scan else {}))
        return result

    def _run_change(self, payload, cancel_event):
        """Change set over SSH: re-expand each step and re-check the hash.

        Fail-closed on every disagreement. Steps run in order and the first
        failure stops the rest, matching the Agent's semantics: a change set is
        atomic in intent, so the operator must be told which step actually ran.
        """
        from . import connector_kinds
        base = {'claim_id': None, 'exit_code': None, 'stdout': '', 'stderr': '',
                'error_code': None, 'output_truncated': False, 'status': 'failed'}
        try:
            resolved = connector_kinds.change_commands(payload)
        except connector_kinds.KindRejected as error:
            base['error_code'] = 'ACTION_REJECTED:' + str(error)[:80]
            return base
        info = self._connection(payload.get('asset_id'))
        run_as = payload.get('run_as')
        stopped = self._identity_refusal(resolved, payload)
        if stopped is not None:
            return stopped
        if payload.get('preview'):
            return self._run_change_preview(info, resolved, payload)
        out, err, codes = [], [], []
        exit_code, status = 0, 'succeeded'
        for index, (step, program, argv) in enumerate(resolved):
            if cancel_event is not None and cancel_event.is_set():
                status, exit_code = 'cancelled', None
                out.append('[step %d %s] cancelled before execution' % (index + 1, step.get('action')))
                break
            if str(program).startswith('__builtin_'):
                # File content never travels as a command line: the patch is
                # applied over SFTP, where there is no quoting layer to get
                # wrong. See filepatch.py for the rules it re-checks.
                result = self._run_builtin(info, step, run_as)
            else:
                remote = connector_kinds.remote_command(program, argv, run_as=run_as)
                result = self._execute(info, run_as, None, step.get('timeout_seconds', 120),
                                       cancel_event, remote=remote)
            out.append('[step %d %s] %s' % (index + 1, step.get('action'),
                                            result.get('stdout') or ''))
            if result.get('stderr'):
                err.append(result['stderr'])
            if result.get('status') != 'succeeded':
                exit_code = result.get('exit_code')
                status = result.get('status')
                codes.append('%s: %s' % (step.get('action'), result.get('error_code')))
                remaining = len(resolved) - index - 1
                if remaining:
                    # Never continue after a failure: later steps may assume
                    # the earlier one succeeded, and "some of it ran" reported
                    # as success is the worst outcome for an operator.
                    out.append('[%d later step(s) skipped after failure]' % remaining)
                break
        base.update({'status': status, 'exit_code': exit_code,
                     'stdout': '\n'.join(out)[:65536], 'stderr': '\n'.join(err)[:65536],
                     'error_code': '; '.join(codes)[:300] or None})
        return base

    def _run_change_preview(self, info, resolved, payload):
        """Read the file(s) and return diffs; write nothing.

        Only file steps are examined. The rest of the change set is reported as
        ``previewed`` without running: a reload or restart must not execute
        before the edit it depends on has been approved.
        """
        from . import filepatch
        result = {'claim_id': None, 'exit_code': 0, 'stdout': '', 'stderr': '',
                  'error_code': None, 'output_truncated': False, 'status': 'succeeded',
                  'previews': [], 'change_report': []}
        if info is None:
            result.update({'status': 'failed', 'exit_code': None, 'error_code': 'CONNECTION_NOT_CONFIGURED'})
            return result
        try:
            client = _connect(info)
        except Exception as error:
            result.update({'status': 'failed', 'exit_code': None,
                           'error_code': _classify_connect_error(error),
                           'stderr': str(error)[:300] or type(error).__name__})
            return result
        sftp = None
        try:
            sftp = client.open_sftp()
            identity = _identity(client, info, payload.get('run_as'))
            for index, (step, program, argv) in enumerate(resolved, 1):
                if program not in PREVIEWABLE_BUILTINS:
                    result['change_report'].append({'step': index, 'action': step.get('action'),
                                                    'status': 'previewed', 'exit_code': None,
                                                    'output': 'not executed during preview'})
                    continue
                try:
                    params = step.get('params') or {}
                    preview = _preview_call(program, sftp, params, identity)
                except filepatch.PatchRejected as error:
                    # The patch cannot be applied as proposed (file moved on,
                    # context missing or ambiguous). Return the reason to the
                    # model instead of asking a human to approve something that
                    # will fail.
                    result.update({'status': 'failed', 'exit_code': None,
                                   'error_code': error.code,
                                   'stderr': 'preview of step %d refused' % index})
                    result['change_report'].append({'step': index, 'action': step.get('action'),
                                                    'status': 'failed', 'exit_code': None,
                                                    'output': error.code})
                    return result
                preview['step_index'] = index
                result['previews'].append(preview)
                result['change_report'].append({'step': index, 'action': step.get('action'),
                                                'status': 'previewed', 'exit_code': None,
                                                'output': 'diff +%d -%d' % (preview['added'],
                                                                           preview['removed'])})
            result['stdout'] = '\n'.join('[%d] %s %s' % (item['step'], item['action'], item['output'])
                                         for item in result['change_report'])
            return result
        except Exception as error:
            result.update({'status': 'failed', 'exit_code': None,
                           'error_code': 'PATCH_SFTP_ERROR', 'stderr': type(error).__name__})
            return result
        finally:
            for handle in (sftp, client):
                try:
                    handle.close()
                except Exception:
                    pass

    def _identity_refusal(self, resolved, payload):
        """Fail a change set before any step runs when run_as cannot be honoured.

        When the login account is not ``run_as``, every byte and every step of
        the write runs as ``run_as`` through ``sudo -n`` (the login account
        only supplies stdin). Before anything runs, check that the account
        exists and that ``sudo -n`` works at all: discovering that after the
        first step already ran would report "some of it happened".
        """
        run_as = payload.get('run_as')
        info = self._connection(payload.get('asset_id'))
        login = (info or {}).get('ssh_user')
        if not run_as or not login or run_as == login:
            return None
        if not any(str(program).startswith('__builtin_') for _, program, _ in resolved):
            # Only commands: those already run as run_as through ``_execute``.
            return None
        try:
            client = _connect(info)
        except Exception as error:
            return {'claim_id': None, 'exit_code': None, 'stdout': '', 'stderr': '',
                    'error_code': _classify_connect_error(error),
                    'output_truncated': False, 'status': 'failed', 'previews': [],
                    'change_report': []}
        try:
            try:
                _identity(client, info, run_as)
                code, _, _ = _short_run(client, 'sudo -n -u %s -- /bin/true' % shlex.quote(run_as))
            except Exception:
                code = None
            if code != 0:
                return {'claim_id': None, 'exit_code': None, 'stdout': '', 'stderr': '',
                        'error_code': 'WRITE_IDENTITY_UNAVAILABLE',
                        'output_truncated': False, 'status': 'failed', 'previews': [],
                        'change_report': [{'step': index, 'action': step.get('action'),
                                           'status': 'failed', 'exit_code': None,
                                           'output': 'WRITE_IDENTITY_UNAVAILABLE'}
                                          for index, (step, _, _) in enumerate(resolved, 1)
                                          if str(step.get('program', '')).startswith('__builtin_')]}
            return None
        finally:
            try:
                client.close()
            except Exception:
                pass

    def _run_builtin(self, info, step, run_as=None):
        """Run a builtin file action over SFTP.

        The bytes are written by the login account; the rename that publishes
        them is handed to ``run_as`` when it differs (see ``filepatch.Identity``).
        If that cannot happen the step fails instead of leaving a root-owned file
        reported as somebody else's.
        """
        from . import filepatch
        result = {'claim_id': None, 'exit_code': None, 'stdout': '', 'stderr': '',
                  'error_code': None, 'output_truncated': False, 'status': 'failed'}
        if info is None:
            result['error_code'] = 'CONNECTION_NOT_CONFIGURED'
            return result
        if step.get('program') not in PREVIEWABLE_BUILTINS:
            result['error_code'] = 'BUILTIN_NOT_SUPPORTED_OVER_SSH:' + str(step.get('program'))[:40]
            return result
        try:
            client = _connect(info)
        except Exception as error:
            result['error_code'] = _classify_connect_error(error)
            result['stderr'] = str(error)[:300] or type(error).__name__
            return result
        sftp = None
        try:
            sftp = client.open_sftp()
            params = step.get('params') or {}
            try:
                identity = _identity(client, info, run_as)
            except filepatch.PatchRejected as error:
                result['error_code'] = error.code
                return result
            return _apply_call(step.get('program'), sftp, params, identity)
        except Exception as error:
            result['error_code'] = 'PATCH_SFTP_ERROR'
            result['stderr'] = type(error).__name__
            return result
        finally:
            for handle in (sftp, client):
                try:
                    handle.close()
                except Exception:
                    pass

    def _execute(self, info, run_as, command, timeout, cancel_event, remote=None, scan=None):
        """Run one command on the target.

        ``command`` is a shell string and is only used for ``kind=shell`` tasks
        (legacy/manual). ``remote`` is a fully quoted, shell-free command line
        built by ``connector_kinds`` for readonly and change tasks; when given,
        it is used verbatim and no ``/bin/sh -c`` wrapper is added.
        """
        from . import log_stream
        result = {'claim_id': None, 'exit_code': None, 'stdout': '', 'stderr': '',
                  'error_code': None, 'output_truncated': False, 'status': 'failed'}
        if info is None:
            result['error_code'] = 'CONNECTION_NOT_CONFIGURED'
            return result
        try:
            client = _connect(info)
        except Exception as error:
            # Cannot even start: nothing ran, so this is a definite failure.
            result['error_code'] = _classify_connect_error(error)
            result['stderr'] = str(error)[:300] or type(error).__name__
            return result
        if remote is None:
            if command is None:
                # A structured kind passed no remote line: refusing beats
                # inventing one.
                result['error_code'] = 'REMOTE_COMMAND_MISSING'
                try:
                    client.close()
                except Exception:
                    pass
                return result
            remote = "sudo -n -u %s -- /bin/sh -c %s" % (run_as, _shell_quote(command))
        channel = None
        try:
            channel = client.get_transport().open_session(timeout=CONNECT_TIMEOUT)
            channel.settimeout(1.0)
            channel.exec_command(remote)
        except Exception as error:
            try:
                client.close()
            except Exception:
                pass
            result['error_code'] = 'CONNECTION_FAILED'
            result['stderr'] = type(error).__name__
            return result
        out, err = bytearray(), bytearray()
        truncated = False
        cancelled = timed_out = False
        deadline = time.monotonic() + timeout
        exit_status = None
        connection_lost = False
        scan_error = None
        try:
            while True:
                if cancel_event is not None and cancel_event.is_set():
                    cancelled = True
                    break
                if time.monotonic() >= deadline:
                    timed_out = True
                    break
                moved = False
                if channel.recv_ready():
                    data = channel.recv(8192)
                    moved = True
                    if scan is not None:
                        scan.feed(data)
                    elif len(out) < CHUNK:
                        out.extend(data[:CHUNK - len(out)])
                    if len(out) >= CHUNK:
                        truncated = True
                if channel.recv_stderr_ready():
                    data = channel.recv_stderr(8192)
                    moved = True
                    if len(err) < CHUNK:
                        err.extend(data[:CHUNK - len(err)])
                    if len(err) >= CHUNK:
                        truncated = True
                if channel.exit_status_ready() and not channel.recv_ready() and not channel.recv_stderr_ready():
                    exit_status = channel.recv_exit_status()
                    break
                if channel.closed and not (scan and moved):
                    connection_lost = True
                    break
                if not moved:
                    time.sleep(0.05)
        except log_stream.ScanError as error:
            scan_error = str(error)
        except Exception:
            connection_lost = True
        result['stdout'] = bytes(out).decode('utf-8', 'replace')
        result['stderr'] = bytes(err).decode('utf-8', 'replace')
        result['output_truncated'] = truncated
        if cancelled:
            result['status'] = 'cancelled'
            result['error_code'] = 'CANCELLED_BY_OPERATOR'
        elif timed_out:
            result['status'] = 'failed'
            result['error_code'] = 'EXECUTION_TIMEOUT'
        elif connection_lost and exit_status is None:
            # We cannot confirm the far side stopped; never guess success.
            result['status'] = 'unknown'
            result['error_code'] = 'CONNECTION_LOST_DURING_EXECUTION'
        else:
            result['exit_code'] = exit_status
            result['status'] = 'succeeded' if exit_status == 0 else 'failed'
        try:
            channel.close()
        except Exception:
            pass
        try:
            client.close()
        except Exception:
            pass
        if scan is not None:
            if scan_error:
                return log_stream.failed(result, scan_error)
            if result['status'] == 'succeeded':
                if truncated or time.monotonic() >= deadline:
                    return log_stream.failed(result, 'VIEW_SOURCE_INCOMPLETE')
                if cancel_event is not None and cancel_event.is_set():
                    return {**log_stream.failed(result, 'CANCELLED_BY_OPERATOR'), 'status': 'cancelled'}
                try:
                    return scan.finish(result)
                except log_stream.ScanError as error:
                    return log_stream.failed(result, str(error))
        return result


def start_connector_workers(app, transaction, audit, workers=2, poll_seconds=1):
    executor = ConnectorExecutor(transaction, audit)
    app.state.connector_executor = executor
    stop = threading.Event()

    def one(asset_id):
        task = executor.claim(asset_id)
        if task is None:
            return False
        cancel_event = threading.Event()

        def watch():
            while not stop.is_set() and not cancel_event.is_set():
                with transaction() as db:
                    row = db.execute("SELECT cancel_requested_at,state FROM tasks WHERE id=?", (task['id'],)).fetchone()
                if row is None or row['state'] != 'claimed' or row['cancel_requested_at'] is not None:
                    cancel_event.set()
                    return
                stop.wait(1)

        thread = threading.Thread(target=watch, daemon=True)
        thread.start()
        try:
            executor.run(asset_id, task, cancel_event)
        except Exception:
            pass
        finally:
            cancel_event.set()
            thread.join(timeout=3)
        return True

    def loop():
        while not stop.is_set():
            did = False
            for asset_id in executor.targets():
                if stop.is_set():
                    break
                if one(asset_id):
                    did = True
            if not did:
                stop.wait(poll_seconds)

    threads = []
    for _ in range(max(1, workers)):
        thread = threading.Thread(target=loop, name='ssh-connector', daemon=True)
        thread.start()
        threads.append(thread)
    return stop, threads
