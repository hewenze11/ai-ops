"""Whole-file writes and appends now go through the same preview gate.

Before this, ``file.write`` overwrote whatever was there with the model's
version of the truth: no picture of what was destroyed, and a file that moved
on between proposal and approval was silently replaced. These tests pin the
rules that replace that behaviour.
"""
import hashlib

import pytest

from ai_ops import actions, filepatch, previews
from test_filepatch import FakeSFTP, stat_result

PATH = '/etc/nginx/app.conf'
OLD = b'worker_processes 1;\nkeepalive 10;\n'
NEW = 'worker_processes 4;\nkeepalive 10;\n'
APPENDED = 'worker_processes 1;\nkeepalive 10;\ntcp_nodelay on;\n'


def sha(data):
    return hashlib.sha256(data).hexdigest()


def env(body=OLD):
    return FakeSFTP({PATH: body}, {PATH: stat_result(0o100640, 1001, 1001)})


def test_preview_of_a_rewrite_shows_the_whole_body_change():
    sftp = env()
    preview = filepatch.preview_write(sftp, {'path': PATH, 'content': NEW,
                                             'base_sha256': sha(OLD)})
    assert '-worker_processes 1;' in preview['diff']
    assert '+worker_processes 4;' in preview['diff']
    assert preview['result_sha256'] == sha(NEW.encode())
    assert preview['file_mode'] == '0640'
    assert preview['create'] is False
    assert sftp.files[PATH] == OLD and len(sftp.renames) == 0


def test_apply_rewrites_and_keeps_the_previous_body():
    sftp = env()
    preview = filepatch.preview_write(sftp, {'path': PATH, 'content': NEW,
                                             'base_sha256': sha(OLD)})
    report = filepatch.apply_write(sftp, {'path': PATH, 'content': NEW,
                                          'base_sha256': sha(OLD)})
    assert report['status'] == 'succeeded', report.get('error_code')
    assert sftp.files[PATH] == NEW.encode()
    assert sha(sftp.files[PATH]) == preview['result_sha256']
    backups = [p for p in sftp.files if p.startswith(filepatch.BACKUP_DIR)]
    assert [sftp.files[p] for p in backups] == [OLD]


def test_a_rewrite_of_a_file_that_moved_on_is_refused():
    sftp = env(b'worker_processes 8;\n')
    report = filepatch.apply_write(sftp, {'path': PATH, 'content': NEW,
                                          'base_sha256': sha(OLD)})
    assert report['error_code'] == 'PATCH_BASE_MISMATCH'
    assert sftp.files[PATH] == b'worker_processes 8;\n'


def test_a_new_file_is_a_create_and_must_not_exist():
    sftp = FakeSFTP({}, {})
    preview = filepatch.preview_write(sftp, {'path': PATH, 'content': NEW,
                                             'base_sha256': None})
    assert preview['create'] is True and preview['base_sha256'] is None
    assert preview['file_size'] == 0 and preview['file_mode'] == '0644'
    body_lines = [line for line in preview['diff'].splitlines()
                  if not line.startswith(('---', '+++', '@@'))]
    assert body_lines and all(line.startswith('+') for line in body_lines)
    report = filepatch.apply_write(sftp, {'path': PATH, 'content': NEW, 'base_sha256': None})
    assert report['status'] == 'succeeded'
    assert sftp.files[PATH] == NEW.encode()

    # The same params against an existing file would be a blind overwrite.
    existing = env()
    report = filepatch.apply_write(existing, {'path': PATH, 'content': NEW, 'base_sha256': None})
    assert report['error_code'] == 'CREATE_TARGET_EXISTS'
    assert existing.files[PATH] == OLD


def test_a_rewrite_to_the_same_bytes_is_refused_as_a_no_op():
    sftp = env()
    report = filepatch.apply_write(sftp, {'path': PATH, 'content': OLD.decode(),
                                          'base_sha256': sha(OLD)})
    assert report['error_code'] == 'PATCH_NO_CHANGE'


def test_append_is_previewed_as_one_added_line():
    sftp = env()
    params = {'path': PATH, 'line': 'tcp_nodelay on;', 'base_sha256': sha(OLD)}
    preview = filepatch.preview_append(sftp, params)
    assert preview['added'] == 1 and preview['removed'] == 0
    assert '+tcp_nodelay on;' in preview['diff']
    assert preview['result_sha256'] == sha(APPENDED.encode())
    assert sftp.files[PATH] == OLD
    report = filepatch.apply_append(sftp, params)
    assert report['status'] == 'succeeded'
    assert sftp.files[PATH] == APPENDED.encode()


def test_append_refuses_a_file_that_moved_on():
    sftp = env(b'worker_processes 1;\nkeepalive 32;\n')
    report = filepatch.apply_append(sftp, {'path': PATH, 'line': 'tcp_nodelay on;',
                                           'base_sha256': sha(OLD)})
    assert report['error_code'] == 'PATCH_BASE_MISMATCH'
    assert sftp.files[PATH] == b'worker_processes 1;\nkeepalive 32;\n'


def test_write_and_append_are_expanded_with_the_base_they_must_match():
    step = actions.expand('file.write', {'path': PATH, 'content': NEW})
    assert step['params']['base_sha256'] is None      # null base = create
    assert step['program'] == '__builtin_write__'
    assert previews.needs_preview({'steps': [step]}) is True
    with_base = actions.expand('file.write', {'path': PATH, 'content': NEW,
                                              'base_sha256': sha(OLD)})
    assert with_base['params']['base_sha256'] == sha(OLD)

    append = actions.expand('file.append', {'path': PATH, 'line': 'tcp_nodelay on;',
                                            'base_sha256': sha(OLD)})
    assert append['program'] == '__builtin_append__'
    assert previews.needs_preview({'steps': [append]}) is True
    # An append without a base could drop somebody else's line.
    with pytest.raises(actions.ChangeRejected) as error:
        actions.expand('file.append', {'path': PATH, 'line': 'x'})
    assert 'PARAMS_MISMATCH' in str(error.value)


def test_a_preview_of_another_base_never_reaches_the_card():
    from ai_ops import app as app_module
    from fastapi.testclient import TestClient
    import tempfile
    from pathlib import Path
    client = TestClient(app_module.create_app(str(Path(tempfile.mkdtemp()) / 'w.db'), 'a' * 40))
    h = {'Authorization': 'Bearer ' + 'a' * 40}
    client.post('/api/v1/roles', headers=h, json={'id': 'ops', 'name': 'Ops'})
    client.post('/api/v1/assets', headers=h, json={'id': 'web1', 'name': 'W',
                                                   'allowed_users': ['ops_read']})
    payload = {'asset_id': 'web1', 'preview': True,
               'steps': [actions.expand('file.write', {'path': PATH, 'content': NEW,
                                                       'base_sha256': sha(OLD)})]}
    result = {'previews': [{'step_index': 1, 'path': PATH, 'base_sha256': 'd' * 64,
                            'result_sha256': 'e' * 64, 'diff': '', 'added': 0,
                            'removed': 0}]}
    with client.app.state.transaction() as db:
        db.execute("INSERT INTO tasks(id,role_id,asset_id,payload,state,idempotency_key,"
                   "created_at,updated_at) VALUES('t2','ops','web1','{}','claimed','k2',0,0)")
        with pytest.raises(previews.PreviewMismatch):
            previews.absorb(db, 't2', payload, result)
