"""file.patch over SFTP: the control-plane side of docs/file-change-preview.md.

The fake below is a deliberate simplification: it keeps bytes and attributes in
dicts and models the three operations the code relies on (open/write,
posix_rename, chmod/chown). Anything more would test paramiko, not our rules.
"""
import hashlib
import io
import stat

import pytest

from ai_ops import filepatch


class FakeHandle(io.BytesIO):
    def __init__(self, sftp, path, mode):
        self._sftp, self._path, self._mode = sftp, path, mode
        super().__init__(sftp.files.get(path, b'') if 'r' in mode else b'')

    def flush(self):
        self._sftp.files[self._path] = self.getvalue()

    def close(self):
        if 'w' in self._mode:
            self._sftp.files[self._path] = self.getvalue()
        super().close()

    def __exit__(self, *args):
        self.close()


class FakeSFTP:
    def __init__(self, files=None, attrs=None):
        self.files = dict(files or {})
        self.attrs = dict(attrs or {})
        self.dirs = set()
        self.renames = []

    def lstat(self, path):
        return self._attrs(path)

    def stat(self, path):
        if path in self.dirs:
            return stat_result(0o40700, 0, 0)
        return self._attrs(path)

    def _attrs(self, path):
        if path not in self.files:
            raise IOError('No such file')
        return self.attrs.get(path, stat_result(0o100644, 0, 0))

    def open(self, path, mode):
        if 'r' in mode and path not in self.files:
            raise IOError('No such file')
        return FakeHandle(self, path, mode)

    def mkdir(self, path):
        self.dirs.add(path)

    def chmod(self, path, mode):
        if path not in self.files:
            raise IOError('No such file')
        current = self.attrs.get(path, stat_result(0o100644, 0, 0))
        self.attrs[path] = stat_result((current.st_mode & 0o170000) | mode,
                                       current.st_uid, current.st_gid)

    def chown(self, path, uid, gid):
        if path not in self.files:
            raise IOError('No such file')
        current = self.attrs.get(path, stat_result(0o100644, 0, 0))
        self.attrs[path] = stat_result(current.st_mode, uid, gid)

    def remove(self, path):
        self.files.pop(path, None)

    def posix_rename(self, source, target):
        if source not in self.files:
            raise IOError('No such file')
        self.files[target] = self.files[source]
        self.attrs[target] = self.attrs.get(source, stat_result(0o100644, 0, 0))
        self.renames.append((source, target))
        self.files.pop(source, None)


def stat_result(mode, uid, gid):
    class _Attrs:
        st_mode = mode
        st_uid = uid
        st_gid = gid
    return _Attrs()


BODY = b'worker_processes 1;\nkeepalive 10;\n'


def params(edits=None, base=None):
    return {'path': '/etc/nginx/app.conf',
            'base_sha256': base or hashlib.sha256(BODY).hexdigest(),
            'edits': edits or [{'old_text': 'worker_processes 1;',
                                'new_text': 'worker_processes 4;'}]}


def test_patch_replaces_the_snippet_and_restores_attributes():
    sftp = FakeSFTP({'/etc/nginx/app.conf': BODY},
                    {'/etc/nginx/app.conf': stat_result(stat.S_IFREG | 0o640, 1001, 1002)})
    report = filepatch.apply(sftp, params())
    assert report['status'] == 'succeeded', report
    assert sftp.files['/etc/nginx/app.conf'] == b'worker_processes 4;\nkeepalive 10;\n'
    kept = sftp.attrs['/etc/nginx/app.conf']
    assert stat.S_IMODE(kept.st_mode) == 0o640
    assert (kept.st_uid, kept.st_gid) == (1001, 1002)
    # The rename is atomic: the temp file no longer exists beside the target.
    assert [name for name in sftp.files if name.endswith('.tmp')] == []


def test_patch_keeps_the_replaced_content_as_a_backup():
    sftp = FakeSFTP({'/etc/nginx/app.conf': BODY})
    report = filepatch.apply(sftp, params())
    backups = [name for name in sftp.files if name.startswith(filepatch.BACKUP_DIR)]
    assert len(backups) == 1
    assert sftp.files[backups[0]] == BODY
    assert stat.S_IMODE(sftp.attrs[backups[0]].st_mode) == 0o600
    assert 'backup' in report['stdout']


def test_patch_refuses_when_the_file_changed_after_approval():
    sftp = FakeSFTP({'/etc/nginx/app.conf': BODY})
    sftp.files['/etc/nginx/app.conf'] = b'worker_processes 2;\n'
    report = filepatch.apply(sftp, params())
    assert report['status'] == 'failed'
    assert report['error_code'] == 'PATCH_BASE_MISMATCH'
    assert sftp.files['/etc/nginx/app.conf'] == b'worker_processes 2;\n'
    assert not [name for name in sftp.files if name.startswith(filepatch.BACKUP_DIR)]


def test_patch_refuses_ambiguous_context():
    body = b'listen 80;\nlisten 80;\n'
    sftp = FakeSFTP({'/etc/nginx/app.conf': body})
    report = filepatch.apply(sftp, params(
        base=hashlib.sha256(body).hexdigest(),
        edits=[{'old_text': 'listen 80;', 'new_text': 'listen 8080;'}]))
    assert report['error_code'] == 'PATCH_CONTEXT_AMBIGUOUS:1'
    assert sftp.files['/etc/nginx/app.conf'] == body


def test_patch_refuses_a_symlink_binary_or_missing_target():
    symlink = FakeSFTP({'/etc/nginx/app.conf': BODY},
                       {'/etc/nginx/app.conf': stat_result(stat.S_IFLNK | 0o777, 0, 0)})
    assert filepatch.apply(symlink, params())['error_code'] == 'PATCH_SYMLINK'

    binary = FakeSFTP({'/etc/nginx/app.conf': b'\x00\x01binary'})
    report = filepatch.apply(binary, params(
        base=hashlib.sha256(b'\x00\x01binary').hexdigest()))
    assert report['error_code'] == 'PATCH_BINARY_FILE'

    missing = FakeSFTP({})
    assert filepatch.apply(missing, params())['error_code'] == 'PATCH_TARGET_MISSING'


def test_patch_leaves_nothing_behind_when_attributes_cannot_be_restored():
    # A config owned by a service account must not come back as root: if the
    # ownership cannot be restored, the write is abandoned, not accepted.
    sftp = FakeSFTP({'/etc/nginx/app.conf': BODY})
    sftp.chown = lambda path, uid, gid: (_ for _ in ()).throw(IOError('permission denied'))
    report = filepatch.apply(sftp, params())
    assert report['error_code'].startswith('PATCH_ATTRS_NOT_RESTORED')
    assert sftp.files['/etc/nginx/app.conf'] == BODY
    assert [name for name in sftp.files if '.aiops-' in name] == []


def test_apply_edits_reports_which_edit_failed():
    with pytest.raises(filepatch.PatchRejected) as error:
        filepatch.apply_edits('a\n', [{'old_text': 'a', 'new_text': 'b'},
                                      {'old_text': 'zzz', 'new_text': 'y'}])
    assert error.value.code == 'PATCH_CONTEXT_NOT_FOUND:2'
    with pytest.raises(filepatch.PatchRejected) as error:
        filepatch.apply_edits('a\n', [{'old_text': 'a', 'new_text': 'a'}])
    assert error.value.code == 'PATCH_NO_CHANGE'


def test_preview_shows_the_change_and_writes_nothing():
    sftp = FakeSFTP({'/etc/nginx/app.conf': BODY})
    preview = filepatch.preview(sftp, params())
    assert '-worker_processes 1;' in preview['diff']
    assert '+worker_processes 4;' in preview['diff']
    assert (preview['added'], preview['removed']) == (1, 1)
    assert preview['file_mode'] == '0644'
    assert preview['file_size'] == len(BODY)
    assert sftp.files['/etc/nginx/app.conf'] == BODY
    assert len(sftp.renames) == 0
    assert not [name for name in sftp.files if name.startswith(filepatch.BACKUP_DIR)]


def test_preview_and_apply_agree_on_the_result_hash():
    # A preview that approves cleanly and an apply that produces different bytes
    # would make the approval meaningless. Same edits, same hash.
    sftp = FakeSFTP({'/etc/nginx/app.conf': BODY})
    preview = filepatch.preview(sftp, params())
    filepatch.apply(sftp, params())
    written = sftp.files['/etc/nginx/app.conf']
    assert hashlib.sha256(written).hexdigest() == preview['result_sha256']


def test_preview_refuses_what_apply_would_refuse():
    sftp = FakeSFTP({'/etc/nginx/app.conf': BODY})
    sftp.files['/etc/nginx/app.conf'] = b'worker_processes 2;\n'
    with pytest.raises(filepatch.PatchRejected) as error:
        filepatch.preview(sftp, params())
    assert error.value.code == 'PATCH_BASE_MISMATCH'
    with pytest.raises(filepatch.PatchRejected) as error:
        filepatch.preview(FakeSFTP({}), params())
    assert error.value.code == 'PATCH_TARGET_MISSING'


# --- writing as an account that is not the login account --------------------
#
# Over SFTP the login account is the only one that can write, and it cannot
# hand a file to another owner. When the change was approved as another
# account, the bytes go to that account over stdin (``tee``) and it does the
# chmod and the rename itself, or the approval card, the receipt and the file's
# owner describe different actors.

import shlex


def _identity(sftp, runner, run_as='nginx', uid=101, gid=101):
    return filepatch.Identity('root', run_as, uid=uid, gid=gid, run=runner)


def _sudo_host(sftp, uid=101, gid=101, refuse=()):
    """A runner that behaves like the target host's sudo would.

    ``tee`` receives the bytes on stdin and creates the file owned by the
    approved account; ``chmod`` and ``mv`` act on it. Commands naming a tool in
    ``refuse`` exit 1 with sudo's usual refusal, so a sudoers entry that is
    missing can be simulated.
    """
    seen = []

    def runner(command, data=None):
        seen.append((command, data))
        parts = shlex.split(command)
        # sudo -n -u <account> -- <tool> <args...>
        assert parts[:5] == ['sudo', '-n', '-u', 'nginx', '--'], command
        tool, args = parts[5], parts[6:]
        if any(name in tool for name in refuse):
            return 1, '', 'sudo: a password is required'
        if tool.endswith('/tee'):
            sftp.files[args[-1]] = data or b''
            sftp.attrs[args[-1]] = stat_result(stat.S_IFREG | 0o644, uid, gid)
            return 0, '', ''
        if tool.endswith('/chmod'):
            sftp.chmod(args[2], int(args[0], 8))
            return 0, '', ''
        if tool.endswith('/mv'):
            sftp.posix_rename(args[2], args[3])
            return 0, '', ''
        return 1, '', 'unexpected command'

    runner.seen = seen
    return runner


def test_a_write_approved_as_another_account_is_written_by_it():
    path = '/etc/nginx/app.conf'
    sftp = FakeSFTP({path: BODY}, {path: stat_result(stat.S_IFREG | 0o640, 101, 101)})
    runner = _sudo_host(sftp)

    report = filepatch.apply(sftp, params(), _identity(sftp, runner))
    assert report['status'] == 'succeeded', report
    assert sftp.files[path] == b'worker_processes 4;\nkeepalive 10;\n'
    commands = [command for command, _ in runner.seen]
    assert '/usr/bin/tee' in commands[0]
    assert commands[-1].startswith('sudo -n -u nginx -- /bin/mv -f -- ')
    # The bytes went over stdin to the approved account, never written by root.
    assert runner.seen[0][1] == b'worker_processes 4;\nkeepalive 10;\n'
    assert (sftp.attrs[path].st_uid, sftp.attrs[path].st_gid) == (101, 101)
    assert stat.S_IMODE(sftp.attrs[path].st_mode) == 0o640


def test_a_create_approved_as_another_account_is_owned_by_it():
    path = '/etc/nginx/new.conf'
    sftp = FakeSFTP({})
    runner = _sudo_host(sftp)

    report = filepatch.apply_write(sftp, {'path': path, 'content': 'x\n', 'base_sha256': None},
                                   _identity(sftp, runner))
    assert report['status'] == 'succeeded', report
    assert sftp.files[path] == b'x\n'
    assert (sftp.attrs[path].st_uid, sftp.attrs[path].st_gid) == (101, 101)
    assert stat.S_IMODE(sftp.attrs[path].st_mode) == 0o644


def test_a_write_refuses_a_file_owned_by_somebody_else():
    path = '/etc/nginx/app.conf'
    sftp = FakeSFTP({path: BODY}, {path: stat_result(stat.S_IFREG | 0o644, 0, 0)})
    with pytest.raises(filepatch.PatchRejected) as error:
        filepatch.preview(sftp, params(), _identity(sftp, lambda command, data=None: (0, '', '')))
    assert error.value.code == 'WRITE_IDENTITY_OWNER_MISMATCH'


def test_a_failed_sudo_publishes_nothing_and_leaves_no_temp_file():
    path = '/etc/nginx/app.conf'
    sftp = FakeSFTP({path: BODY}, {path: stat_result(stat.S_IFREG | 0o644, 101, 101)})
    report = filepatch.apply(sftp, params(),
                             _identity(sftp, lambda command, data=None: (1, '', 'denied')))
    assert report['status'] == 'failed'
    assert report['error_code'] == 'WRITE_IDENTITY_UNAVAILABLE'
    assert sftp.files[path] == BODY
    assert [name for name in sftp.files if name.endswith('.tmp')] == []


def test_a_sudoers_entry_without_chmod_leaves_the_target_untouched():
    path = '/etc/nginx/app.conf'
    sftp = FakeSFTP({path: BODY}, {path: stat_result(stat.S_IFREG | 0o640, 101, 101)})
    runner = _sudo_host(sftp, refuse=('chmod',))

    report = filepatch.apply(sftp, params(), _identity(sftp, runner))
    assert report['status'] == 'failed'
    assert report['error_code'] == 'WRITE_IDENTITY_UNAVAILABLE'
    assert sftp.files[path] == BODY
    assert [name for name in sftp.files if name.endswith('.tmp')] == []
