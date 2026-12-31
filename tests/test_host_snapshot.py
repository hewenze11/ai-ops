import pytest

from ai_ops import connector_kinds, readonly_tools
from test_readonly_fifo import FakeModel, call, claim, env, send  # noqa: F401


@pytest.mark.parametrize('name,path', [('host_load', '/proc/loadavg'), ('host_uptime', '/proc/uptime'),
                                      ('disk_io_counters', '/proc/diskstats')])
def test_snapshot_command_bound_to_fixed_source(name, path):
    expected = ('/usr/bin/head', ['-c', '65537', '--', path])
    assert readonly_tools.build(name, {}) == expected
    assert connector_kinds.readonly_command({'tool': name, 'params': {}}) == expected
    for params in (None, {'path': '/etc/passwd'}, {'view': {}}):
        with pytest.raises(readonly_tools.ReadonlyRejected):
            readonly_tools.build(name, params)
    with pytest.raises(connector_kinds.KindRejected):
        connector_kinds.readonly_command({'tool': name, 'params': {}, 'args': ['--', '/etc/passwd']})


def test_snapshot_model_call_and_claim(env):
    c, engine, _, agent, _ = env
    send(c)
    model = FakeModel([call('disk_io_counters', {'asset_id': 'host', 'run_as': 'ops_read'})])
    engine.advance(model)
    task = claim(c, agent)
    assert task['params'] == {} and task['run_as'] == 'ops_read'
    assert (task['program'], task['args']) == readonly_tools.build('disk_io_counters', {})
