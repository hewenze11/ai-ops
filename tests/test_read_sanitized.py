import json

import pytest

from ai_ops import fanout, readonly_tools, turns
from ai_ops.read_sanitized import project


def task(view, text, **extra):
    return {'state': 'succeeded', 'payload': json.dumps({
        'kind': 'readonly', 'tool': 'read_file', 'params': {'path': '/var/log/app.log', 'view': view}}),
        'result': json.dumps({'status': 'succeeded', 'stdout': text, 'stderr': '',
                              'output_truncated': False, **extra})}


@pytest.mark.parametrize('tool,params', [('read_file', {'path': '/var/log/app.log'}),
                                        ('journal_logs', {'lines': 3}), ('k8s_logs', {'name': 'api'})])
def test_selector_never_changes_command(tool, params):
    view = {'contains': 'timeout.*', 'tail': True, 'limit': 2}
    assert readonly_tools.build(tool, params) == readonly_tools.build(tool, dict(params, view=view))
    specs = [s['function'] for s in readonly_tools.tool_spec()]
    assert {s['name'] for s in specs if 'view' in s['parameters']['properties']} == {
        'read_file', 'journal_logs', 'k8s_logs'}


@pytest.mark.parametrize('view', [None, {}, [], {'offset': True}, {'offset': -1}, {'limit': 0},
                                  {'limit': 201}, {'tail': 1}, {'tail': True, 'offset': 1},
                                  {'contains': 'x'*129}, {'contains': 'a\nb'}, {'contains': 1},
                                  {'contains': ' '}, {'regex': True}])
def test_bad_view_rejected_before_dispatch(view):
    with pytest.raises(readonly_tools.ReadonlyRejected):
        readonly_tools.build('read_file', {'path': '/var/log/app.log', 'view': view})


def test_only_authorized_sources():
    with pytest.raises(readonly_tools.ReadonlyRejected):
        readonly_tools.build('disk_usage', {'view': {'limit': 1}})


@pytest.mark.parametrize('selector,expected', [({'contains': 'timeout', 'offset': 1, 'limit': 1}, 'timeout B'),
    ({'tail': True, 'limit': 1}, 'end'), ({'contains': 'timeout', 'tail': True, 'limit': 1}, 'timeout B'),
    ({'contains': 'timeout.*'}, ''), ({'contains': '超时'}, '超时')])
def test_single_and_fanout_agree(selector, expected):
    row = task(selector, 'timeout A\n超时\ntimeout B\nend\n')
    original = dict(row)
    assert json.loads(turns._tool_output(row))['stdout'] == expected
    assert fanout.child_outcome(row) == ('ok', None, expected)
    assert row == original


def test_only_scrubbed_text_affects_hits():
    for value in ['fixture_blue', 'fixture_green']:
        row = task({'contains': 'blue'}, 'password=' + value + '\nnormal')
        answer = json.loads(turns._tool_output(row))
        assert answer['view']['matches'] == 0 and answer['stdout'] == ''
        assert fanout.child_outcome(row) == ('ok', None, '')
    row = task({'contains': 'password'}, 'password=fixture_blue')
    assert 'fixture_blue' not in turns._tool_output(row)
    assert 'fixture_blue' not in fanout.child_outcome(row)[2]


def test_truncated_input_is_not_zero_hits():
    row = task({'tail': True}, 'partial', output_truncated=True)
    assert fanout.child_outcome(row) == ('failed', 'VIEW_SOURCE_INCOMPLETE', '')
    assert json.loads(turns._tool_output(row))['error_code'] == 'VIEW_SOURCE_INCOMPLETE'
    assert project(row, {'status': 'succeeded', 'stdout': 'partial'})['status'] == 'failed'


def test_no_view_preserves_legacy_result():
    result = {'status': 'succeeded', 'stdout': 'ordinary\n'}
    assert project({'payload': '{"kind":"readonly"}'}, result) == result
