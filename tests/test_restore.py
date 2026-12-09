"""file.restore: undo one file change from the backup taken before it.

The rules under test are the ones that make an undo safe to offer at all:
both sides are hash-checked, the backup must be one this platform wrote, the
diff a human approves is the real diff of the real file, and the content being
replaced is itself backed up so the undo can be undone.
"""
import hashlib
import stat

import pytest

from ai_ops import actions, filepatch, previews
from test_filepatch import FakeSFTP, stat_result

PATH = '/etc/nginx/app.conf'
CURRENT = b'worker_processes 4;\nkeepalive 10;\n'
ORIGINAL = b'worker_processes 1;\nkeepalive 10;\n'


def sha(data):
    return hashlib.sha256(data).hexdigest()


def backup_name(data=ORIGINAL):
    return '20261209T101500Z-%s-app.conf' % sha(data)[:12]


def env(current=CURRENT, backup=ORIGINAL, name=None):
    name = name or backup_name(backup or ORIGINAL)
    files = {PATH: current}
    attrs = {PATH: stat_result(0o100640, 0, 0)}
    if backup is not None:
        files[filepatch.BACKUP_DIR + '/' + name] = backup
        attrs[filepatch.BACKUP_DIR + '/' + name] = stat_result(0o100600, 0, 0)
    return FakeSFTP(files, attrs), name


def params(current=CURRENT, backup=ORIGINAL, name=None):
    name = name or backup_name(backup)
    return {'path': PATH, 'base_sha256': sha(current), 'backup_id': name,
            'backup_sha256': sha(backup)}


def test_preview_shows_the_undo_and_writes_nothing():
    sftp, name = env()
    preview = filepatch.preview_restore(sftp, params(name=name))
    assert '-worker_processes 4;' in preview['diff']
    assert '+worker_processes 1;' in preview['diff']
    assert (preview['added'], preview['removed']) == (1, 1)
    assert preview['result_sha256'] == sha(ORIGINAL)
    assert preview['file_mode'] == '0640' and preview['file_size'] == len(CURRENT)
    assert sftp.files[PATH] == CURRENT
    assert len(sftp.renames) == 0


def test_apply_puts_the_backup_back_and_backs_up_what_it_replaced():
    sftp, name = env()
    preview = filepatch.preview_restore(sftp, params(name=name))
    report = filepatch.apply_restore(sftp, params(name=name))
    assert report['status'] == 'succeeded', report.get('error_code')
    assert sftp.files[PATH] == ORIGINAL
    assert sha(sftp.files[PATH]) == preview['result_sha256']
    # The content that was replaced is recoverable: the undo has an undo.
    produced = [p for p in sftp.files if p.startswith(filepatch.BACKUP_DIR)
                and p.endswith('-app.conf')]
    assert any(sha(CURRENT)[:12] in p for p in produced), produced
    assert report['stdout'].count('previous') == 1


def test_a_file_that_moved_on_is_refused():
    sftp, name = env()
    sftp.files[PATH] = b'worker_processes 8;\n'
    with pytest.raises(filepatch.PatchRejected) as error:
        filepatch.preview_restore(sftp, params(name=name))
    assert error.value.code == 'PATCH_BASE_MISMATCH'


def test_a_backup_that_is_not_the_approved_one_is_refused():
    sftp, name = env()
    sftp.files[filepatch.BACKUP_DIR + '/' + name] = b'worker_processes 2;\n'
    with pytest.raises(filepatch.PatchRejected) as error:
        filepatch.preview_restore(sftp, params(name=name))
    assert error.value.code == 'RESTORE_BACKUP_MISMATCH'


def test_only_a_backup_name_this_platform_writes_is_accepted():
    sftp, _ = env()
    for bad in ('../etc/passwd', '/etc/passwd', 'x', '20261209T101500Z-zzzz-app.conf',
                '20261209T101500Z-%s-../../app.conf' % sha(ORIGINAL)[:12]):
        sftp.files[filepatch.BACKUP_DIR + '/' + bad] = ORIGINAL
        with pytest.raises(filepatch.PatchRejected) as error:
            filepatch.preview_restore(sftp, {'path': PATH, 'base_sha256': sha(CURRENT),
                                             'backup_id': bad, 'backup_sha256': sha(ORIGINAL)})
        assert error.value.code == 'RESTORE_BACKUP_ID_INVALID', bad
    # The apply path never raises: it reports the same code instead.
    report = filepatch.apply_restore(sftp, {'path': PATH, 'base_sha256': sha(CURRENT),
                                            'backup_id': '../etc/passwd',
                                            'backup_sha256': sha(ORIGINAL)})
    assert report['status'] == 'failed' and report['error_code'] == 'RESTORE_BACKUP_ID_INVALID'


def test_a_missing_backup_is_named_as_such():
    sftp, name = env(backup=None)
    with pytest.raises(filepatch.PatchRejected) as error:
        filepatch.preview_restore(sftp, params(name=name))
    assert error.value.code == 'RESTORE_BACKUP_MISSING'


def test_restoring_the_same_content_is_refused_as_a_no_op():
    sftp, name = env(current=ORIGINAL, backup=ORIGINAL)
    with pytest.raises(filepatch.PatchRejected) as error:
        filepatch.preview_restore(sftp, params(current=ORIGINAL, name=name))
    assert error.value.code == 'PATCH_NO_CHANGE'


def test_a_restore_step_is_expanded_and_requires_a_preview():
    step = actions.expand('file.restore', params())
    assert step['program'] == '__builtin_restore__'
    assert step['args'] == [PATH]
    assert step['auto_approvable'] is False
    assert previews.needs_preview({'steps': [step]}) is True
