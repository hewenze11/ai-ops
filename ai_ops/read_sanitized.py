"""Control-plane views over an already authorized, scrubbed inline result.

Never consult the archive, run a command, or use a selector on raw bytes.
"""
import json

from .scrubbing import redact_text

SOURCES = frozenset(('read_file', 'journal_logs', 'k8s_logs'))
SCHEMA = {
    'type': 'object', 'additionalProperties': False, 'minProperties': 1,
    'description': ('Select lines of a complete masked result only. Case-sensitive literal '
                    'match, then skip offset matches and take limit (default 50); '
                    'tail=true takes the last limit instead. Narrow log window if incomplete.'),
    'properties': {
        'contains': {'type': 'string', 'minLength': 1, 'maxLength': 128},
        'offset': {'type': 'integer', 'minimum': 0, 'maximum': 1000000},
        'limit': {'type': 'integer', 'minimum': 1, 'maximum': 200},
        'tail': {'type': 'boolean'},
    },
}


def validate(tool, view):
    if (tool not in SOURCES or not isinstance(view, dict) or not view
            or view.keys() - SCHEMA['properties'].keys()):
        raise ValueError('VIEW_INVALID')
    if 'contains' in view:
        term = view['contains']
        if (not isinstance(term, str) or not 1 <= len(term) <= 128
                or not term.isprintable() or not term.strip()):
            raise ValueError('VIEW_LITERAL_INVALID')
    for key in ('offset', 'limit'):
        bounds = SCHEMA['properties'][key]
        if key in view and (type(view[key]) is not int or not bounds['minimum'] <= view[key] <= bounds['maximum']):
            raise ValueError('VIEW_RANGE_INVALID')
    if type(view.get('tail', False)) is not bool or (view.get('tail') and 'offset' in view):
        raise ValueError('VIEW_TAIL_INVALID')


def project(task, result):
    """Return a new model view; leave task evidence and ordinary reads alone."""
    if 'payload' not in task.keys() or not task['payload']:
        return result
    payload = json.loads(task['payload'])
    if payload.get('kind') != 'readonly':
        return result
    params = payload.get('params') or {}
    if 'view' not in params:
        return result
    view = params['view']
    try:
        validate(payload.get('tool'), view)
    except ValueError:
        return _failure('VIEW_INVALID')
    if result.get('status') != 'succeeded':
        return {**result, 'stdout': '', 'stderr': ''}
    if result.get('output_truncated') is not False:
        return _failure('VIEW_SOURCE_INCOMPLETE')
    text = result.get('stdout')
    if not isinstance(text, str) or '\x00' in text:
        return _failure('VIEW_NOT_TEXT')
    # Apply the current baseline to the WHOLE inline snapshot before selection,
    # including across line breaks. Never filter first and redact the hits later.
    safe = redact_text(text)
    if payload.get('tool') == 'read_file' and isinstance(result.get('stream_view'), dict):
        # Connector-owned metadata, never taken from the model's params.
        return {'status': 'succeeded', 'exit_code': 0, 'stdout': safe, 'stderr': '',
                'output_truncated': False, 'view': result['stream_view']}
    term = view.get('contains', '')
    hits = [line for line in safe.splitlines() if term in line]
    limit = view.get('limit', 50)
    start = max(0, len(hits) - limit) if view.get('tail') else view.get('offset', 0)
    selected = hits[start:start + limit]
    return {'status': 'succeeded', 'exit_code': 0, 'stdout': '\n'.join(selected),
            'stderr': '', 'output_truncated': False,
            'view': {'matches': len(hits), 'returned': len(selected), 'offset': start,
                     'more': start + len(selected) < len(hits)}}


def _failure(code):
    return {'status': 'failed', 'error_code': code, 'stdout': '', 'stderr': ''}
