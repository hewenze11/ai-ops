import pytest

from ai_ops import connector_kinds, fanout, readonly_tools, turns
from test_readonly_fifo import FakeModel, call, claim, env, send  # noqa: F401

ID = 'a' * 64


@pytest.mark.parametrize('params', [{'id': 'short'}, {'id': ID + '\n'}, {'id': ID, 'tail': True},
                                    {'id': ID, 'tail': 201}, {'id': ID, 'follow': True}])
def test_bad_log_params(params):
    with pytest.raises(readonly_tools.ReadonlyRejected):
        readonly_tools.build('docker_logs', params)


def test_no_connector_or_fanout():
    for tool in readonly_tools.DOCKER_TOOLS:
        with pytest.raises(connector_kinds.KindRejected):
            connector_kinds.readonly_command({'tool': tool, 'params': {'id': ID}})
        assert tool not in fanout.ALLOWED_TOOLS
    assert not set(turns.read_many_spec(readonly_tools.DOCKER_TOOLS)['function']['parameters']
                   ['properties']['tool']['enum'])


def test_agent_claim_preserves_params(env):
    c, engine, _, agent, _ = env
    send(c)
    model = FakeModel([call('docker_logs', {'asset_id': 'host', 'run_as': 'ops_read', 'id': ID, 'tail': 7})])
    engine.advance(model)
    task = claim(c, agent)
    assert task['kind'] == 'readonly' and task['tool'] == 'docker_logs'
    assert task['params'] == {'id': ID, 'tail': 7}
    assert task['program'] == '__builtin_docker_read__' and task['args'] == []


def test_claim_refuses_docker_after_transport_changes(env):
    from ai_ops.authority import claim_allowed

    c, engine, app, _, _ = env
    turn = send(c)
    engine.advance(FakeModel([call('docker_list', {'asset_id': 'host', 'run_as': 'ops_read'})]))
    with app.state.transaction() as db:
        task = db.execute('SELECT * FROM tasks WHERE turn_id=?', (turn,)).fetchone()
        assert task and claim_allowed(db, task)
        db.execute("UPDATE assets SET connection_type='ssh' WHERE id='host'")
        assert not claim_allowed(db, task)


@pytest.mark.parametrize('kind', ['local', 'ssh'])
def test_model_cannot_queue_docker_for_connector(env, kind):
    c, engine, app, _, _ = env
    turn = send(c)
    with app.state.transaction() as db:
        db.execute('UPDATE assets SET connection_type=? WHERE id=?', (kind, 'host'))
    engine.advance(FakeModel([call('docker_list', {'asset_id': 'host', 'run_as': 'ops_read'})]))
    with app.state.transaction() as db:
        assert db.execute('SELECT state FROM role_turns WHERE id=?', (turn,)).fetchone()[0] == 'failed'
        assert db.execute('SELECT COUNT(*) FROM tasks WHERE turn_id=?', (turn,)).fetchone()[0] == 0
