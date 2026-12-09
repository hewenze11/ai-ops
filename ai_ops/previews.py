"""Host-side diff preview for file changes (docs/file-change-preview.md).

Why this module exists: "approve this file" is not a decision a human can make
from a JSON blob. Before a `file.patch` may enter ``awaiting_approval``, the
host reads the real file, applies the edits in memory and returns a unified
diff. The target file is not touched during this step.

Who computes the diff: always the side that can read the file — the Agent for
an agent asset, the SSH connector for an SSH asset. The control plane never
fabricates a diff, because a model-fabricated one would be a story, not
evidence.

What the operator approves is still the payload hash (path + base_sha256 +
edits). The diff is the *explanation* of that hash, not a second authority:
approving a diff whose edits differ from the payload is impossible, since the
payload is what both sides validate before writing.
"""
from __future__ import annotations

import json
import time

# A diff is for reading. Beyond this the card shows the head plus a count,
# never a silently shortened patch that looks complete.
MAX_DIFF_BYTES = 512 * 1024
MAX_DIFF_LINES = 5000

# Actions whose effect is "this file changes", and therefore need a preview
# before a human is asked. Kept here rather than in actions.py because that
# table is about executing, not about explaining.
PREVIEW_ACTIONS = frozenset({'file.patch', 'file.restore', 'file.write', 'file.append'})

SCHEMA = """
CREATE TABLE IF NOT EXISTS task_previews(
 task_id TEXT NOT NULL, step_index INTEGER NOT NULL, asset_id TEXT NOT NULL,
 path TEXT NOT NULL, base_sha256 TEXT NOT NULL, result_sha256 TEXT NOT NULL,
 diff TEXT NOT NULL, added INTEGER NOT NULL, removed INTEGER NOT NULL,
 file_mode TEXT, file_size INTEGER, truncated INTEGER NOT NULL DEFAULT 0,
 created_at REAL NOT NULL, PRIMARY KEY(task_id, step_index));
"""


def migrate(db):
    db.executescript(SCHEMA)


def needs_preview(payload: dict) -> bool:
    """Whether this change set must be previewed before a human sees it."""
    steps = payload.get('steps') or []
    return any(isinstance(step, dict) and step.get('action') in PREVIEW_ACTIONS
               for step in steps)


def _file_steps(payload: dict):
    """(1-based step index, step) for the steps that change a file."""
    return [(index, step) for index, step in enumerate(payload.get('steps') or [], 1)
            if isinstance(step, dict) and step.get('action') in PREVIEW_ACTIONS]


def clamp(diff: str) -> tuple[str, bool]:
    """Bound the text a card has to render, and say when it was bounded."""
    lines = diff.split('\n')
    truncated = False
    if len(lines) > MAX_DIFF_LINES:
        lines = lines[:MAX_DIFF_LINES]
        truncated = True
    text = '\n'.join(lines)
    if len(text) > MAX_DIFF_BYTES:
        text = text[:MAX_DIFF_BYTES]
        truncated = True
    return text, truncated


class PreviewMismatch(Exception):
    """A reported preview does not describe the change that was proposed."""


def _sha(value) -> bool:
    return (isinstance(value, str) and len(value) == 64
            and all(character in '0123456789abcdef' for character in value))


def record(db, task_id: str, asset_id: str, preview: dict):
    diff, truncated = clamp(preview.get('diff') or '')
    db.execute(
        'INSERT OR REPLACE INTO task_previews(task_id,step_index,asset_id,path,'
        'base_sha256,result_sha256,diff,added,removed,file_mode,file_size,truncated,created_at)'
        ' VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
        (task_id, int(preview['step_index']), asset_id, preview['path'],
         preview['base_sha256'], preview['result_sha256'], diff,
         int(preview.get('added') or 0), int(preview.get('removed') or 0),
         preview.get('file_mode'), preview.get('file_size'),
         1 if (truncated or preview.get('truncated')) else 0, time.time()))


def view(db, task_id: str) -> list[dict]:
    """What the approval card shows: one entry per previewed file step."""
    rows = db.execute('SELECT * FROM task_previews WHERE task_id=? ORDER BY step_index',
                      (task_id,)).fetchall()
    return [{'step_index': row['step_index'], 'path': row['path'],
             'base_sha256': row['base_sha256'], 'result_sha256': row['result_sha256'],
             'diff': row['diff'], 'added': row['added'], 'removed': row['removed'],
             'file_mode': row['file_mode'], 'file_size': row['file_size'],
             'truncated': bool(row['truncated'])} for row in rows]


def absorb(db, task_id: str, payload: dict, result: dict, audit=None,
           actor: str = 'service') -> bool:
    """Turn a preview report into ``awaiting_approval``.

    Returns True when the report was a preview and has been absorbed: the task
    must then NOT be completed, because the model is still waiting for a human.
    Returns False for an ordinary result (including a host that refused before
    producing a diff), so the caller keeps its normal path.

    Every field that the operator will judge is cross-checked against the
    payload: a host that previews a different path, or a different base, is
    reporting about a file nobody asked about.
    """
    if not needs_preview(payload):
        return False
    previews = result.get('previews')
    if not isinstance(previews, list) or not previews:
        return False
    steps = _file_steps(payload)
    if len(previews) != len(steps):
        raise PreviewMismatch('PREVIEW_COUNT')
    for (index, step), preview in zip(steps, previews):
        if not isinstance(preview, dict):
            raise PreviewMismatch('PREVIEW_SHAPE')
        params = step.get('params') or {}
        if preview.get('step_index') != index:
            raise PreviewMismatch('PREVIEW_STEP')
        if preview.get('path') != params.get('path'):
            raise PreviewMismatch('PREVIEW_PATH')
        if preview.get('base_sha256') != params.get('base_sha256'):
            raise PreviewMismatch('PREVIEW_BASE')
        if not _sha(preview.get('result_sha256')):
            raise PreviewMismatch('PREVIEW_RESULT')
        if not isinstance(preview.get('diff'), str):
            raise PreviewMismatch('PREVIEW_DIFF')
        record(db, task_id, payload.get('asset_id') or '', preview)
    # The result is stored so a duplicate report is recognised as a duplicate;
    # approving clears it again, so "result present" keeps meaning "reported".
    db.execute("UPDATE tasks SET state='awaiting_approval',result=?,updated_at=? WHERE id=?",
               (json.dumps(result, ensure_ascii=False), time.time(), task_id))
    if audit is not None:
        audit(db, 'change.previewed', task_id, actor,
              {'steps': [{'step_index': preview.get('step_index'),
                          'path': preview.get('path'),
                          'added': preview.get('added'),
                          'removed': preview.get('removed'),
                          'truncated': bool(preview.get('truncated'))}
                         for preview in previews]})
    return True
