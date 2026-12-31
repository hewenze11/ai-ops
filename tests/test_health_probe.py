import pytest

from ai_ops import connector_kinds, fanout, readonly_tools as tools
from test_readonly_fifo import FakeModel, call, claim, env, send  # noqa: F401

PARAMS = {'endpoint': 'app-ready'}


@pytest.mark.parametrize('tool', tools.HEALTH_TOOLS)
def test_health_tool_builds_builtin_not_connector_or_fanout(tool):
    assert tools.build(tool, PARAMS) == (tools.HEALTH_PROGRAM, [])
    assert tool not in fanout.ALLOWED_TOOLS
    with pytest.raises(connector_kinds.KindRejected):
        connector_kinds.readonly_command({'tool': tool, 'params': PARAMS})


@pytest.mark.parametrize('params', [{}, {'endpoint': 'https://example.test'},
                                    {'endpoint': 'app-ready', 'port': 1234}, {'endpoint': 'a\n'}])
def test_health_args_only_accept_local_id(params):
    with pytest.raises(tools.ReadonlyRejected):
        tools.build('health_http', params)


@pytest.mark.parametrize('tool', ['health_http', 'tls_certificate_expiry'])
def test_health_model_call_and_claim(env, tool):
    c, engine, _, agent, _ = env
    send(c)
    engine.advance(FakeModel([call(tool, {'asset_id': 'host', 'run_as': 'ops_read', **PARAMS})]))
    task = claim(c, agent)
    assert (task['kind'], task['tool'], task['program'], task['params'], task['args']) == (
        'readonly', tool, tools.HEALTH_PROGRAM, PARAMS, [])


@pytest.mark.parametrize('transport', ['ssh', 'local'])
def test_health_task_never_enqueues_for_connector(env, transport):
    c, engine, app, _, _ = env
    turn = send(c)
    with app.state.transaction() as db:
        db.execute('UPDATE assets SET connection_type=? WHERE id=?', (transport, 'host'))
    engine.advance(FakeModel([call('health_http', {'asset_id': 'host', 'run_as': 'ops_read', **PARAMS})]))
    with app.state.transaction() as db:
        assert db.execute('SELECT state FROM role_turns WHERE id=?', (turn,)).fetchone()[0] == 'failed'
        assert not db.execute('SELECT id FROM tasks WHERE turn_id=?', (turn,)).fetchone()
