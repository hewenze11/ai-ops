"""Apply a ``file.patch`` on a host the control plane reaches over SFTP.

Two execution paths exist for a change set: the standalone Agent (``changes.py``
in the agent repo) and this connector's SSH worker. Both must implement
``file.patch`` with the same rules, because which one runs is a property of how
the host was registered, not of what the model asked for.

Rules, in order — each one exists because skipping it would let the write land
somewhere the approver never saw:

1. the file must hash to ``base_sha256`` (the content the human approved
   against). Somebody else's edit after approval is not ours to overwrite;
2. every ``old_text`` must occur exactly once: zero matches means the file
   moved on, several mean "replace this" is ambiguous and the edit could land
   in the wrong place;
3. the original is copied aside before the atomic replace, so a bad write has
   a way back;
4. the replacement keeps the original owner, group and mode — a config owned
   by a service account must not come back as root. When the change was
   approved as a different account (``run_as``), only the rename is handed to
   that account, so the file belongs to it and its directory permissions are
   the ones that decide; if ``sudo -n`` cannot do that, the write is refused
   rather than performed under the wrong identity (see ``Identity``).

SFTP is used rather than a shell command on purpose: there is no quoting layer
between here and the file, so nothing in a path or a snippet can re-parse as
something else.
"""
from __future__ import annotations

import difflib
import hashlib
import posixpath
import re
import shlex
import stat
import time

MAX_PATCH_BYTES = 8 * 1024 * 1024
MAX_EDITS = 20
MAX_EDIT_BYTES = 256 * 1024
BACKUP_DIR = '/var/lib/ai-ops/backups/files'


class PatchRejected(Exception):
    """The patch cannot be applied as approved. ``code`` is machine-readable."""

    def __init__(self, code):
        super().__init__(code)
        self.code = code


class Identity:
    """Who the new bytes must belong to, and who may publish them.

    Over SFTP the bytes are always written by the SSH login account. When the
    change was approved as a different account, only the final rename runs as
    that account (``sudo -n -u <run_as> mv``): that is the one step that decides
    who may put a file in the directory and who ends up owning it. It is the
    same split the standalone agent uses locally — write the temp file, hand
    the rename to the account that was approved.

    ``login_user`` is the account the connection authenticates as; ``run_as``
    is who the receipt will name. ``uid``/``gid`` are resolved by the caller
    because only it can ask the target host, and ``run`` executes one command
    there as the login account (returning (exit_code, stdout, stderr)).
    """

    def __init__(self, login_user, run_as=None, uid=None, gid=None, run=None):
        self.login_user = login_user
        self.run_as = run_as
        self.uid = uid
        self.gid = gid
        self._run = run

    @property
    def switches(self):
        return bool(self.run_as) and self.run_as != self.login_user

    def gate(self, attributes):
        """Refuse to replace a file the approved account does not own.

        Renaming over somebody else's file as that account would hand it a
        file it could not otherwise touch, so the answer is no — the same
        refusal the agent makes locally.
        """
        if not self.switches or attributes is None:
            return
        if attributes.st_uid != self.uid:
            raise PatchRejected('WRITE_IDENTITY_OWNER_MISMATCH')

    def owner(self, attributes):
        """(uid, gid) the new file must carry, or None to leave it alone."""
        if self.switches:
            return self.uid, self.gid
        if attributes is None:
            return None
        return attributes.st_uid, attributes.st_gid

    def publish(self, sftp, temporary, path):
        """Make ``temporary`` visible at ``path``, as the approved account."""
        if not self.switches:
            if not hasattr(sftp, 'posix_rename'):
                raise PatchRejected('PATCH_ATOMIC_RENAME_UNAVAILABLE')
            sftp.posix_rename(temporary, path)
            return
        if self.uid is None or self._run is None:
            raise PatchRejected('WRITE_IDENTITY_UNAVAILABLE')
        command = 'sudo -n -u %s -- mv -f -- %s %s' % (
            shlex.quote(self.run_as), shlex.quote(temporary), shlex.quote(path))
        try:
            code = self._run(command)[0]
        except Exception:
            code = None
        if code != 0:
            # No passwordless rule for this account, no ``mv`` in its sudoers
            # entry, or the rename itself failed: all mean the write would have
            # landed under the wrong identity, so nothing is published.
            raise PatchRejected('WRITE_IDENTITY_UNAVAILABLE')


def apply_edits(text: str, edits: list[dict]) -> str:
    """Replace each snippet once, refusing missing or ambiguous context."""
    if not isinstance(edits, list) or not 1 <= len(edits) <= MAX_EDITS:
        raise PatchRejected('PATCH_EDITS_INVALID')
    result = text
    for index, edit in enumerate(edits, 1):
        if not isinstance(edit, dict):
            raise PatchRejected('PATCH_EDITS_INVALID')
        old, new = edit.get('old_text'), edit.get('new_text')
        if not isinstance(old, str) or not isinstance(new, str) or not old or '\x00' in old:
            raise PatchRejected('PATCH_EDITS_INVALID')
        if len(old.encode()) > MAX_EDIT_BYTES or len(new.encode()) > MAX_EDIT_BYTES:
            raise PatchRejected('PATCH_EDITS_INVALID')
        count = result.count(old)
        if count == 0:
            raise PatchRejected('PATCH_CONTEXT_NOT_FOUND:%d' % index)
        if count > 1:
            raise PatchRejected('PATCH_CONTEXT_AMBIGUOUS:%d' % index)
        result = result.replace(old, new, 1)
    if result == text:
        raise PatchRejected('PATCH_NO_CHANGE')
    return result


def _read(sftp, path):
    with sftp.open(path, 'rb') as handle:
        data = handle.read(MAX_PATCH_BYTES + 1)
    if len(data) > MAX_PATCH_BYTES:
        raise PatchRejected('PATCH_TARGET_TOO_LARGE')
    if b'\x00' in data:
        raise PatchRejected('PATCH_BINARY_FILE')
    return data


def _replace(sftp, path, attributes, payload, identity=None):
    """Write new bytes over a file, keeping its owner and mode.

    Atomic on purpose: a half-written config is an outage, and the rename is
    the only step that makes the new content visible.

    ``identity`` decides two things: whether this account may replace the file
    at all (owner gate), and who publishes it. When the approved account is the
    login account the rename is plain SFTP; otherwise it is ``sudo -n -u`` and
    the temp file is handed over to that account first, or it would still come
    out owned by us.
    """
    identity = identity or Identity(login_user=None)
    identity.gate(attributes)
    directory = posixpath.dirname(path) or '/'
    temporary = posixpath.join(directory, '.aiops-%d.tmp' % int(time.time() * 1000 % 1000000))
    with sftp.open(temporary, 'wb') as handle:
        handle.write(payload)
        handle.flush()
    try:
        # Restore what the original had, before it becomes the original.
        sftp.chmod(temporary,
                   stat.S_IMODE(attributes.st_mode) if attributes is not None else 0o644)
        owner = identity.owner(attributes)
        if owner is not None:
            sftp.chown(temporary, owner[0], owner[1])
    except IOError as error:
        try:
            sftp.remove(temporary)
        except IOError:
            pass
        raise PatchRejected('PATCH_ATTRS_NOT_RESTORED:%s' % type(error).__name__)
    try:
        identity.publish(sftp, temporary, path)
    except (PatchRejected, IOError):
        try:
            sftp.remove(temporary)
        except IOError:
            pass
        raise


def _ensure_dir(sftp, path):
    current = ''
    for part in [p for p in path.strip('/').split('/') if p]:
        current += '/' + part
        try:
            sftp.stat(current)
        except IOError:
            sftp.mkdir(current)
            try:
                sftp.chmod(current, 0o700)
            except IOError:
                pass


def _backup(sftp, path, data):
    _ensure_dir(sftp, BACKUP_DIR)
    stamp = time.strftime('%Y%m%dT%H%M%SZ', time.gmtime())
    name = '%s-%s-%s' % (stamp, hashlib.sha256(data).hexdigest()[:12],
                         posixpath.basename(path) or 'file')
    target = posixpath.join(BACKUP_DIR, name)
    with sftp.open(target, 'wb') as handle:
        handle.write(data)
        handle.flush()
    try:
        sftp.chmod(target, 0o600)
    except IOError:
        pass
    return target


def preview(sftp, params: dict, identity=None) -> dict:
    """Compute what the patch would do, without doing it.

    Reads the same file, applies the same edits and the same checks as
    ``apply`` does, and returns a unified diff instead of writing. A preview
    that says "this applies cleanly" and an apply that then fails would be the
    worst possible pair, so both share ``apply_edits``.
    """
    identity = identity or Identity(login_user=None)
    path = params.get('path')
    if not isinstance(path, str) or not path.startswith('/'):
        raise PatchRejected('PATCH_PATH_INVALID')
    try:
        attributes = sftp.lstat(path)
    except IOError:
        raise PatchRejected('PATCH_TARGET_MISSING')
    if stat.S_ISLNK(attributes.st_mode):
        raise PatchRejected('PATCH_SYMLINK')
    if not stat.S_ISREG(attributes.st_mode):
        raise PatchRejected('PATCH_TARGET_NOT_FILE')
    identity.gate(attributes)
    data = _read(sftp, path)
    if hashlib.sha256(data).hexdigest() != params.get('base_sha256'):
        raise PatchRejected('PATCH_BASE_MISMATCH')
    try:
        text = data.decode('utf-8')
    except UnicodeDecodeError:
        raise PatchRejected('PATCH_NOT_UTF8')
    patched = apply_edits(text, params.get('edits'))
    diff, added, removed = _diff(path, text, patched)
    return {'path': path, 'base_sha256': params.get('base_sha256'),
            'result_sha256': hashlib.sha256(patched.encode('utf-8')).hexdigest(),
            'diff': diff, 'added': added, 'removed': removed,
            'file_mode': '%04o' % stat.S_IMODE(attributes.st_mode),
            'file_size': len(data), 'truncated': False}


def _diff(path, before, after):
    lines = list(difflib.unified_diff(before.splitlines(True), after.splitlines(True),
                                      fromfile='a' + path, tofile='b' + path, n=3))
    added = sum(1 for line in lines if line.startswith('+') and not line.startswith('+++'))
    removed = sum(1 for line in lines if line.startswith('-') and not line.startswith('---'))
    return ''.join(lines), added, removed


def apply(sftp, params: dict, identity=None) -> dict:
    """Apply one ``__builtin_patch__`` step. Never raises for a refused patch.

    Returns the same receipt shape as the command executor, so the change-set
    loop in ``connector_ssh`` treats both the same way.
    """
    identity = identity or Identity(login_user=None)
    path = params.get('path')
    base = params.get('base_sha256')
    report = {'status': 'failed', 'exit_code': None, 'stdout': '', 'stderr': '',
              'error_code': None, 'output_truncated': False}
    try:
        if not isinstance(path, str) or not path.startswith('/'):
            raise PatchRejected('PATCH_PATH_INVALID')
        try:
            attributes = sftp.lstat(path)
        except IOError:
            raise PatchRejected('PATCH_TARGET_MISSING')
        if stat.S_ISLNK(attributes.st_mode):
            # "This file" would be the link target, which nobody approved.
            raise PatchRejected('PATCH_SYMLINK')
        if not stat.S_ISREG(attributes.st_mode):
            raise PatchRejected('PATCH_TARGET_NOT_FILE')
        data = _read(sftp, path)
        actual = hashlib.sha256(data).hexdigest()
        if actual != base:
            raise PatchRejected('PATCH_BASE_MISMATCH')
        try:
            text = data.decode('utf-8')
        except UnicodeDecodeError:
            raise PatchRejected('PATCH_NOT_UTF8')
        payload = apply_edits(text, params.get('edits')).encode('utf-8')

        backup = _backup(sftp, path, data)
        _replace(sftp, path, attributes, payload, identity)
    except PatchRejected as error:
        report['error_code'] = error.code
        return report
    except IOError as error:
        report['error_code'] = 'PATCH_SFTP_ERROR'
        report['stderr'] = type(error).__name__
        return report
    result_sha = hashlib.sha256(payload).hexdigest()
    report.update({
        'status': 'succeeded', 'exit_code': 0,
        'stdout': 'patched %s: %d edit(s), %d -> %d bytes; base %s; result %s; backup %s'
                  % (path, len(params.get('edits') or []), len(data), len(payload),
                     str(base)[:12], result_sha[:12], backup)})
    return report


# --- undo: file.restore -----------------------------------------------------
#
# A backup is only usable if it is the one that was taken before the change:
# its name carries the first 12 hex characters of its content, and the params
# carry the full hash, so a backup that was replaced or truncated after the
# fact cannot be restored "successfully" into the wrong content.

BACKUP_ID = re.compile(r'^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{12}-[A-Za-z0-9._-]{1,128}$')


def _backup_path(sftp, backup_id):
    if not isinstance(backup_id, str) or not BACKUP_ID.match(backup_id):
        raise PatchRejected('RESTORE_BACKUP_ID_INVALID')
    path = posixpath.join(BACKUP_DIR, backup_id)
    try:
        attributes = sftp.lstat(path)
    except IOError:
        raise PatchRejected('RESTORE_BACKUP_MISSING')
    if stat.S_ISLNK(attributes.st_mode):
        raise PatchRejected('RESTORE_BACKUP_SYMLINK')
    if not stat.S_ISREG(attributes.st_mode):
        raise PatchRejected('RESTORE_BACKUP_NOT_FILE')
    return path


def _restore_inputs(sftp, params):
    """Check both sides of the undo and return what each one holds."""
    path = params.get('path')
    if not isinstance(path, str) or not path.startswith('/'):
        raise PatchRejected('PATCH_PATH_INVALID')
    try:
        attributes = sftp.lstat(path)
    except IOError:
        raise PatchRejected('PATCH_TARGET_MISSING')
    if stat.S_ISLNK(attributes.st_mode):
        raise PatchRejected('PATCH_SYMLINK')
    if not stat.S_ISREG(attributes.st_mode):
        raise PatchRejected('PATCH_TARGET_NOT_FILE')
    data = _read(sftp, path)
    if hashlib.sha256(data).hexdigest() != params.get('base_sha256'):
        raise PatchRejected('PATCH_BASE_MISMATCH')
    backup = _backup_path(sftp, params.get('backup_id'))
    payload = _read(sftp, backup)
    if hashlib.sha256(payload).hexdigest() != params.get('backup_sha256'):
        raise PatchRejected('RESTORE_BACKUP_MISMATCH')
    if payload == data:
        raise PatchRejected('PATCH_NO_CHANGE')
    try:
        text = data.decode('utf-8')
        restored = payload.decode('utf-8')
    except UnicodeDecodeError:
        raise PatchRejected('PATCH_NOT_UTF8')
    return path, attributes, data, text, payload, restored, backup


def preview_restore(sftp, params: dict, identity=None) -> dict:
    """What undoing to a backup would change, without changing it."""
    identity = identity or Identity(login_user=None)
    path, attributes, data, text, payload, restored, backup = _restore_inputs(sftp, params)
    identity.gate(attributes)
    diff, added, removed = _diff(path, text, restored)
    return {'path': path, 'base_sha256': params.get('base_sha256'),
            'result_sha256': hashlib.sha256(payload).hexdigest(),
            'diff': diff, 'added': added, 'removed': removed,
            'file_mode': '%04o' % stat.S_IMODE(attributes.st_mode),
            'file_size': len(data), 'truncated': False, 'backup': backup}


def apply_restore(sftp, params: dict, identity=None) -> dict:
    """Put a backup back in place. The current content is backed up first, so
    the undo is itself undoable."""
    identity = identity or Identity(login_user=None)
    report = {'status': 'failed', 'exit_code': None, 'stdout': '', 'stderr': '',
              'error_code': None, 'output_truncated': False}
    try:
        path, attributes, data, text, payload, restored, backup = _restore_inputs(sftp, params)
        keep = _backup(sftp, path, data)
        _replace(sftp, path, attributes, payload, identity)
    except PatchRejected as error:
        report['error_code'] = error.code
        return report
    except IOError as error:
        report['error_code'] = 'PATCH_SFTP_ERROR'
        report['stderr'] = type(error).__name__
        return report
    report.update({
        'status': 'succeeded', 'exit_code': 0,
        'stdout': 'restored %s from %s: %d -> %d bytes; base %s; result %s; previous %s'
                  % (path, params.get('backup_id'), len(data), len(payload),
                     str(params.get('base_sha256'))[:12],
                     hashlib.sha256(payload).hexdigest()[:12], keep)})
    return report


# --- whole-file writes and appends ------------------------------------------
#
# ``file.write`` used to overwrite whatever was there, with no picture of what
# it destroyed. It now carries the content it was written against (or null for
# a new file), so it can be previewed like a patch and refused when the file
# moved on. ``file.append`` follows the same rule: an append that is not based
# on the current bytes silently drops somebody else's line.


def _write_inputs(sftp, params):
    """(attributes-or-None, current bytes, new bytes) after the base check."""
    path = params.get('path')
    if not isinstance(path, str) or not path.startswith('/'):
        raise PatchRejected('PATCH_PATH_INVALID')
    content = params.get('content')
    if not isinstance(content, str) or '\x00' in content:
        raise PatchRejected('PATCH_CONTENT_INVALID')
    payload = content.encode('utf-8')
    if len(payload) > MAX_PATCH_BYTES:
        raise PatchRejected('PATCH_TARGET_TOO_LARGE')
    base = params.get('base_sha256')
    try:
        attributes = sftp.lstat(path)
    except IOError:
        attributes = None
    if attributes is not None:
        if stat.S_ISLNK(attributes.st_mode):
            raise PatchRejected('PATCH_SYMLINK')
        if not stat.S_ISREG(attributes.st_mode):
            raise PatchRejected('PATCH_TARGET_NOT_FILE')
    if base is None:
        # Null base means "this file must not exist yet". If it does, the
        # create would overwrite content nobody was shown.
        if attributes is not None:
            raise PatchRejected('CREATE_TARGET_EXISTS')
        data = b''
    else:
        if attributes is None:
            raise PatchRejected('PATCH_TARGET_MISSING')
        data = _read(sftp, path)
        if hashlib.sha256(data).hexdigest() != base:
            raise PatchRejected('PATCH_BASE_MISMATCH')
    if payload == data:
        raise PatchRejected('PATCH_NO_CHANGE')
    try:
        data.decode('utf-8')
        content.encode('utf-8').decode('utf-8')
    except UnicodeDecodeError:
        raise PatchRejected('PATCH_NOT_UTF8')
    return path, attributes, data, payload


def preview_write(sftp, params: dict, identity=None) -> dict:
    identity = identity or Identity(login_user=None)
    path, attributes, data, payload = _write_inputs(sftp, params)
    identity.gate(attributes)
    diff, added, removed = _diff(path, data.decode('utf-8'), payload.decode('utf-8'))
    return {'path': path, 'base_sha256': params.get('base_sha256'),
            'result_sha256': hashlib.sha256(payload).hexdigest(),
            'diff': diff, 'added': added, 'removed': removed,
            'file_mode': '%04o' % stat.S_IMODE(attributes.st_mode) if attributes else '0644',
            'file_size': len(data), 'truncated': False,
            'create': attributes is None}


def apply_write(sftp, params: dict, identity=None) -> dict:
    identity = identity or Identity(login_user=None)
    report = {'status': 'failed', 'exit_code': None, 'stdout': '', 'stderr': '',
              'error_code': None, 'output_truncated': False}
    try:
        path, attributes, data, payload = _write_inputs(sftp, params)
        if attributes is None:
            # A created file goes through the same publish step as a replaced
            # one: with run_as it is that account that puts it in the directory
            # (and therefore owns it), not the login account.
            _replace(sftp, path, None, payload, identity)
            note = 'created %s: %d bytes; result %s' % (path, len(payload),
                                                        hashlib.sha256(payload).hexdigest()[:12])
        else:
            keep = _backup(sftp, path, data)
            _replace(sftp, path, attributes, payload, identity)
            note = ('rewrote %s: %d -> %d bytes; base %s; result %s; backup %s'
                    % (path, len(data), len(payload), str(params.get('base_sha256'))[:12],
                       hashlib.sha256(payload).hexdigest()[:12], keep))
    except PatchRejected as error:
        report['error_code'] = error.code
        return report
    except IOError as error:
        report['error_code'] = 'PATCH_SFTP_ERROR'
        report['stderr'] = type(error).__name__
        return report
    report.update({'status': 'succeeded', 'exit_code': 0, 'stdout': note})
    return report


def _append_inputs(sftp, params):
    path = params.get('path')
    if not isinstance(path, str) or not path.startswith('/'):
        raise PatchRejected('PATCH_PATH_INVALID')
    line = params.get('line')
    if not isinstance(line, str) or not line or '\x00' in line:
        raise PatchRejected('PATCH_LINE_INVALID')
    try:
        attributes = sftp.lstat(path)
    except IOError:
        raise PatchRejected('PATCH_TARGET_MISSING')
    if stat.S_ISLNK(attributes.st_mode):
        raise PatchRejected('PATCH_SYMLINK')
    if not stat.S_ISREG(attributes.st_mode):
        raise PatchRejected('PATCH_TARGET_NOT_FILE')
    data = _read(sftp, path)
    if hashlib.sha256(data).hexdigest() != params.get('base_sha256'):
        raise PatchRejected('PATCH_BASE_MISMATCH')
    try:
        text = data.decode('utf-8')
    except UnicodeDecodeError:
        raise PatchRejected('PATCH_NOT_UTF8')
    added_line = line if line.endswith('\n') else line + '\n'
    payload = (text + added_line).encode('utf-8')
    if len(payload) > MAX_PATCH_BYTES:
        raise PatchRejected('PATCH_TARGET_TOO_LARGE')
    return path, attributes, data, text, payload, added_line


def preview_append(sftp, params: dict, identity=None) -> dict:
    identity = identity or Identity(login_user=None)
    path, attributes, data, text, payload, added_line = _append_inputs(sftp, params)
    identity.gate(attributes)
    diff, added, removed = _diff(path, text, text + added_line)
    return {'path': path, 'base_sha256': params.get('base_sha256'),
            'result_sha256': hashlib.sha256(payload).hexdigest(),
            'diff': diff, 'added': added, 'removed': removed,
            'file_mode': '%04o' % stat.S_IMODE(attributes.st_mode),
            'file_size': len(data), 'truncated': False}


def apply_append(sftp, params: dict, identity=None) -> dict:
    identity = identity or Identity(login_user=None)
    report = {'status': 'failed', 'exit_code': None, 'stdout': '', 'stderr': '',
              'error_code': None, 'output_truncated': False}
    try:
        path, attributes, data, text, payload, added_line = _append_inputs(sftp, params)
        keep = _backup(sftp, path, data)
        _replace(sftp, path, attributes, payload, identity)
    except PatchRejected as error:
        report['error_code'] = error.code
        return report
    except IOError as error:
        report['error_code'] = 'PATCH_SFTP_ERROR'
        report['stderr'] = type(error).__name__
        return report
    report.update({'status': 'succeeded', 'exit_code': 0,
                   'stdout': 'appended to %s: %d -> %d bytes; base %s; result %s; backup %s'
                             % (path, len(data), len(payload),
                                str(params.get('base_sha256'))[:12],
                                hashlib.sha256(payload).hexdigest()[:12], keep)})
    return report
